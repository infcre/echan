// Turns DeepSeek Harness session events into the hook events the overlay reacts to. This mirrors
// the observation hooks/echan/dsh.js does for the Electron app, kept inside the plugin so the
// package has no dependency on an echan checkout.

/**
 * @typedef {{header:{id:string,origin?:string}}} Session
 * @typedef {{toolName?:unknown, agent?:{session?:{id?:unknown}}}} ApprovalRequest
 * @typedef {{questions?:unknown[], agent?:{session?:{id?:unknown}}}} QuestionRequest
 * @typedef {{
 *   (name:'session/event', fn:(session:Session, event:{type:string,data:Record<string,any>})=>void): void,
 *   (name:'approval/request', fn:(request:ApprovalRequest, next:()=>Promise<unknown>)=>unknown, options?:{prepend?:boolean}): void,
 *   (name:'user-questions/request', fn:(request:QuestionRequest, next:()=>Promise<unknown>)=>unknown, options?:{prepend?:boolean}): void,
 * }} ContextOn
 * @typedef {{get:(key:'profileContext')=>{name:string}|undefined, on: ContextOn}} Context
 * @typedef {{harness:'dsh', event:'stop'|'post_tool'|'pre_tool'|'approval'|'question', payload:Record<string,unknown>}} Body
 */

/** @param {Context} ctx @param {(body:Body)=>void} send */
export function observe(ctx, send) {
  const profile = ctx.get('profileContext')?.name;
  /** @type {WeakMap<Session,{turn:number,step:number,text:string,calls:string[],provider:string,model:string}>} */
  const replies = new WeakMap();

  ctx.on('session/event', (session, { type, data }) => {
    const { id, origin } = session.header;
    if (origin === 'subagent' || origin === 'side') return;
    if (type === 'assistant/message') {
      const { content, source } = data.message;
      /** @type {{type:string,text?:string,id?:string}[]} */
      const blocks = content;
      replies.set(session, {
        turn: data.turn,
        step: data.step,
        text: data.interrupted
          ? ''
          : blocks
              .filter((b) => b.type === 'text')
              .map((b) => b.text)
              .join(''),
        calls: blocks.flatMap((b) => (b.type === 'tool-call' && b.id ? [b.id] : [])),
        provider: source.provider,
        model: source.model,
      });
      return;
    }
    if (type !== 'turn/end' && type !== 'tool/result' && type !== 'tool/call') return;
    const reply = replies.get(session);
    const payload = { session_id: id, dsh_native: true };
    if (type === 'tool/call') {
      send({ harness: 'dsh', event: 'pre_tool', payload });
      return;
    }
    const current = reply !== undefined && reply.turn === data.turn && !!reply.text.trim();
    const stop = type === 'turn/end';
    if (stop) {
      replies.delete(session);
      if (!current || reply.calls.length || data.reason.kind !== 'completed') return;
    } else {
      Object.assign(payload, { tool_response: { is_error: data.message.isError === true } });
    }
    if (
      current &&
      (stop || (reply.step === data.step && reply.calls.includes(data.message.toolCallId)))
    ) {
      Object.assign(payload, {
        last_assistant_message: reply.text,
        dsh_model: { profile, provider: reply.provider, model: reply.model },
      });
    }
    send({ harness: 'dsh', event: stop ? 'stop' : 'post_tool', payload });
  });

  // DSH asks its answerers to allow a tool call through this waterfall event. Announce it and
  // always delegate, so the normal approval prompt stays.
  ctx.on(
    'approval/request',
    (request, next) => {
      const sessionId = request?.agent?.session?.id;
      const toolName = request?.toolName;
      try {
        send({
          harness: 'dsh',
          event: 'approval',
          payload: {
            ...(typeof sessionId === 'string' && { session_id: sessionId }),
            ...(typeof toolName === 'string' && toolName && { tool_name: toolName }),
          },
        });
      } catch {
        // fail open, like the CLI hook
      }
      return next();
    },
    { prepend: true }
  );

  // AskUserQuestion-style prompts use the user-questions waterfall. Announce them too, then let
  // the normal question UI answer.
  ctx.on(
    'user-questions/request',
    (request, next) => {
      const sessionId = request?.agent?.session?.id;
      try {
        send({
          harness: 'dsh',
          event: 'question',
          payload: {
            ...(typeof sessionId === 'string' && { session_id: sessionId }),
            ...(Array.isArray(request?.questions) && { question_count: request.questions.length }),
          },
        });
      } catch {
        // fail open
      }
      return next();
    },
    { prepend: true }
  );
}
