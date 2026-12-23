// The HTTP surface of echan-web: exact routes for the renderer assets, the polled reaction
// state, and the read/write commands that replace the Electron control socket.
import { existsSync, mkdirSync, readFileSync, readdirSync, statSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import {
  APP_DIR,
  fail,
  isLocalRequest,
  readJson,
  sendJson,
  serveFile,
  staticFiles,
} from './files.js';
import { dataDir, modelDir, userMotionsPath } from './paths.js';
import {
  checkPath,
  INTERACTIONS,
  loadSettings,
  normalizeSettings,
  resolveUserPath,
  saveSettings,
  speechEndpoint,
  VOWELS,
} from './settings.js';

const DEFAULT_HOOKS = {
  pre_tool: 'focus',
  post_tool_error: 'worried',
  approval: 'surprised',
  question: 'surprised',
  stop: 'idle',
};

/** @param {string} file */
function readJsonFile(file) {
  try {
    return JSON.parse(readFileSync(file, 'utf8'));
  } catch {
    return null;
  }
}

/** @returns {any} */
function loadMotions() {
  const own = path.join(modelDir(), 'motions.json');
  return readJsonFile(existsSync(own) ? own : path.join(APP_DIR, 'motions.json'));
}

/** Light cleanup so replies read as speech instead of raw markdown. @param {unknown} value */
function speakable(value) {
  const text = typeof value === 'string' ? value : '';
  return text
    .replace(/```[\s\S]*?```/g, ' ')
    .replace(/`([^`\n]+)`/g, '$1')
    .replace(/!?\[([^\]]*)\]\([^)]*\)/g, '$1')
    .replace(/^\s*\[[^\]\n]*\]/, ' ')
    .replace(/[#>*_~|]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 800);
}

function listVoices() {
  const dir = path.join(dataDir(), 'models', 'voices');
  let names;
  try {
    names = readdirSync(dir, { withFileTypes: true })
      .filter((entry) => entry.isFile() && entry.name.endsWith('.voice.gguf'))
      .map((entry) => entry.name);
  } catch {
    return [];
  }
  return names.map((file) => {
    const full = path.join(dir, file);
    let size = 0;
    try {
      size = statSync(full).size;
    } catch {
      // vanished between readdir and stat
    }
    return { name: file.replace(/\.voice\.gguf$/, ''), file, path: full, size };
  });
}

/** @param {any} res @param {Buffer} bytes @param {Record<string, string | number>} headers */
function sendAudio(res, bytes, headers) {
  res.statusCode = 200;
  res.setHeader('Content-Type', 'application/octet-stream');
  res.setHeader('Cache-Control', 'no-store');
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('Content-Length', String(bytes.length));
  for (const [key, value] of Object.entries(headers)) res.setHeader(key, String(value));
  res.end(bytes);
}

/** Wrap mono 16-bit PCM in a RIFF/WAVE container. */
function pcmToWav(pcm, rate) {
  const header = Buffer.alloc(44);
  header.write('RIFF', 0);
  header.writeUInt32LE(36 + pcm.length, 4);
  header.write('WAVE', 8);
  header.write('fmt ', 12);
  header.writeUInt32LE(16, 16);
  header.writeUInt16LE(1, 20);
  header.writeUInt16LE(1, 22);
  header.writeUInt32LE(rate, 24);
  header.writeUInt32LE(rate * 2, 28);
  header.writeUInt16LE(2, 32);
  header.writeUInt16LE(16, 34);
  header.write('data', 36);
  header.writeUInt32LE(pcm.length, 40);
  return Buffer.concat([header, pcm]);
}

/**
 * Proxy one synthesis request to the configured OpenAI-compatible `/v1/audio/speech`.
 * @param {unknown} rawText
 * @param {unknown} [override] Unsaved settings used by the settings dialog's preview button.
 */
async function synthesize(rawText, override) {
  const text = speakable(rawText);
  if (!text) return { status: 400, error: '没有可朗读的文本' };
  const settings = override ? normalizeSettings(override) : loadSettings();
  const voice = settings.voice;
  if (!voice.backendUrl) return { status: 400, error: '未填写音频后端地址' };
  let endpoint;
  try {
    endpoint = speechEndpoint(voice.backendUrl);
  } catch (error) {
    return { status: 400, error: `音频后端地址无效：${/** @type {Error} */ (error).message}` };
  }
  const format = voice.responseFormat;
  /** @type {Record<string, any>} */
  const body = { input: text, voice: voice.voice || 'echan', response_format: format };
  if (voice.model) body.model = voice.model;
  if (voice.speed !== null) body.speed = voice.speed;
  if (voice.referenceAudio) {
    const check = checkPath(voice.referenceAudio);
    if (!check.ok || !check.exists || !check.isFile) {
      return {
        status: 400,
        error: check.ok ? `参考音频不存在：${check.path}` : check.error,
      };
    }
    let bytes;
    try {
      if (statSync(check.path).size > 20 * 1024 * 1024)
        return { status: 400, error: '参考音频过大（上限 20 MB）' };
      bytes = readFileSync(check.path);
    } catch (error) {
      return { status: 400, error: `读取参考音频失败：${/** @type {Error} */ (error).message}` };
    }
    body.reference_audio = check.path;
    body.reference_wav_base64 = bytes.toString('base64');
    if (voice.referenceText) body.reference_text = voice.referenceText;
  }
  if (voice.extra) {
    try {
      const extra = JSON.parse(voice.extra);
      if (!extra || typeof extra !== 'object' || Array.isArray(extra))
        return { status: 400, error: '附加请求字段必须是 JSON 对象' };
      Object.assign(body, extra);
    } catch {
      return { status: 400, error: '附加请求字段不是合法的 JSON' };
    }
  }
  /** @type {Record<string, string>} */
  const headers = { 'Content-Type': 'application/json' };
  if (voice.apiKey) headers.Authorization = `Bearer ${voice.apiKey}`;
  let response;
  try {
    response = await fetch(endpoint, {
      method: 'POST',
      headers,
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(30000),
    });
  } catch (error) {
    return { status: 502, error: `无法连接音频后端：${/** @type {Error} */ (error).message}` };
  }
  if (!response.ok) {
    const detail = (await response.text().catch(() => ''))
      .replace(/\s+/g, ' ')
      .trim()
      .slice(0, 300);
    return {
      status: 502,
      error: `音频后端返回 HTTP ${response.status}${detail ? `：${detail}` : ''}`,
    };
  }
  let bytes;
  try {
    bytes = Buffer.from(await response.arrayBuffer());
  } catch (error) {
    return { status: 502, error: `读取音频响应失败：${/** @type {Error} */ (error).message}` };
  }
  if (!bytes.length) return { status: 502, error: '音频后端返回了空响应' };
  if (bytes.length > 40 * 1024 * 1024) return { status: 502, error: '音频响应过大' };
  const rate = Number(response.headers.get('x-sample-rate')) || (format === 'pcm' ? 44100 : 24000);
  return { status: 200, bytes, format, rate };
}

/**
 * Registers every route on the web server service.
 * @param {{ webServer: { register: (route: any) => () => void } }} ctx
 * @param {import('./state.js').State} state
 */
export function registerRoutes(ctx, state) {
  const { files, modelPresent, appBuilt } = staticFiles();
  /** @type {Array<{ kind: string, path: string, handler: (req: any, res: any) => any }>} */
  const routes = [];

  /** @param {string} urlPath @param {string} file */
  const asset = (urlPath, file) => {
    const serve = serveFile(file);
    routes.push({
      kind: 'exact',
      path: urlPath,
      handler: (req, res) => (isLocalRequest(req) ? serve(req, res) : fail(res, 403, 'forbidden')),
    });
  };

  for (const [urlPath, file] of files) asset(urlPath, file);

  /** @param {string} urlPath @param {(req: any, res: any) => any} handler */
  const json = (urlPath, handler) => {
    routes.push({
      kind: 'exact',
      path: urlPath,
      handler: (req, res) => {
        if (!isLocalRequest(req)) return fail(res, 403, 'forbidden');
        try {
          return handler(req, res);
        } catch (error) {
          return sendJson(
            res,
            { ok: false, error: String(/** @type {Error} */ (error).message) },
            500
          );
        }
      },
    });
  };

  json('/echan/api/ping.json', (req, res) =>
    sendJson(res, { ok: true, plugin: 'echan-web', model: modelPresent, built: appBuilt })
  );

  json('/echan/api/config.json', (req, res) => {
    const motions = loadMotions();
    const hooks = { ...DEFAULT_HOOKS, ...(motions?.hooks ?? {}) };
    sendJson(res, {
      ok: true,
      motions,
      hooks,
      userMotions: readJsonFile(userMotionsPath()) ?? null,
      saved: { ui: { ...state.ui } },
      settings: loadSettings(),
    });
  });

  json('/echan/api/state.json', (req, res) => {
    const url = new URL(req.url ?? '/', 'http://localhost');
    const since = Number(url.searchParams.get('since') ?? '0');
    sendJson(res, state.snapshot(since));
  });

  json('/echan/api/command', async (req, res) => {
    if (req.method !== 'POST') return fail(res, 405, 'method not allowed');
    const body = await readJson(req);
    const command = body && typeof body === 'object' ? /** @type {any} */ (body).command : null;
    if (!command) return sendJson(res, { ok: false, error: 'a command is required' }, 400);
    state.command(command);
    sendJson(res, { ok: true, seq: state.seq });
  });

  json('/echan/api/ui', async (req, res) => {
    if (req.method !== 'POST') return fail(res, 405, 'method not allowed');
    const body = await readJson(req);
    const ui = state.setUi(body && typeof body === 'object' ? body : {});
    sendJson(res, { ok: true, ui });
  });

  json('/echan/api/event', async (req, res) => {
    if (req.method !== 'POST') return fail(res, 405, 'method not allowed');
    const body = /** @type {any} */ (await readJson(req));
    if (body?.type === 'ready') {
      state.setReady({
        ok: body.ok === true,
        error: body.error ?? null,
        model: body.model ?? null,
      });
    }
    sendJson(res, { ok: true });
  });

  json('/echan/api/settings', async (req, res) => {
    if (req.method === 'GET' || req.method === 'HEAD') {
      return sendJson(res, { ok: true, settings: loadSettings() });
    }
    if (req.method !== 'POST') return fail(res, 405, 'method not allowed');
    const body = await readJson(req);
    const settings = saveSettings(body && typeof body === 'object' ? body : {});
    sendJson(res, { ok: true, settings });
  });

  json('/echan/api/voices', (req, res) => {
    sendJson(res, { ok: true, voices: listVoices() });
  });

  json('/echan/api/voice/check', async (req, res) => {
    if (req.method !== 'POST') return fail(res, 405, 'method not allowed');
    const body = /** @type {any} */ (await readJson(req));
    const check = checkPath(body?.path);
    sendJson(res, check, check.ok ? 200 : 400);
  });

  json('/echan/api/tts', async (req, res) => {
    if (req.method !== 'POST') return fail(res, 405, 'method not allowed');
    const body = /** @type {any} */ (await readJson(req));
    const result = await synthesize(body?.text, body?.settings);
    if (result.status !== 200)
      return sendJson(res, { ok: false, error: result.error }, result.status);
    return sendAudio(res, /** @type {Buffer} */ (result.bytes), {
      'X-Audio-Format': /** @type {string} */ (result.format),
      'X-Sample-Rate': /** @type {number} */ (result.rate),
    });
  });

  json('/echan/api/tts/generate', async (req, res) => {
    if (req.method !== 'POST') return fail(res, 405, 'method not allowed');
    const body = /** @type {any} */ (await readJson(req));
    const rawPath = typeof body?.path === 'string' ? body.path.trim() : '';
    if (!rawPath) return sendJson(res, { ok: false, error: '请填写保存路径' }, 400);
    const result = await synthesize(body?.text, body?.settings);
    if (result.status !== 200)
      return sendJson(res, { ok: false, error: result.error }, result.status);
    let bytes = /** @type {Buffer} */ (result.bytes);
    let format = /** @type {string} */ (result.format);
    if (format === 'pcm') {
      bytes = pcmToWav(bytes, result.rate);
      format = 'wav';
    }
    let resolved = resolveUserPath(rawPath);
    const wanted = format === 'mp3' ? '.mp3' : '.wav';
    const currentExt = path.extname(resolved);
    if (currentExt.toLowerCase() !== wanted) {
      resolved = currentExt ? resolved.slice(0, -currentExt.length) + wanted : resolved + wanted;
    }
    try {
      mkdirSync(path.dirname(resolved), { recursive: true });
      writeFileSync(resolved, bytes);
    } catch (error) {
      return sendJson(
        res,
        { ok: false, error: `保存失败：${/** @type {Error} */ (error).message}` },
        500
      );
    }
    sendJson(res, { ok: true, path: resolved, format, bytes: bytes.length, rate: result.rate });
  });

  json('/echan/api/fallback-vowel', (req, res) => {
    if (req.method !== 'GET' && req.method !== 'HEAD') return fail(res, 405, 'method not allowed');
    const url = new URL(req.url ?? '/', 'http://localhost');
    const vowel = url.searchParams.get('vowel') ?? '';
    if (!VOWELS.includes(vowel)) return sendJson(res, { ok: false, error: 'unknown vowel' }, 400);
    const resolved = path.join(dataDir(), 'fallback', 'vowels', `${vowel}.wav`);
    let stat;
    try {
      stat = statSync(resolved);
    } catch {
      return sendJson(
        res,
        { ok: false, error: `尚未保存元音样本：fallback/vowels/${vowel}.wav` },
        404
      );
    }
    if (!stat.isFile()) return sendJson(res, { ok: false, error: '不是文件' }, 400);
    if (stat.size > 20 * 1024 * 1024)
      return sendJson(res, { ok: false, error: '元音样本过大（上限 20 MB）' }, 413);
    const bytes = readFileSync(resolved);
    return sendAudio(res, bytes, { 'X-Audio-Format': 'wav', 'X-Sample-Rate': 0 });
  });

  json('/echan/api/interaction-audio', async (req, res) => {
    /** @type {string | null} */
    let kind;
    /** @type {any} */
    let settings;
    if (req.method === 'POST') {
      const body = /** @type {any} */ (await readJson(req));
      kind = typeof body?.kind === 'string' ? body.kind : null;
      settings = body?.settings ? normalizeSettings(body.settings) : loadSettings();
    } else if (req.method === 'GET' || req.method === 'HEAD') {
      const url = new URL(req.url ?? '/', 'http://localhost');
      kind = url.searchParams.get('kind');
      settings = loadSettings();
    } else {
      return fail(res, 405, 'method not allowed');
    }
    if (!kind || !INTERACTIONS.includes(kind))
      return sendJson(res, { ok: false, error: 'unknown interaction' }, 400);
    const file = settings.interactions[kind]?.file ?? '';
    if (!file) return sendJson(res, { ok: false, error: '未设置互动音频文件' }, 404);
    const resolved = resolveUserPath(file);
    let stat;
    try {
      stat = statSync(resolved);
    } catch {
      return sendJson(res, { ok: false, error: `音频文件不存在：${resolved}` }, 404);
    }
    if (!stat.isFile()) return sendJson(res, { ok: false, error: `不是文件：${resolved}` }, 400);
    if (stat.size > 20 * 1024 * 1024)
      return sendJson(res, { ok: false, error: '音频文件过大（上限 20 MB）' }, 413);
    const bytes = readFileSync(resolved);
    const ext = path.extname(resolved).slice(1).toLowerCase() || 'wav';
    return sendAudio(res, bytes, { 'X-Audio-Format': ext, 'X-Sample-Rate': 0 });
  });

  json('/echan/api/alert-audio', async (req, res) => {
    /** @type {string | null} */
    let kind;
    /** @type {any} */
    let settings;
    if (req.method === 'POST') {
      const body = /** @type {any} */ (await readJson(req));
      kind = typeof body?.kind === 'string' ? body.kind : null;
      settings = body?.settings ? normalizeSettings(body.settings) : loadSettings();
    } else if (req.method === 'GET' || req.method === 'HEAD') {
      const url = new URL(req.url ?? '/', 'http://localhost');
      kind = url.searchParams.get('kind');
      settings = loadSettings();
    } else {
      return fail(res, 405, 'method not allowed');
    }
    if (kind !== 'ask' && kind !== 'done')
      return sendJson(res, { ok: false, error: 'unknown alert' }, 400);
    const alert = settings.alerts[kind];
    const file = alert?.file ?? '';
    if (!file) return sendJson(res, { ok: false, error: '未设置自备音频文件' }, 404);
    const resolved = resolveUserPath(file);
    let stat;
    try {
      stat = statSync(resolved);
    } catch {
      return sendJson(res, { ok: false, error: `音频文件不存在：${resolved}` }, 404);
    }
    if (!stat.isFile()) return sendJson(res, { ok: false, error: `不是文件：${resolved}` }, 400);
    if (stat.size > 20 * 1024 * 1024)
      return sendJson(res, { ok: false, error: '音频文件过大（上限 20 MB）' }, 413);
    const bytes = readFileSync(resolved);
    const ext = path.extname(resolved).slice(1).toLowerCase() || 'wav';
    return sendAudio(res, bytes, { 'X-Audio-Format': ext, 'X-Sample-Rate': 0 });
  });

  for (const route of routes) ctx.webServer.register(route);
  return routes;
}
