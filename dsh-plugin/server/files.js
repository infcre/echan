// Static assets and request helpers for the echan-web plugin. Everything the browser needs ships
// inside this package (client/app, produced by scripts/build.mjs from the echan sources), so the
// plugin works on any machine that has dsh and the model. Every servable file is enumerated once
// into an exact-path map, so a request can never reach a file outside the whitelist.
import { createReadStream, existsSync, readdirSync, statSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { modelDir } from './paths.js';

export const PLUGIN_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
export const APP_DIR = path.join(PLUGIN_DIR, 'client', 'app');
const RENDERER_DIR = path.join(APP_DIR, 'renderer');
const SHARED_DIR = path.join(APP_DIR, 'shared');
const CLIENT_DIR = path.join(PLUGIN_DIR, 'client');

const MIME = {
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.html': 'text/html; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.wasm': 'application/wasm',
  '.ttf': 'font/ttf',
  '.woff2': 'font/woff2',
  '.png': 'image/png',
  '.webp': 'image/webp',
  '.p2lrt': 'application/octet-stream',
};

const MODEL_EXTENSIONS = new Set(['.js', '.json', '.wasm', '.p2lrt']);

/** @param {string} file */
const contentType = (file) => MIME[path.extname(file).toLowerCase()] ?? 'application/octet-stream';

/** @param {string} dir @returns {string[]} */
function list(dir) {
  try {
    return readdirSync(dir, { withFileTypes: true })
      .filter((entry) => entry.isFile())
      .map((entry) => entry.name);
  } catch {
    return [];
  }
}

/**
 * URL path -> file on disk. Only these exact paths are answered.
 * @returns {{ files: Map<string, string>, modelPresent: boolean, appBuilt: boolean }}
 */
export function staticFiles() {
  /** @type {Map<string, string>} */
  const files = new Map();

  files.set('/echan/widget.js', path.join(CLIENT_DIR, 'widget.js'));
  files.set('/echan/client/host.js', path.join(CLIENT_DIR, 'host.js'));
  files.set('/echan/client/overlay.css', path.join(CLIENT_DIR, 'overlay.css'));

  for (const name of list(RENDERER_DIR)) {
    if (!/\.(js|css)$/.test(name)) continue;
    files.set(`/echan/app/renderer/${name}`, path.join(RENDERER_DIR, name));
  }
  for (const name of list(path.join(RENDERER_DIR, 'fonts'))) {
    if (!/\.(ttf|woff2)$/.test(name)) continue;
    files.set(`/echan/app/renderer/fonts/${name}`, path.join(RENDERER_DIR, 'fonts', name));
  }
  for (const name of list(SHARED_DIR)) {
    if (!/\.js$/.test(name)) continue;
    files.set(`/echan/app/shared/${name}`, path.join(SHARED_DIR, name));
  }

  const model = modelDir();
  for (const name of list(model)) {
    if (!MODEL_EXTENSIONS.has(path.extname(name).toLowerCase())) continue;
    files.set(`/echan/app/model/${name}`, path.join(model, name));
  }

  for (const [urlPath, file] of files) if (!existsSync(file)) files.delete(urlPath);
  return {
    files,
    modelPresent: files.has('/echan/app/model/rig.json'),
    appBuilt: files.has('/echan/app/renderer/renderer.js'),
  };
}

/** @param {import('node:http').ServerResponse} res @param {number} code @param {string} message */
export function fail(res, code, message) {
  res.statusCode = code;
  res.setHeader('Content-Type', 'text/plain; charset=utf-8');
  res.end(message);
}

/**
 * Serves one file with byte ranges, so the 35 MB rig streams and caches.
 * @param {string} file
 * @returns {(req: import('node:http').IncomingMessage, res: import('node:http').ServerResponse) => void}
 */
export function serveFile(file) {
  return (req, res) => {
    if (req.method !== 'GET' && req.method !== 'HEAD') return fail(res, 405, 'method not allowed');
    let size;
    try {
      size = statSync(file).size;
    } catch {
      return fail(res, 404, 'not found');
    }
    res.setHeader('Content-Type', contentType(file));
    res.setHeader('Accept-Ranges', 'bytes');
    const cacheMs = file.startsWith(modelDir() + path.sep) ? 3600 : 0;
    res.setHeader('Cache-Control', cacheMs ? `private, max-age=${cacheMs}` : 'no-cache');
    res.setHeader('X-Content-Type-Options', 'nosniff');

    const range = typeof req.headers.range === 'string' ? req.headers.range : '';
    const match = /^bytes=(\d*)-(\d*)$/.exec(range.trim());
    if (!match) {
      res.statusCode = 200;
      res.setHeader('Content-Length', String(size));
      if (req.method === 'HEAD') return res.end();
      return createReadStream(file).pipe(res);
    }

    const [, rawStart, rawEnd] = match;
    let start = rawStart === '' ? Number.NaN : Number(rawStart);
    let end = rawEnd === '' ? Number.NaN : Number(rawEnd);
    if (!Number.isFinite(start)) {
      start = Math.max(0, size - (Number.isFinite(end) ? end : 0));
      end = size - 1;
    } else if (!Number.isFinite(end) || end >= size) {
      end = size - 1;
    }
    if (start < 0 || start > end || start >= size) {
      res.statusCode = 416;
      res.setHeader('Content-Range', `bytes */${size}`);
      return res.end();
    }

    res.statusCode = 206;
    res.setHeader('Content-Range', `bytes ${start}-${end}/${size}`);
    res.setHeader('Content-Length', String(end - start + 1));
    if (req.method === 'HEAD') return res.end();
    createReadStream(file, { start, end }).pipe(res);
  };
}

const TRUSTED_HOSTS = new Set(
  String(process.env.ECHAN_TRUSTED_HOSTS ?? '')
    .split(',')
    .map((entry) => entry.trim().toLowerCase())
    .filter(Boolean)
);

/**
 * Only loopback callers may read the model or drive her. A browser on another machine on
 * DSH's configured host still passes if it reaches the server through localhost.
 * @param {import('node:http').IncomingMessage} req
 */
export function isLocalRequest(req) {
  const host = String(req.headers.host ?? '').toLowerCase();
  const name = host.replace(/:\d+$/, '').replace(/^\[|\]$/g, '');
  const allowed =
    name === 'localhost' ||
    name === '::1' ||
    name.endsWith('.localhost') ||
    /^127(?:\.\d{1,3}){3}$/.test(name) ||
    TRUSTED_HOSTS.has(name);
  if (!allowed) return false;
  if (String(req.headers['sec-fetch-site'] ?? '').toLowerCase() === 'cross-site') return false;
  const origin = req.headers.origin;
  if (typeof origin === 'string' && origin) {
    try {
      const originName = new URL(origin).hostname.toLowerCase().replace(/^\[|\]$/g, '');
      const originAllowed =
        originName === 'localhost' ||
        originName === '::1' ||
        originName.endsWith('.localhost') ||
        /^127(?:\.\d{1,3}){3}$/.test(originName) ||
        TRUSTED_HOSTS.has(originName);
      if (!originAllowed) return false;
    } catch {
      return false;
    }
  }
  return true;
}

/**
 * Reads a small JSON body. @param {import('node:http').IncomingMessage} req @param {number} [limit]
 * @returns {Promise<unknown>}
 */
export function readJson(req, limit = 64 * 1024) {
  return new Promise((resolve, reject) => {
    /** @type {Buffer[]} */
    const parts = [];
    let size = 0;
    req.on('data', (chunk) => {
      size += chunk.length;
      if (size > limit) {
        reject(new Error('body too large'));
        req.destroy();
        return;
      }
      parts.push(chunk);
    });
    req.on('end', () => {
      if (size === 0) return resolve(null);
      try {
        resolve(JSON.parse(Buffer.concat(parts).toString('utf8')));
      } catch (error) {
        reject(error);
      }
    });
    req.on('error', reject);
  });
}

/** @param {import('node:http').ServerResponse} res @param {unknown} body @param {number} [code] */
export function sendJson(res, body, code = 200) {
  const text = JSON.stringify(body);
  res.statusCode = code;
  res.setHeader('Content-Type', 'application/json; charset=utf-8');
  res.setHeader('Cache-Control', 'no-store');
  res.setHeader('Content-Length', String(Buffer.byteLength(text)));
  res.end(text);
}
