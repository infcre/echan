// Renderer entry: loads the PSD2Live player, the rig, and the motion set, then wires the mixer,
// the pointer, and the dialogue box.
import { createAudio } from './audio.js';
import { createAvatar } from './avatar.js';
import { createBubble } from './bubble.js';
import { attachPointer } from './pointer.js';

const E2E = new URLSearchParams(location.search).has('e2e');
const canvas = /** @type {HTMLCanvasElement} */ (document.getElementById('stage'));
const errorEl = /** @type {HTMLElement} */ (document.getElementById('error'));
/** @type {any} */
const host = /** @type {any} */ (window).echanHost;

async function load() {
  const config = await host.config();
  if (!config?.motions) throw new Error('no motions.json');
  // The model sits next to the renderer in both hosts: echan://app/model in the app, and
  // /echan/app/model under the DSH web plugin. Resolving from this module's URL keeps both working.
  const model = new URL('../model/', import.meta.url);
  const { P2LPlayer } = await import(new URL('p2l.js', model).href);
  const rig = await (await fetch(new URL('rig.json', model))).json();
  const player = await P2LPlayer.create(
    canvas,
    new URL('p2l_runtime.wasm', model),
    new URL('rig.p2lrt', model)
  );
  // A host may render her in a smaller box than the window (the DSH web overlay does).
  const viewport = () =>
    host.bubbleViewport?.() ?? { width: window.innerWidth, height: window.innerHeight };
  const bubble = createBubble(
    /** @type {HTMLElement} */ (document.getElementById('bubble')),
    viewport
  );
  host.onBubbleArea((/** @type {{ x: number, y: number, width: number, height: number }} */ area) =>
    bubble.setArea(area)
  );
  /** @type {ReturnType<typeof createAvatar> | null} */
  let ref = null;
  const audio = createAudio({
    muted: () => ref?.mixer.ui.mute === true,
    // A sentence is heard now: its line goes in the bubble and its tag's cue plays.
    onChunk: (chunk) => {
      if (chunk.cue) ref?.run({ cue: chunk.cue });
      if (chunk.text) bubble.say(chunk.text, 600, true);
    },
    onEnd: bubble.endSpeech,
  });
  host.onAudio((/** @type {any} */ msg) => {
    if (msg.type === 'start') audio.start(msg.id, msg.rate, msg.generation ?? null);
    else if (msg.type === 'data') audio.data(msg.id, msg.bytes);
    else if (msg.type === 'abort') audio.abort(msg.id);
  });
  const avatar = createAvatar({ player, rig, config, host, bubble, audio });
  ref = avatar;
  attachPointer({
    player,
    host,
    run: avatar.run,
    hasCue: (name) => Object.hasOwn(avatar.mixer.set.cues, name),
  });
  return { player, rig, bubble, audio, ...avatar };
}

try {
  const avatar = await load();
  // Hosts drive her through this handle: the e2e tests, and the DSH web overlay's host shim.
  /** @type {any} */ (window).__echan = avatar;
  host.ready({ ok: true });
} catch (error) {
  const message = /** @type {Error} */ (error).message;
  errorEl.textContent = `E-chan could not load: ${message}. Fix: echan import <Echan.html>`;
  errorEl.hidden = false;
  if (E2E) /** @type {any} */ (window).__echanError = message;
  host?.ready({ ok: false, error: message });
}
