// The reaction state the browser polls: a small append-only event log with a monotonic `seq`,
// plus the persisted UI switches. Session events push into it; the client asks for what is new.

const MAX_EVENTS = 64;
const MAX_TEXT = 400;

/** @typedef {{ seq: number, type: string } & Record<string, any>} Entry */

export function createState() {
  let seq = 0;
  /** @type {Entry[]} */
  let events = [];
  /** @type {{ bubble: boolean, mute: boolean, muteAlerts: boolean, hidden: boolean }} */
  const ui = { bubble: true, mute: false, muteAlerts: false, hidden: false };
  /** @type {{ ready: boolean, error: string | null, model: string | null }} */
  const meta = { ready: false, error: null, model: null };

  /** @param {Record<string, any>} event */
  function push(event) {
    seq += 1;
    events.push({ seq, ...event });
    if (events.length > MAX_EVENTS) events = events.slice(-MAX_EVENTS);
    return seq;
  }

  return {
    /** A hook event mapped by the client through motions.json's `hooks`. @param {string} hook */
    hook(hook) {
      if (typeof hook === 'string' && hook) push({ type: 'hook', hook });
    },
    /** One line in her dialogue box. @param {string} text @param {number} [seconds] */
    bubble(text, seconds) {
      const trimmed = String(text ?? '')
        .trim()
        .slice(0, MAX_TEXT);
      if (!trimmed) return;
      const length = Math.max(6, Math.min(16, 4 + trimmed.length * 0.07));
      push({ type: 'bubble', text: trimmed, seconds: Number(seconds) || length });
    },
    /**
     * A raw control command (cue, state, params, expression...).
     * @param {unknown} command
     */
    command(command) {
      if (command === undefined || command === null) return;
      push({ type: 'command', command });
    },
    /** @param {string} kind */
    alert(kind) {
      if (kind === 'ask' || kind === 'done') push({ type: 'alert', alert: kind });
    },
    /** @param {Record<string, unknown>} patch */
    setUi(patch) {
      let changed = false;
      for (const key of /** @type {const} */ (['bubble', 'mute', 'muteAlerts', 'hidden'])) {
        const value = patch?.[key];
        if (typeof value === 'boolean' && ui[key] !== value) {
          ui[key] = value;
          changed = true;
        }
      }
      if (changed) push({ type: 'ui', ui: { ...ui } });
      return { ...ui };
    },
    /** @param {{ ok?: boolean, error?: string | null, model?: string | null }} info */
    setReady(info) {
      meta.ready = info?.ok === true;
      meta.error = typeof info?.error === 'string' ? info.error : null;
      if (typeof info?.model === 'string') meta.model = info.model;
    },
    /** Everything the client needs after [since]. @param {number} since */
    snapshot(since) {
      const from = Number.isFinite(since) ? since : 0;
      return {
        seq,
        ui: { ...ui },
        ready: meta.ready,
        error: meta.error,
        model: meta.model,
        events: from >= seq ? [] : events.filter((event) => event.seq > from),
      };
    },
    get ui() {
      return ui;
    },
    get seq() {
      return seq;
    },
  };
}

/** @typedef {ReturnType<typeof createState>} State */
