// Unit tests for the echan-web server half: script injection, the session-event mapping, and the
// polled state routes. Run: node --test dsh-plugin/test/
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { apply } from '../server/index.js';

/** A cordis context stand-in that records handlers and lets a test fire them. */
function fakeRoot() {
  /** @type {Record<string, Function[]>} */
  const handlers = {};
  /** @type {any[]} */
  const routes = [];
  /** @type {((ctx: any) => void) | null} */
  let injectCallback = null;
  return {
    on(name, fn) {
      (handlers[name] ??= []).push(fn);
      return () => {};
    },
    get() {
      return undefined;
    },
    effect() {
      return () => {};
    },
    inject(_services, callback) {
      injectCallback = callback;
    },
    connect() {
      injectCallback?.({
        webServer: {
          register(route) {
            routes.push(route);
            return () => {};
          },
        },
      });
    },
    emit(name, ...args) {
      for (const fn of handlers[name] ?? []) fn(...args);
    },
    route(urlPath) {
      return routes.find((route) => route.path === urlPath);
    },
    routes,
  };
}

function fakeRequest({ method = 'GET', url = '/', host = '127.0.0.1:3080', body = null } = {}) {
  /** @type {Record<string, Function[]>} */
  const listeners = {};
  const req = {
    method,
    url,
    headers: { host },
    on(event, handler) {
      (listeners[event] ??= []).push(handler);
      return req;
    },
    destroy() {
      for (const handler of listeners.error ?? []) handler(new Error('destroyed'));
    },
  };
  queueMicrotask(() => {
    if (body !== null) {
      const chunk = Buffer.from(JSON.stringify(body));
      for (const handler of listeners.data ?? []) handler(chunk);
    }
    for (const handler of listeners.end ?? []) handler();
  });
  return req;
}

function fakeResponse() {
  const res = {
    statusCode: 200,
    headers: {},
    body: '',
    setHeader(name, value) {
      this.headers[name.toLowerCase()] = value;
    },
    end(chunk) {
      if (chunk !== undefined) this.body += chunk;
      this.done = true;
    },
  };
  return res;
}

async function call(root, urlPath, options) {
  const pathOnly = urlPath.split('?')[0];
  const route = root.route(pathOnly);
  assert.ok(route, `route ${pathOnly} is registered`);
  const res = fakeResponse();
  await route.handler(fakeRequest({ ...options, url: urlPath }), res);
  if (res.body && String(res.headers['content-type'] ?? '').includes('json')) {
    res.json = JSON.parse(res.body);
  }
  return res;
}

function setup() {
  const root = fakeRoot();
  apply(root);
  root.connect();
  return root;
}

const SESSION = { header: { id: 'session-1' } };

function say(root, turn, step, text, toolCallId) {
  root.emit('session/event', SESSION, {
    type: 'assistant/message',
    data: {
      turn,
      step,
      interrupted: false,
      message: {
        content: [
          { type: 'text', text },
          ...(toolCallId ? [{ type: 'tool-call', id: toolCallId }] : []),
        ],
        source: { provider: 'deepseek', model: 'deepseek-chat' },
      },
    },
  });
}

test('injects the overlay script exactly once', () => {
  const root = setup();
  const table = [];
  root.emit('webserver/index-inject', table);
  assert.equal(table.length, 1);
  assert.equal(table[0].kind, 'script');
  assert.match(table[0].text, /\/echan\/widget\.js/);

  root.emit('webserver/index-inject', table);
  assert.equal(table.length, 1, 'a second pass must not add a duplicate row');
});

test('serves config, state and the renderer page', async () => {
  const root = setup();
  const config = await call(root, '/echan/api/config.json');
  assert.equal(config.statusCode, 200);
  assert.equal(config.json.hooks.pre_tool, 'focus');
  assert.ok(config.json.motions?.cues?.idle);

  const state = await call(root, '/echan/api/state.json?since=0');
  assert.equal(state.statusCode, 200);
  assert.deepEqual(state.json.events, []);

  assert.ok(root.route('/echan/client/overlay.css'), 'the overlay stylesheet is served');
  assert.ok(root.route('/echan/app/renderer/renderer.js'), 'the renderer entry is served');
  assert.ok(root.route('/echan/app/shared/mixer.js'), 'shared renderer modules are served');
  assert.ok(
    root.route('/echan/app/renderer/fonts/YuseiMagic-Regular.ttf'),
    'the dialogue font is served'
  );
  assert.ok(root.route('/echan/client/host.js'), 'the browser host shim is served');
  assert.equal(
    root.route('/echan/app/shared/paths.js'),
    undefined,
    'node-only modules are not shipped to the browser'
  );
});

test('a tool call becomes the pre_tool hook', async () => {
  const root = setup();
  root.emit('session/event', SESSION, {
    type: 'tool/call',
    data: { turn: 1, step: 1 },
  });
  const state = await call(root, '/echan/api/state.json?since=0');
  assert.deepEqual(
    state.json.events.map((event) => [event.type, event.hook]),
    [['hook', 'pre_tool']]
  );
});

test('a failed tool result becomes post_tool_error only', async () => {
  const root = setup();
  say(root, 1, 1, 'checking', 'call-1');
  root.emit('session/event', SESSION, {
    type: 'tool/result',
    data: { turn: 1, step: 1, message: { toolCallId: 'call-1', isError: true } },
  });
  const state = await call(root, '/echan/api/state.json?since=0');
  assert.deepEqual(
    state.json.events.map((event) => event.hook),
    ['post_tool_error']
  );

  const ok = setup();
  say(ok, 1, 1, 'checking', 'call-1');
  ok.emit('session/event', SESSION, {
    type: 'tool/result',
    data: { turn: 1, step: 1, message: { toolCallId: 'call-1', isError: false } },
  });
  const clean = await call(ok, '/echan/api/state.json?since=0');
  assert.deepEqual(clean.json.events, [], 'a successful tool result stays quiet');
});

test('a completed turn shows the reply and returns her to idle', async () => {
  const root = setup();
  say(root, 1, 1, 'テストは全部通ったよ');
  root.emit('session/event', SESSION, {
    type: 'turn/end',
    data: { turn: 1, reason: { kind: 'completed' } },
  });
  const state = await call(root, '/echan/api/state.json?since=0');
  const [bubble, hook, alert] = state.json.events;
  assert.equal(bubble.type, 'bubble');
  assert.equal(bubble.text, 'テストは全部通ったよ');
  assert.equal(hook.hook, 'stop');
  assert.deepEqual(alert, { seq: 3, type: 'alert', alert: 'done' });
});

test('approvals and user questions emit the ask alert', async () => {
  const root = setup();
  let approvalContinued = false;
  let questionContinued = false;
  root.emit(
    'approval/request',
    { toolName: 'bash', agent: { session: { id: 'session-1' } } },
    () => {
      approvalContinued = true;
      return Promise.resolve();
    }
  );
  root.emit(
    'user-questions/request',
    { questions: [{ id: 'q1', question: 'Which one?' }], agent: { session: { id: 'session-1' } } },
    () => {
      questionContinued = true;
      return Promise.resolve();
    }
  );
  assert.equal(approvalContinued, true);
  assert.equal(questionContinued, true);
  const state = await call(root, '/echan/api/state.json?since=0');
  const kinds = state.json.events.map((event) => [event.type, event.hook ?? event.alert]);
  assert.deepEqual(kinds, [
    ['hook', 'approval'],
    ['alert', 'ask'],
    ['hook', 'question'],
    ['alert', 'ask'],
  ]);
});

test('an interrupted turn says nothing', async () => {
  const root = setup();
  root.emit('session/event', SESSION, {
    type: 'assistant/message',
    data: {
      turn: 1,
      step: 1,
      interrupted: true,
      message: { content: [{ type: 'text', text: 'half' }], source: { provider: 'p', model: 'm' } },
    },
  });
  root.emit('session/event', SESSION, {
    type: 'turn/end',
    data: { turn: 1, reason: { kind: 'completed' } },
  });
  const state = await call(root, '/echan/api/state.json?since=0');
  assert.deepEqual(state.json.events, []);
});

test('only new events come back for a known seq', async () => {
  const root = setup();
  root.emit('session/event', SESSION, { type: 'tool/call', data: { turn: 1, step: 1 } });
  root.emit('session/event', SESSION, { type: 'tool/call', data: { turn: 1, step: 2 } });
  const all = await call(root, '/echan/api/state.json?since=0');
  assert.equal(all.json.events.length, 2);
  const next = await call(root, `/echan/api/state.json?since=${all.json.seq}`);
  assert.deepEqual(next.json.events, []);
});

test('a POSTed command reaches the polled log', async () => {
  const root = setup();
  const res = await call(root, '/echan/api/command', {
    method: 'POST',
    body: { command: { cue: 'teasing' } },
  });
  assert.equal(res.statusCode, 200);
  const state = await call(root, '/echan/api/state.json?since=0');
  assert.deepEqual(state.json.events[0].command, { cue: 'teasing' });
});

test('requests from another host are refused', async () => {
  const root = setup();
  const res = await call(root, '/echan/api/state.json?since=0', { host: 'evil.example.com' });
  assert.equal(res.statusCode, 403);
});

test('ui switches persist in the polled state', async () => {
  const root = setup();
  await call(root, '/echan/api/ui', {
    method: 'POST',
    body: { bubble: false, mute: true, muteAlerts: true },
  });
  const state = await call(root, '/echan/api/state.json?since=0');
  assert.equal(state.json.ui.bubble, false);
  assert.equal(state.json.ui.mute, true);
  assert.equal(state.json.ui.muteAlerts, true);
});

test('settings round-trip through the data folder', async () => {
  const home = mkdtempSync(path.join(os.tmpdir(), 'echan-web-test-'));
  const previous = process.env.ECHAN_HOME;
  process.env.ECHAN_HOME = home;
  try {
    const root = setup();
    const initial = await call(root, '/echan/api/settings');
    assert.equal(initial.statusCode, 200);
    assert.equal(initial.json.settings.voice.enabled, false);

    const saved = await call(root, '/echan/api/settings', {
      method: 'POST',
      body: {
        voice: { enabled: true, backendUrl: 'http://127.0.0.1:9999', voice: 'myvoice' },
        fallback: { enabled: false, vowel: 'a', pitchHz: 330, rate: 8, volume: 0.7 },
        alerts: {
          ask: { enabled: false, mode: 'placeholder', text: 'answer me', file: 'prompts/ask.wav' },
          done: { enabled: true, mode: 'auto', text: 'all done' },
        },
        interactions: {
          pat: { text: 'nice pat', file: 'interactions/pat.wav' },
        },
      },
    });
    assert.equal(saved.statusCode, 200);
    assert.equal(saved.json.settings.voice.enabled, true);
    assert.equal(saved.json.settings.voice.voice, 'myvoice');
    assert.equal(saved.json.settings.fallback.vowel, 'a');
    assert.equal(saved.json.settings.fallback.pitchHz, 330);
    assert.equal(saved.json.settings.alerts.ask.enabled, false);
    assert.equal(saved.json.settings.alerts.ask.mode, 'placeholder');
    assert.equal(saved.json.settings.alerts.ask.file, 'prompts/ask.wav');
    assert.equal(saved.json.settings.alerts.done.text, 'all done');
    assert.equal(saved.json.settings.interactions.pat.text, 'nice pat');
    assert.equal(saved.json.settings.interactions.pat.file, 'interactions/pat.wav');
    assert.equal(saved.json.settings.interactions.shy.file, 'interactions/shy.wav');

    const reloaded = await call(root, '/echan/api/settings');
    assert.equal(reloaded.json.settings.voice.backendUrl, 'http://127.0.0.1:9999');
    assert.equal(reloaded.json.settings.fallback.enabled, false);
    assert.equal(reloaded.json.settings.alerts.ask.text, 'answer me');
    assert.equal(reloaded.json.settings.interactions.pat.text, 'nice pat');

    const config = await call(root, '/echan/api/config.json');
    assert.equal(config.json.settings.voice.voice, 'myvoice');
  } finally {
    if (previous === undefined) delete process.env.ECHAN_HOME;
    else process.env.ECHAN_HOME = previous;
    rmSync(home, { recursive: true, force: true });
  }
});

test('the settings panel can check a reference audio path', async () => {
  const home = mkdtempSync(path.join(os.tmpdir(), 'echan-web-test-'));
  const previous = process.env.ECHAN_HOME;
  process.env.ECHAN_HOME = home;
  try {
    const root = setup();
    writeFileSync(path.join(home, 'sample.wav'), 'RIFF');
    const inside = await call(root, '/echan/api/voice/check', {
      method: 'POST',
      body: { path: 'sample.wav' },
    });
    assert.equal(inside.json.ok, true);
    assert.equal(inside.json.exists, true);
    assert.equal(inside.json.size, 4);
    assert.equal(inside.json.path, path.join(home, 'sample.wav'));

    const missing = await call(root, '/echan/api/voice/check', {
      method: 'POST',
      body: { path: 'nope.wav' },
    });
    assert.equal(missing.json.ok, true);
    assert.equal(missing.json.exists, false);

    const empty = await call(root, '/echan/api/voice/check', {
      method: 'POST',
      body: { path: '' },
    });
    assert.equal(empty.statusCode, 400);
  } finally {
    if (previous === undefined) delete process.env.ECHAN_HOME;
    else process.env.ECHAN_HOME = previous;
    rmSync(home, { recursive: true, force: true });
  }
});

test('tts explains a missing backend instead of throwing', async () => {
  const root = setup();
  const res = await call(root, '/echan/api/tts', {
    method: 'POST',
    body: { text: 'こんにちは', settings: { voice: { backendUrl: '' }, fallback: {} } },
  });
  assert.equal(res.statusCode, 400);
  assert.equal(res.json.ok, false);
  assert.match(res.json.error, /后端地址/);

  const empty = await call(root, '/echan/api/tts', { method: 'POST', body: { text: '  ' } });
  assert.equal(empty.statusCode, 400);
});

test('lists imported voice files from the data folder', async () => {
  const home = mkdtempSync(path.join(os.tmpdir(), 'echan-web-test-'));
  const previous = process.env.ECHAN_HOME;
  process.env.ECHAN_HOME = home;
  try {
    const root = setup();
    const empty = await call(root, '/echan/api/voices');
    assert.deepEqual(empty.json.voices, []);
  } finally {
    if (previous === undefined) delete process.env.ECHAN_HOME;
    else process.env.ECHAN_HOME = previous;
    rmSync(home, { recursive: true, force: true });
  }
});

test('serves configured interaction audio files by cue', async () => {
  const home = mkdtempSync(path.join(os.tmpdir(), 'echan-web-test-'));
  const previous = process.env.ECHAN_HOME;
  process.env.ECHAN_HOME = home;
  try {
    const root = setup();
    mkdirSync(path.join(home, 'interactions'), { recursive: true });
    writeFileSync(path.join(home, 'interactions', 'pat.wav'), Buffer.from('RIFF-pat'));
    await call(root, '/echan/api/settings', {
      method: 'POST',
      body: { interactions: { pat: { text: 'nice pat', file: 'interactions/pat.wav' } } },
    });
    const served = await call(root, '/echan/api/interaction-audio?kind=pat');
    assert.equal(served.statusCode, 200);
    assert.equal(served.headers['x-audio-format'], 'wav');
    assert.equal(Buffer.from(served.body).toString(), 'RIFF-pat');

    const missing = await call(root, '/echan/api/interaction-audio?kind=shy');
    assert.equal(missing.statusCode, 404);
    const invalid = await call(root, '/echan/api/interaction-audio?kind=unknown');
    assert.equal(invalid.statusCode, 400);
  } finally {
    if (previous === undefined) delete process.env.ECHAN_HOME;
    else process.env.ECHAN_HOME = previous;
    rmSync(home, { recursive: true, force: true });
  }
});

test('serves a configured alert audio file and saves TTS-generated WAV', async () => {
  const home = mkdtempSync(path.join(os.tmpdir(), 'echan-web-test-'));
  const previous = process.env.ECHAN_HOME;
  process.env.ECHAN_HOME = home;
  const previousFetch = globalThis.fetch;
  try {
    const root = setup();
    mkdirSync(path.join(home, 'prompts'), { recursive: true });
    writeFileSync(path.join(home, 'prompts', 'ask.wav'), Buffer.from('RIFF-demo'));
    await call(root, '/echan/api/settings', {
      method: 'POST',
      body: { alerts: { ask: { mode: 'file', file: 'prompts/ask.wav' }, done: {} } },
    });
    const served = await call(root, '/echan/api/alert-audio?kind=ask');
    assert.equal(served.statusCode, 200);
    assert.equal(served.headers['x-audio-format'], 'wav');

    const missing = await call(root, '/echan/api/alert-audio?kind=done');
    assert.equal(missing.statusCode, 404);

    globalThis.fetch = async () =>
      new Response(Buffer.alloc(200), {
        status: 200,
        headers: { 'content-type': 'application/octet-stream', 'x-sample-rate': '24000' },
      });
    const generated = await call(root, '/echan/api/tts/generate', {
      method: 'POST',
      body: {
        text: 'こんにちは',
        path: 'prompts/done',
        settings: {
          voice: { backendUrl: 'http://127.0.0.1:1234', responseFormat: 'pcm' },
          fallback: {},
          alerts: {},
        },
      },
    });
    assert.equal(generated.statusCode, 200);
    assert.equal(generated.json.format, 'wav');
    assert.ok(generated.json.path.endsWith(path.join('prompts', 'done.wav')));
    const wav = readFileSync(generated.json.path);
    assert.equal(wav.length, 44 + 200);
    assert.equal(wav.slice(0, 4).toString(), 'RIFF');
    assert.equal(generated.json.bytes, wav.length);
  } finally {
    globalThis.fetch = previousFetch;
    if (previous === undefined) delete process.env.ECHAN_HOME;
    else process.env.ECHAN_HOME = previous;
    rmSync(home, { recursive: true, force: true });
  }
});
