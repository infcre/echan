// The browser half of the host: implements window.echanHost for the unmodified echan renderer,
// polls the plugin for reactions, reports pointer hit tests so the page below stays usable, and
// speaks replies through the configured OpenAI-compatible backend or the local vowel fallback.

const DEFAULT_HOOKS = {
  pre_tool: 'focus',
  post_tool_error: 'worried',
  approval: 'surprised',
  question: 'surprised',
  stop: 'idle',
};
const POLL_MS = 400;
const FALLBACK_RATE = 24000;
const FORMANT = {
  o: [500, 900, 2600],
  a: [800, 1200, 2600],
  e: [500, 1800, 2600],
  i: [300, 2300, 3000],
  u: [350, 900, 2400],
};

const DEFAULT_SETTINGS = {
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
  fallback: { enabled: true, vowel: 'o', pitchHz: 220, rate: 6, volume: 0.5 },
  alerts: {
    ask: { enabled: true, mode: 'auto', text: 'おじさん、確認してほしいことがあるよ', file: '' },
    done: { enabled: true, mode: 'auto', text: 'おじさん、おわったよ', file: '' },
  },
  interactions: {
    pat: { text: 'Hehe... that feels nice.', file: 'interactions/pat.wav' },
    shy: { text: "H-hey! Don't poke me like that!", file: 'interactions/shy.wav' },
    surprised: { text: 'Wah! You startled me!', file: 'interactions/surprised.wav' },
  },
};

/** @type {{ cursor?: (gaze: number[]) => void, bubbleArea?: (area: any) => void }} */
const listeners = {};
/** @type {any} */
let avatar = null;
/** @type {((msg: any) => void) | null} */
let audioListener = null;
let hooks = { ...DEFAULT_HOOKS };
let seq = 0;
let ui = { bubble: true, mute: false, muteAlerts: false, hidden: false };
/** @type {any} */
let settings = JSON.parse(JSON.stringify(DEFAULT_SETTINGS));
let playbackId = 0;
let speaking = false;
/** @type {'reply' | 'alert' | 'interaction' | 'test' | null} */
let currentCategory = null;
const lastAlertAt = { ask: 0, done: 0 };
/** @type {Promise<void> | null} */
let interactionDone = null;
let interactionBusy = false;
let speakSeq = 0;
let pendingReply = null;
let pendingReplyTimer = null;
let turnToken = 0;
let decodeCtx = null;
let polling = false;
let dragging = false;
let lastX = 0;
let lastY = 0;

const overlay = () => /** @type {any} */ (window).__echanOverlay;
const rootEl = () => /** @type {HTMLElement | null} */ (document.getElementById('echan-root'));
const canvasEl = () => /** @type {HTMLCanvasElement} */ (document.getElementById('stage'));

/** @param {number} value @param {number} lo @param {number} hi */
const clamp = (value, lo, hi) => Math.min(hi, Math.max(lo, value));
const clone = (value) => JSON.parse(JSON.stringify(value));

/** The box she is drawn in; the renderer asks for it when placing the dialogue box. */
function viewport() {
  const root = rootEl();
  return { width: root?.clientWidth ?? 0, height: root?.clientHeight ?? 0 };
}

/** Gaze from a pointer position in page coordinates. */
function lookAt(x, y) {
  const canvas = canvasEl();
  if (!canvas) return;
  const rect = canvas.getBoundingClientRect();
  if (!rect.width || !rect.height) return;
  const gx = clamp((x - (rect.left + rect.width / 2)) / (rect.width / 2), -1, 1);
  const gy = clamp(-(y - (rect.top + rect.height / 2)) / (rect.height / 2), -1, 1);
  listeners.cursor?.([gx, gy]);
}

function applyUi(next) {
  if (!next) return;
  const prev = ui;
  const merged = { ...ui, ...next };
  const changed =
    merged.bubble !== ui.bubble ||
    merged.mute !== ui.mute ||
    merged.muteAlerts !== ui.muteAlerts ||
    merged.hidden !== ui.hidden;
  ui = merged;
  if (changed) overlay()?.ui({ ...ui });
  if (!prev.mute && ui.mute && currentCategory === 'reply') stopSpeaking();
  if (!prev.muteAlerts && ui.muteAlerts && currentCategory === 'alert') stopSpeaking();
  if (!avatar) return;
  avatar.mixer.ui.bubble = ui.bubble;
  // The two selective mutes are enforced when scheduling speech, not by zeroing the output gain.
  avatar.mixer.ui.mute = false;
  avatar.bubble.setEnabled(ui.bubble);
}

function clearPendingReply() {
  if (pendingReplyTimer) clearTimeout(pendingReplyTimer);
  pendingReplyTimer = null;
  pendingReply = null;
}

function finishTurn() {
  if (pendingReplyTimer) clearTimeout(pendingReplyTimer);
  pendingReplyTimer = null;
  const text = pendingReply;
  pendingReply = null;
  const token = turnToken;
  void (async () => {
    const alert = await playAlert('done');
    if (alert?.ok && alert.done) {
      try {
        await alert.done;
      } catch {
        // playback was replaced or stopped
      }
    }
    if (token !== turnToken) return;
    if (text) void speak(text, { category: 'reply', bubble: false });
  })();
}

function applyEvents(events) {
  for (const event of events) {
    if (!event || typeof event.type !== 'string') continue;
    if (event.type === 'hook') {
      const cue = hooks[event.hook];
      if (cue && !interactionBusy) avatar?.run({ cue });
    } else if (event.type === 'bubble') {
      avatar?.bubble.say(event.text, event.seconds ?? 8);
      clearPendingReply();
      pendingReply = event.text;
      const token = ++turnToken;
      // If an alert:done follows in the same poll batch, finishTurn handles both in order.
      pendingReplyTimer = setTimeout(() => {
        if (token !== turnToken || pendingReply !== event.text) return;
        pendingReply = null;
        pendingReplyTimer = null;
        void speak(event.text, { category: 'reply', bubble: false });
      }, 0);
    } else if (event.type === 'alert') {
      if (event.alert === 'ask') void playAlert('ask');
      else if (event.alert === 'done') finishTurn();
    } else if (event.type === 'command') {
      avatar?.run(event.command);
    } else if (event.type === 'ui') {
      applyUi(event.ui);
    }
  }
}

async function poll() {
  if (polling) return;
  polling = true;
  try {
    const res = await fetch(`/echan/api/state.json?since=${seq}`, { cache: 'no-store' });
    if (res.ok) {
      const data = await res.json();
      seq = data.seq ?? seq;
      applyUi(data.ui);
      if (Array.isArray(data.events) && data.events.length) applyEvents(data.events);
    }
  } catch {
    // the server may be restarting; the next tick retries
  } finally {
    polling = false;
  }
}

function emitBubbleArea() {
  const { width, height } = viewport();
  listeners.bubbleArea?.({ x: 0, y: 0, width, height });
}

// --- speech playback ---

/** @param {any} msg */
function emitAudio(msg) {
  audioListener?.(msg);
}

function setSpeaking(next) {
  if (speaking === next) return;
  speaking = next;
  overlay()?.speaking?.(speaking);
}

function stopSpeaking() {
  const id = playbackId;
  playbackId += 1;
  currentCategory = null;
  if (!speaking) return;
  setSpeaking(false);
  emitAudio({ type: 'abort', id });
}

/** @param {Float32Array} samples */
function floatToPcm16(samples) {
  const bytes = new Uint8Array(samples.length * 2);
  const view = new DataView(bytes.buffer);
  for (let i = 0; i < samples.length; i += 1) {
    const sample = Math.max(-1, Math.min(1, samples[i]));
    view.setInt16(i * 2, sample < 0 ? sample * 0x8000 : sample * 0x7fff, true);
  }
  return bytes;
}

/** @param {ArrayBuffer} buffer @param {number} fallbackRate */
async function decodeCompressed(buffer, fallbackRate) {
  if (!decodeCtx) decodeCtx = new AudioContext();
  const decoded = await decodeCtx.decodeAudioData(buffer.slice(0));
  const frames = decoded.length;
  const channels = decoded.numberOfChannels;
  const rate = decoded.sampleRate || fallbackRate;
  const mono = new Float32Array(frames);
  for (let c = 0; c < channels; c += 1) {
    const data = decoded.getChannelData(c);
    for (let i = 0; i < frames; i += 1) mono[i] += data[i] / channels;
  }
  return { bytes: floatToPcm16(mono), rate, duration: frames / rate, samples: mono };
}

/** @param {string} text @param {any} [override] */
async function requestBackend(text, override) {
  const res = await fetch('/echan/api/tts', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(override ? { text, settings: override } : { text }),
  });
  if (!res.ok) {
    let message = `HTTP ${res.status}`;
    try {
      const body = await res.json();
      if (body?.error) message = body.error;
    } catch {
      const textBody = await res.text().catch(() => '');
      if (textBody) message = textBody.slice(0, 200);
    }
    throw new Error(message);
  }
  const format = (res.headers.get('x-audio-format') || 'pcm').toLowerCase();
  const rate = Number(res.headers.get('x-sample-rate')) || 44100;
  const buffer = await res.arrayBuffer();
  if (format === 'pcm') {
    return { bytes: new Uint8Array(buffer), rate, duration: buffer.byteLength / 2 / rate };
  }
  return decodeCompressed(buffer, rate);
}

/** @param {string} kind @param {any} [override] */
async function requestAlertAudio(kind, override) {
  const res = override
    ? await fetch('/echan/api/alert-audio', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ kind, settings: override }),
      })
    : await fetch(`/echan/api/alert-audio?kind=${encodeURIComponent(kind)}`, {
        cache: 'no-store',
      });
  if (!res.ok) {
    let message = `HTTP ${res.status}`;
    try {
      const body = await res.json();
      if (body?.error) message = body.error;
    } catch {
      const textBody = await res.text().catch(() => '');
      if (textBody) message = textBody.slice(0, 200);
    }
    throw new Error(message);
  }
  const buffer = await res.arrayBuffer();
  if (!buffer.byteLength) throw new Error('音频文件为空');
  return decodeCompressed(buffer, 44100);
}

/** @param {string} kind @param {any} [override] */
async function requestInteractionAudio(kind, override) {
  const res = override
    ? await fetch('/echan/api/interaction-audio', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ kind, settings: override }),
      })
    : await fetch(`/echan/api/interaction-audio?kind=${encodeURIComponent(kind)}`, {
        cache: 'no-store',
      });
  if (!res.ok) {
    let message = `HTTP ${res.status}`;
    try {
      const body = await res.json();
      if (body?.error) message = body.error;
    } catch {
      const textBody = await res.text().catch(() => '');
      if (textBody) message = textBody.slice(0, 200);
    }
    throw new Error(message);
  }
  const buffer = await res.arrayBuffer();
  if (!buffer.byteLength) throw new Error('音频文件为空');
  return decodeCompressed(buffer, 44100);
}

/** @param {string} text @param {string} pathValue @param {any} [override] */
async function generateAudio(text, pathValue, override) {
  const res = await fetch('/echan/api/tts/generate', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ text, path: pathValue, ...(override ? { settings: override } : {}) }),
  });
  const data = await res.json().catch(() => null);
  if (!res.ok || !data?.ok) throw new Error(data?.error ?? `生成失败（HTTP ${res.status}）`);
  return data;
}

/** @param {string} text @param {any} options */
function vowelFallback(text, options) {
  const vowel = FORMANT[options.vowel] ?? FORMANT.o;
  const pitch = clamp(Number(options.pitchHz) || 220, 80, 800);
  const rate = clamp(Number(options.rate) || 6, 1, 20);
  const volume = clamp(Number(options.volume ?? 0.5), 0, 1);
  /** @type {number[]} */
  const out = [];
  const silence = (seconds) => {
    const count = Math.max(0, Math.floor(seconds * FALLBACK_RATE));
    for (let i = 0; i < count; i += 1) out.push(0);
  };
  const nyquist = FALLBACK_RATE / 2;
  const maxHarmonic = Math.max(1, Math.min(24, Math.floor(nyquist / pitch)));
  /** @type {number[]} */
  const amps = [];
  for (let h = 1; h <= maxHarmonic; h += 1) {
    const f = pitch * h;
    const gain =
      1.0 * Math.exp(-(((f - vowel[0]) / 110) ** 2)) +
      0.7 * Math.exp(-(((f - vowel[1]) / 140) ** 2)) +
      0.25 * Math.exp(-(((f - vowel[2]) / 400) ** 2)) +
      0.03;
    amps.push(gain / h);
  }
  const energy = Math.sqrt(amps.reduce((sum, a) => sum + a * a, 0)) || 1;
  const tone = (seconds) => {
    const count = Math.floor(seconds * FALLBACK_RATE);
    const attack = Math.max(1, Math.min(0.008 * FALLBACK_RATE, count * 0.2));
    const release = Math.max(1, Math.min(0.035 * FALLBACK_RATE, count * 0.3));
    for (let i = 0; i < count; i += 1) {
      const t = i / FALLBACK_RATE;
      let env = 1;
      if (i < attack) env = i / attack;
      else if (i > count - release) env = (count - i) / release;
      let value = 0;
      for (let h = 0; h < amps.length; h += 1) {
        value += amps[h] * Math.sin(2 * Math.PI * pitch * (h + 1) * t);
      }
      out.push((value / energy) * env);
    }
  };
  const syllable = 1 / rate;
  silence(0.04);
  for (const char of [...text]) {
    if (/\s/.test(char)) {
      silence(0.05);
    } else if (/[。．.!！?？…、,，;；:：]/.test(char)) {
      silence(Math.max(0.08, 0.5 * syllable));
    } else {
      tone(syllable);
      silence(0.012);
    }
  }
  silence(0.06);
  let peak = 0;
  for (const value of out) peak = Math.max(peak, Math.abs(value));
  const gain = peak > 0 ? (0.85 / peak) * volume : 0;
  const samples = new Float32Array(out.length);
  for (let i = 0; i < out.length; i += 1) samples[i] = out[i] * gain;
  return {
    bytes: floatToPcm16(samples),
    rate: FALLBACK_RATE,
    duration: out.length / FALLBACK_RATE,
  };
}

/**
 * Builds the fallback vowel sequence from a saved TTS vowel sample (if present).
 * @param {string} text
 * @param {any} options
 * @param {{ samples?: Float32Array, rate?: number } | null} sample
 */
function sampleFallback(text, options, sample) {
  const src = sample?.samples;
  const srcRate = Number(sample?.rate) || FALLBACK_RATE;
  if (!src || src.length < 32) return null;
  let srcPeak = 0;
  for (let i = 0; i < src.length; i += 1) srcPeak = Math.max(srcPeak, Math.abs(src[i]));
  if (srcPeak < 1e-4) return null;
  const threshold = srcPeak * 0.05;
  let first = 0;
  while (first < src.length - 1 && Math.abs(src[first]) < threshold) first += 1;
  let last = src.length - 1;
  while (last > first && Math.abs(src[last]) < threshold) last -= 1;
  if (last - first < 16) return null;
  const pitch = clamp(Number(options.pitchHz) || 220, 80, 800);
  const rate = clamp(Number(options.rate) || 6, 1, 20);
  const volume = clamp(Number(options.volume ?? 0.5), 0, 1);
  const step = (srcRate / FALLBACK_RATE) * (pitch / 220);
  /** @type {number[]} */
  const wave = [];
  for (let pos = first; pos <= last; pos += step) {
    const i = Math.floor(pos);
    const frac = pos - i;
    const a = src[i] ?? 0;
    const b = src[Math.min(last, i + 1)] ?? a;
    wave.push(a + (b - a) * frac);
  }
  if (wave.length < 2) return null;
  const syllableCount = Math.max(1, Math.floor((1 / rate) * FALLBACK_RATE));
  const clip = new Float32Array(syllableCount);
  const wrapFade = Math.max(
    1,
    Math.min(Math.floor(0.004 * FALLBACK_RATE), Math.floor(wave.length * 0.1))
  );
  const loops = wave.length < syllableCount;
  for (let i = 0; i < syllableCount; i += 1) {
    const pos = i % wave.length;
    let value = wave[pos];
    if (loops) {
      if (pos < wrapFade) value *= pos / wrapFade;
      else if (wave.length - pos <= wrapFade) value *= (wave.length - pos - 1) / wrapFade;
    }
    clip[i] = value;
  }
  const attack = Math.max(1, Math.min(0.008 * FALLBACK_RATE, syllableCount * 0.2));
  const release = Math.max(1, Math.min(0.035 * FALLBACK_RATE, syllableCount * 0.3));
  for (let i = 0; i < syllableCount; i += 1) {
    let env = 1;
    if (i < attack) env = i / attack;
    else if (i >= syllableCount - release) env = (syllableCount - i) / release;
    clip[i] *= env;
  }
  /** @type {number[]} */
  const out = [];
  const silence = (seconds) => {
    const count = Math.max(0, Math.floor(seconds * FALLBACK_RATE));
    for (let i = 0; i < count; i += 1) out.push(0);
  };
  const syllable = 1 / rate;
  silence(0.04);
  for (const char of [...text]) {
    if (/\s/.test(char)) {
      silence(0.05);
    } else if (/[。．.!！?？…、,，;；:：]/.test(char)) {
      silence(Math.max(0.08, 0.5 * syllable));
    } else {
      for (let i = 0; i < clip.length; i += 1) out.push(clip[i]);
      silence(0.012);
    }
  }
  silence(0.06);
  let peak = 0;
  for (const value of out) peak = Math.max(peak, Math.abs(value));
  const gain = peak > 0 ? (0.85 / peak) * volume : 0;
  const samples = new Float32Array(out.length);
  for (let i = 0; i < out.length; i += 1) samples[i] = out[i] * gain;
  return {
    bytes: floatToPcm16(samples),
    rate: FALLBACK_RATE,
    duration: out.length / FALLBACK_RATE,
  };
}

/**
 * Speaks one line. Uses the configured backend, falling back to the local vowel synth on failure
 * (or when no backend is set).
 * @param {string} text
 * @param {{
 *   test?: boolean, settings?: any, bubble?: boolean,
 *   category?: 'reply' | 'alert' | 'interaction' | 'test', placeholder?: boolean,
 *   fileKind?: 'ask' | 'done', interactionKind?: 'pat' | 'shy' | 'surprised'
 * }} [options]
 */
async function speak(text, options = {}) {
  const clean = String(text ?? '')
    .trim()
    .slice(0, 1000);
  if (!clean) return { ok: false, error: '没有可朗读的文本' };
  const conf = options.settings ?? settings;
  const voice = conf.voice ?? settings.voice;
  const fallback = conf.fallback ?? settings.fallback;
  const category = options.category ?? 'reply';
  if (!options.test) {
    if (category === 'reply' && (!voice.enabled || ui.mute)) return { ok: false, skipped: true };
    if (category === 'alert' && ui.muteAlerts) return { ok: false, skipped: true };
  }
  const seq = (speakSeq += 1);
  if (category !== 'interaction' && !options.test) {
    while (interactionDone) {
      const gate = interactionDone;
      await gate.catch(() => {});
      if (seq !== speakSeq) return { ok: false, cancelled: true };
    }
  }
  if (seq !== speakSeq) return { ok: false, cancelled: true };
  stopSpeaking();
  const id = (playbackId += 1);
  let result = null;
  let backendError = '';
  let fallbackSource = '';
  if (options.placeholder) {
    // local vowel synth only
  } else if (options.interactionKind) {
    try {
      result = await requestInteractionAudio(
        options.interactionKind,
        options.test ? conf : undefined
      );
    } catch (error) {
      backendError = /** @type {Error} */ (error).message;
    }
  } else if (options.fileKind) {
    try {
      result = await requestAlertAudio(options.fileKind, options.test ? conf : undefined);
    } catch (error) {
      backendError = /** @type {Error} */ (error).message;
    }
  } else if (voice.backendUrl) {
    try {
      result = await requestBackend(clean, options.test ? conf : undefined);
    } catch (error) {
      backendError = /** @type {Error} */ (error).message;
    }
  } else {
    backendError = '未填写音频后端地址';
  }
  if (!result && !options.interactionKind && (options.placeholder || fallback?.enabled)) {
    try {
      let sample = null;
      const vowel = String(fallback?.vowel || 'o');
      try {
        const res = await fetch(`/echan/api/fallback-vowel?vowel=${encodeURIComponent(vowel)}`, {
          cache: 'no-store',
        });
        if (res.ok) {
          const buffer = await res.arrayBuffer();
          if (buffer.byteLength) sample = await decodeCompressed(buffer, FALLBACK_RATE);
        }
      } catch {
        // fall back to the local oscillator when no saved vowel sample is available
      }
      if (sample) result = sampleFallback(clean, fallback, sample);
      if (result) {
        fallbackSource = 'tts-sample';
      } else {
        result = vowelFallback(clean, fallback);
        fallbackSource = 'oscillator';
      }
    } catch (error) {
      backendError = `${backendError}${backendError ? '；' : ''}${/** @type {Error} */ (error).message}`;
    }
  }
  if (id !== playbackId) return { ok: false, cancelled: true };
  if (!result) return { ok: false, error: backendError || '没有可用的朗读方式' };
  currentCategory = category;
  setSpeaking(true);
  emitAudio({ type: 'start', id, rate: result.rate, generation: `web-${id}` });
  emitAudio({ type: 'data', id, bytes: result.bytes });
  const duration = result.duration ?? result.bytes.length / 2 / result.rate;
  if (options.bubble !== false) {
    avatar?.bubble?.say(clean, Math.max(3, Math.min(30, duration + 1)));
  }
  const done = (async () => {
    try {
      const ended = avatar?.audio?.end?.(id) ?? Promise.resolve();
      await Promise.race([
        ended,
        new Promise((resolve) => setTimeout(resolve, Math.ceil((duration + 2) * 1000))),
      ]);
    } catch {
      // the stream was replaced or stopped
    }
    if (id === playbackId) {
      setSpeaking(false);
      if (currentCategory === category) currentCategory = null;
    }
  })();
  return {
    ok: true,
    duration,
    degraded: Boolean(backendError),
    backendError: backendError || undefined,
    fallbackSource: fallbackSource || undefined,
    done,
  };
}

/**
 * Plays one short alert sound: `ask` when the user must answer, `done` when a task finishes.
 * @param {'ask' | 'done'} kind
 * @param {{ test?: boolean, settings?: any }} [options]
 */
async function playAlert(kind, options = {}) {
  const conf = options.settings ?? settings;
  const alert = conf.alerts?.[kind] ?? settings.alerts?.[kind];
  if (!alert) return { ok: false, error: '未知提示音' };
  if (!options.test) {
    if (!alert.enabled || ui.muteAlerts) return { ok: false, skipped: true };
    const now = Date.now();
    if (now - (lastAlertAt[kind] || 0) < 900) return { ok: false, skipped: true };
    lastAlertAt[kind] = now;
  }
  const fallbackText =
    kind === 'ask' ? 'おじさん、確認してほしいことがあるよ' : 'おじさん、おわったよ';
  const text = String(alert.text ?? '').trim() || fallbackText;
  const baseFallback = conf.fallback ?? settings.fallback;
  const pitchScale = kind === 'ask' ? 1.25 : 0.85;
  const fallback = {
    ...baseFallback,
    pitchHz: clamp((Number(baseFallback?.pitchHz) || 220) * pitchScale, 80, 800),
  };
  const mode =
    alert.mode === 'placeholder' ? 'placeholder' : alert.mode === 'file' ? 'file' : 'auto';
  return speak(text, {
    ...options,
    settings: { ...conf, fallback },
    category: 'alert',
    placeholder: mode === 'placeholder',
    ...(mode === 'file' ? { fileKind: kind } : {}),
    bubble: false,
  });
}

/**
 * Plays one click interaction response (bubble + pre-generated audio file).
 * Clicking preempts current speech; automatic speech waits for the interaction to finish.
 * @param {'pat' | 'shy' | 'surprised'} cue
 * @param {{ test?: boolean, settings?: any }} [options]
 */
async function playInteraction(cue, options = {}) {
  const conf = options.settings ?? settings;
  const interactions = conf.interactions ?? settings.interactions ?? {};
  const entry = interactions[cue];
  if (!entry) return { ok: false, error: '未知互动反应' };
  const fallbackText = {
    pat: 'Hehe... that feels nice.',
    shy: "H-hey! Don't poke me like that!",
    surprised: 'Wah! You startled me!',
  };
  const text = String(entry.text ?? '').trim() || fallbackText[cue] || '';
  const voice = conf.voice ?? settings.voice;
  if (!options.test && voice?.enabled !== true) {
    stopSpeaking();
    if (text) avatar?.bubble?.say(text, 3.5);
    return { ok: true, silent: true };
  }
  /** @type {() => void} */
  let resolveGate = () => {};
  const gate = new Promise((resolve) => {
    resolveGate = () => resolve(undefined);
  });
  interactionDone = gate;
  interactionBusy = true;
  const finish = () => {
    resolveGate();
    if (interactionDone === gate) {
      interactionDone = null;
      interactionBusy = false;
    }
  };
  /** @type {any} */
  let result;
  try {
    result = await speak(text, {
      category: 'interaction',
      interactionKind: cue,
      bubble: true,
      test: options.test,
      settings: conf,
    });
  } catch (error) {
    finish();
    return { ok: false, error: /** @type {Error} */ (error).message };
  }
  if (result?.cancelled) {
    finish();
    return result;
  }
  if (result?.ok && result.done) {
    void result.done.finally(finish);
    return result;
  }
  finish();
  if (text) {
    avatar?.bubble?.say(text, 3.5);
    return { ...(result || {}), ok: true, bubbleOnly: true, error: result?.error };
  }
  return result ?? { ok: false, error: '互动音频不可用' };
}

async function saveSettings(next) {
  const body = {
    voice: next?.voice ?? settings.voice,
    fallback: next?.fallback ?? settings.fallback,
    alerts: next?.alerts ?? settings.alerts,
    interactions: next?.interactions ?? settings.interactions,
  };
  const res = await fetch('/echan/api/settings', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
  });
  const data = await res.json().catch(() => null);
  if (!res.ok || !data?.ok) throw new Error(data?.error ?? `保存失败（HTTP ${res.status}）`);
  settings = data.settings;
  if (!settings.voice.enabled && (currentCategory === 'reply' || currentCategory === 'interaction'))
    stopSpeaking();
  overlay()?.settings?.(clone(settings));
  return clone(settings);
}

const host = {
  async config() {
    const res = await fetch('/echan/api/config.json', { cache: 'no-store' });
    const config = await res.json();
    hooks = { ...DEFAULT_HOOKS, ...(config.hooks ?? {}) };
    if (config.settings) settings = { ...clone(DEFAULT_SETTINGS), ...config.settings };
    if (config.saved?.ui) applyUi(config.saved.ui);
    return config;
  },
  bubbleViewport: viewport,
  /** @param {(area: { x: number, y: number, width: number, height: number }) => void} cb */
  onBubbleArea(cb) {
    listeners.bubbleArea = cb;
    emitBubbleArea();
  },
  /** @param {(msg: any) => void} cb */
  onAudio(cb) {
    audioListener = cb;
  },
  /** @param {(gaze: number[]) => void} cb */
  onCursor(cb) {
    listeners.cursor = cb;
  },
  onRequest() {
    // the web overlay drives her through window.__echan instead of the IPC request channel
  },
  /** @param {{ ok: boolean, error?: string }} info */
  ready(info) {
    avatar = /** @type {any} */ (window).__echan ?? null;
    fetch('/echan/api/event', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        type: 'ready',
        ok: info?.ok === true,
        error: info?.error ?? null,
        model: avatar ? 'loaded' : null,
      }),
    }).catch(() => {});
    const cues = avatar?.mixer?.set?.cues
      ? Object.values(avatar.mixer.set.cues).map((cue) => ({
          name: cue.name,
          description: cue.description,
        }))
      : [];
    overlay()?.ready(cues, { ...ui }, clone(settings));
    setInterval(poll, POLL_MS);
    void poll();
  },
  changed(next) {
    if (next?.ui && typeof next.ui.bubble === 'boolean' && next.ui.bubble !== ui.bubble) {
      ui = { ...ui, bubble: next.ui.bubble };
      overlay()?.ui({ ...ui });
    }
  },
  defined() {
    // saved cues stay in the Electron app; the web overlay keeps them for this page session
  },
  pointer(over) {
    overlay()?.over(over === true);
  },
  dragStart() {
    // pointer.js banks the start position; deltas arrive through this module's pointermove
  },
  dragEnd() {
    dragging = false;
  },
  scale(delta) {
    overlay()?.scale(Number(delta) || 0);
  },
  menu(x, y) {
    overlay()?.menu(x, y);
  },
  getSettings() {
    return clone(settings);
  },
  async saveSettings(next) {
    return saveSettings(next);
  },
  speak(text, options) {
    return speak(text, options);
  },
  playAlert(kind, options) {
    return playAlert(kind, options);
  },
  interact(cue) {
    return playInteraction(/** @type {'pat' | 'shy' | 'surprised'} */ (cue));
  },
  playInteraction(kind, options) {
    return playInteraction(kind, options);
  },
  generateAudio(text, pathValue, options) {
    return generateAudio(text, pathValue, options);
  },
  stopSpeaking() {
    stopSpeaking();
  },
  async checkPath(pathValue) {
    const res = await fetch('/echan/api/voice/check', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ path: pathValue }),
    });
    return res.json();
  },
  async listVoices() {
    const res = await fetch('/echan/api/voices', { cache: 'no-store' });
    const data = await res.json().catch(() => null);
    return data?.voices ?? [];
  },
};

window.echanHost = host;

// --- pointer, gaze, dragging ---

window.addEventListener(
  'pointermove',
  (event) => {
    lookAt(event.clientX, event.clientY);
    if (!dragging) return;
    overlay()?.moveBy(event.screenX - lastX, event.screenY - lastY);
    lastX = event.screenX;
    lastY = event.screenY;
  },
  { passive: true }
);

window.addEventListener('pointerdown', (event) => {
  // pointer-events is only 'auto' while the pointer is over her pixels (pointer.js decides that).
  if (event.button !== 0) return;
  const root = rootEl();
  const canvas = canvasEl();
  if (!root || root.style.pointerEvents !== 'auto' || event.target !== canvas) return;
  dragging = true;
  lastX = event.screenX;
  lastY = event.screenY;
});

for (const name of ['pointerup', 'pointercancel', 'blur']) {
  window.addEventListener(name, () => {
    if (!dragging) return;
    dragging = false;
    overlay()?.dragEnd();
  });
}

window.addEventListener('resize', emitBubbleArea);
window.addEventListener('echan:resize', emitBubbleArea);
