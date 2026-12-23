// Persistent web-overlay settings: the OpenAI-compatible TTS backend, voice-cloning reference,
// and the local vowel fallback. Stored next to the model in the per-user echan data folder.
import { existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { dataDir } from './paths.js';

export const VOWELS = ['o', 'a', 'e', 'i', 'u'];
export const FORMATS = ['pcm', 'wav', 'mp3'];
export const ALERT_MODES = ['auto', 'placeholder', 'file'];
export const INTERACTIONS = ['pat', 'shy', 'surprised'];

export const DEFAULT_SETTINGS = {
  voice: {
    enabled: false,
    backendUrl: 'http://127.0.0.1:8199/v1/audio/speech',
    apiKey: '',
    model: '',
    voice: 'echan',
    responseFormat: 'pcm',
    speed: null,
    referenceAudio: '',
    referenceText: '',
    extra: '',
  },
  fallback: {
    enabled: true,
    vowel: 'o',
    pitchHz: 220,
    rate: 6,
    volume: 0.5,
  },
  alerts: {
    ask: {
      enabled: true,
      mode: 'auto',
      text: 'おじさん、確認してほしいことがあるよ',
      file: '',
    },
    done: {
      enabled: true,
      mode: 'auto',
      text: 'おじさん、おわったよ',
      file: '',
    },
  },
  interactions: {
    pat: { text: 'Hehe... that feels nice.', file: 'interactions/pat.wav' },
    shy: { text: "H-hey! Don't poke me like that!", file: 'interactions/shy.wav' },
    surprised: { text: 'Wah! You startled me!', file: 'interactions/surprised.wav' },
  },
};

export function webSettingsPath(ctx) {
  return path.join(dataDir(ctx), 'web-settings.json');
}

const str = (value, fallback = '', max = 4096) =>
  typeof value === 'string' ? value.trim().slice(0, max) : fallback;

const bool = (value, fallback) => (typeof value === 'boolean' ? value : fallback);

const num = (value, fallback, min, max) => {
  const n = Number(value);
  if (!Number.isFinite(n)) return fallback;
  return Math.min(max, Math.max(min, n));
};

/** @param {any} raw */
export function normalizeSettings(raw) {
  const v = raw && typeof raw === 'object' ? (raw.voice ?? {}) : {};
  const f = raw && typeof raw === 'object' ? (raw.fallback ?? {}) : {};
  const a = raw && typeof raw === 'object' ? (raw.alerts ?? {}) : {};
  const inter = raw && typeof raw === 'object' ? (raw.interactions ?? {}) : {};
  const d = DEFAULT_SETTINGS;
  const speed = Number(v.speed);
  const alert = (value, fallback) => ({
    enabled: bool(value?.enabled, fallback.enabled),
    mode: ALERT_MODES.includes(value?.mode) ? value.mode : fallback.mode,
    text: str(value?.text, fallback.text, 200),
    file: str(value?.file, fallback.file ?? '', 2048),
  });
  const interaction = (value, fallback) => ({
    text: str(value?.text, fallback.text, 200),
    file: str(value?.file, fallback.file ?? '', 2048),
  });
  return {
    voice: {
      enabled: bool(v.enabled, d.voice.enabled),
      backendUrl: str(v.backendUrl, d.voice.backendUrl, 2048),
      apiKey: str(v.apiKey, d.voice.apiKey, 2048),
      model: str(v.model, d.voice.model, 256),
      voice: str(v.voice, d.voice.voice, 256),
      responseFormat: FORMATS.includes(v.responseFormat)
        ? v.responseFormat
        : d.voice.responseFormat,
      speed:
        v.speed === null || v.speed === undefined || v.speed === '' || !Number.isFinite(speed)
          ? null
          : Math.min(4, Math.max(0.25, speed)),
      referenceAudio: str(v.referenceAudio, d.voice.referenceAudio, 2048),
      referenceText: str(v.referenceText, d.voice.referenceText, 2000),
      extra: str(v.extra, d.voice.extra, 4000),
    },
    fallback: {
      enabled: bool(f.enabled, d.fallback.enabled),
      vowel: VOWELS.includes(f.vowel) ? f.vowel : d.fallback.vowel,
      pitchHz: num(f.pitchHz, d.fallback.pitchHz, 80, 800),
      rate: num(f.rate, d.fallback.rate, 1, 20),
      volume: num(f.volume, d.fallback.volume, 0, 1),
    },
    alerts: {
      ask: alert(a.ask, d.alerts.ask),
      done: alert(a.done, d.alerts.done),
    },
    interactions: {
      pat: interaction(inter.pat, d.interactions.pat),
      shy: interaction(inter.shy, d.interactions.shy),
      surprised: interaction(inter.surprised, d.interactions.surprised),
    },
  };
}

export function loadSettings(ctx) {
  try {
    return normalizeSettings(JSON.parse(readFileSync(webSettingsPath(ctx), 'utf8')));
  } catch {
    return normalizeSettings({});
  }
}

/** @param {any} patch */
export function saveSettings(patch, ctx) {
  const current = loadSettings(ctx);
  const next = normalizeSettings({
    voice: {
      ...current.voice,
      ...(patch?.voice && typeof patch.voice === 'object' ? patch.voice : {}),
    },
    fallback: {
      ...current.fallback,
      ...(patch?.fallback && typeof patch.fallback === 'object' ? patch.fallback : {}),
    },
    alerts: {
      ask: {
        ...current.alerts.ask,
        ...(patch?.alerts?.ask && typeof patch.alerts.ask === 'object' ? patch.alerts.ask : {}),
      },
      done: {
        ...current.alerts.done,
        ...(patch?.alerts?.done && typeof patch.alerts.done === 'object' ? patch.alerts.done : {}),
      },
    },
    interactions: {
      pat: {
        ...current.interactions.pat,
        ...(patch?.interactions?.pat && typeof patch.interactions.pat === 'object'
          ? patch.interactions.pat
          : {}),
      },
      shy: {
        ...current.interactions.shy,
        ...(patch?.interactions?.shy && typeof patch.interactions.shy === 'object'
          ? patch.interactions.shy
          : {}),
      },
      surprised: {
        ...current.interactions.surprised,
        ...(patch?.interactions?.surprised && typeof patch.interactions.surprised === 'object'
          ? patch.interactions.surprised
          : {}),
      },
    },
  });
  const file = webSettingsPath(ctx);
  mkdirSync(path.dirname(file), { recursive: true });
  writeFileSync(file, `${JSON.stringify(next, null, 2)}\n`);
  return next;
}

/** Resolve a user-entered path: `~`, absolute paths, or paths relative to the echan data folder. */
export function resolveUserPath(input, ctx) {
  const text = str(input, '', 2048);
  if (!text) return '';
  let expanded = text;
  if (text === '~') expanded = os.homedir();
  else if (text.startsWith('~/') || text.startsWith('~\\'))
    expanded = path.join(os.homedir(), text.slice(2));
  return path.isAbsolute(expanded) ? path.resolve(expanded) : path.resolve(dataDir(ctx), expanded);
}

/** @param {string} input */
export function checkPath(input, ctx) {
  const resolved = resolveUserPath(input, ctx);
  if (!resolved) return { ok: false, error: '路径为空' };
  if (!existsSync(resolved)) return { ok: true, path: resolved, exists: false };
  const stat = statSync(resolved);
  return {
    ok: true,
    path: resolved,
    exists: true,
    isFile: stat.isFile(),
    size: stat.size,
  };
}

/**
 * Accept either a base URL (`http://host:port`) or an endpoint and return the speech endpoint.
 * @param {string} input
 */
export function speechEndpoint(input) {
  const text = str(input, '', 2048).replace(/\/+$/, '');
  if (!text) return '';
  const url = new URL(text);
  if (url.protocol !== 'http:' && url.protocol !== 'https:') throw new Error('地址必须是 http(s)');
  const base = url.pathname.replace(/\/+$/, '');
  if (/\/v1\/audio\/speech$/.test(base)) url.pathname = base;
  else if (/\/v1$/.test(base)) url.pathname = `${base}/audio/speech`;
  else url.pathname = `${base}/v1/audio/speech`;
  return url.href;
}
