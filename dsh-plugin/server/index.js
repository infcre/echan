// echan-web: puts E-chan inside the DeepSeek Harness web frontend. The server half injects the
// overlay script, serves the renderer and the model, and turns dsh session events into reactions
// the browser polls for. The renderer itself is the same one the Electron app uses.
import { observe } from './observe.js';
import { registerRoutes } from './routes.js';
import { createState } from './state.js';

export const name = 'echan-web';

const INJECT =
  '(function(){try{if(window.__echanWeb)return;window.__echanWeb=true;var d=document.body||document.head' +
  '||document.documentElement;if(!d)return;var s=document.createElement("script");s.src="/echan/widget.js";' +
  's.defer=true;s.onerror=function(){};d.appendChild(s)}catch(e){}})()';

/**
 * @param {{
 *   on: (event: string, handler: (table: any[]) => void) => unknown,
 *   inject: (services: string[], cb: (ctx: any) => void) => unknown,
 * }} root
 */
export function apply(root) {
  const state = createState();

  // The dsh web frontend builds its page from this table; one row adds our overlay script.
  root.on('webserver/index-inject', (table) => {
    if (!Array.isArray(table)) return;
    for (const row of table) {
      if (!row) continue;
      if (row.kind === 'script-src' && row.src === '/echan/widget.js') return;
      if (
        row.kind === 'script' &&
        typeof row.text === 'string' &&
        row.text.includes('/echan/widget.js')
      )
        return;
    }
    table.push({ kind: 'script', placement: 'body', text: INJECT });
  });

  root.inject(['webServer'], (ctx) => {
    registerRoutes(ctx, state);
  });

  // Same events the hook plugin consumes; here they stay in-process.
  observe(root, (body) => {
    if (!body || body.harness !== 'dsh') return;
    const payload = body.payload ?? {};
    switch (body.event) {
      case 'pre_tool':
        state.hook('pre_tool');
        break;
      case 'post_tool':
        if (payload.tool_response?.is_error === true) state.hook('post_tool_error');
        break;
      case 'approval':
        state.hook('approval');
        state.alert('ask');
        break;
      case 'question':
        state.hook('question');
        state.alert('ask');
        break;
      case 'stop': {
        const text =
          typeof payload.last_assistant_message === 'string' ? payload.last_assistant_message : '';
        if (text.trim()) state.bubble(text);
        state.hook('stop');
        state.alert('done');
        break;
      }
      default:
        break;
    }
  });
}

export default { name, apply };
