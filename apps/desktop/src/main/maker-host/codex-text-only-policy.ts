import { Transform } from 'node:stream';
import { StringDecoder } from 'node:string_decoder';
import { createWebSocketMessageTransform, type ProxyOptions } from '@cindy/anthropic-compat-proxy';

import { FEISHU_GUEST_READ_TOOL } from '@cindy/maker-shared/execution-policy';

type Restriction = boolean | 'guest-read';
const policies = new Map<string, () => Restriction>();
export function registerCodexTextOnlyPolicy(threadId: string, disabled: () => boolean, guestRead?: () => boolean): () => void {
  const current = () => disabled() && (guestRead?.() ? 'guest-read' : true);
  policies.set(threadId, current);
  return () => {
    if (policies.get(threadId) !== current) return;
    if (disabled()) policies.set(threadId, () => true);
    else policies.delete(threadId);
  };
}
export function clearCodexTextOnlyPolicies(): void { policies.clear(); }
export function codexToolRestriction(threadId: string): Restriction { return policies.get(threadId)?.() ?? false; }
export function isCodexTextOnly(threadId: string): boolean { return codexToolRestriction(threadId) === true; }

function object(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}
function reject(reason = 'invalid payload', type?: unknown): never {
  const identifier = typeof type === 'string' && /^[a-zA-Z0-9_.-]{1,96}$/.test(type) ? type : 'unknown';
  throw new Error(`Codex text-only turn rejected ${reason} (type=${identifier})`);
}

export function restrictCodexRequest(bytes: Buffer, options: { serial?: boolean; afterProvider?: boolean; guestRead?: boolean } = {}): Buffer {
  const body: unknown = JSON.parse(bytes.toString('utf8'));
  if (!object(body)) return reject();
  const tools = options.guestRead && Array.isArray(body.tools)
    ? body.tools.filter(tool => object(tool) && tool.type === 'function' && tool.name === FEISHU_GUEST_READ_TOOL
      && tool.namespace == null).slice(0, 1) : [];
  const next: Record<string, unknown> = { ...body, tools };
  if (tools.length) next.tool_choice = 'auto';
  else if (options.afterProvider && !options.serial) delete next.tool_choice;
  else next.tool_choice = 'none';
  delete next.parallel_tool_calls;
  if (options.serial || tools.length) next.parallel_tool_calls = false;
  return Buffer.from(JSON.stringify(next));
}

function validateItem(item: unknown, guestRead: boolean): void {
  if (guestRead && object(item) && item.type === 'function_call' && item.name === FEISHU_GUEST_READ_TOOL
    && item.namespace == null) return;
  if (!object(item) || !['message', 'reasoning'].includes(String(item.type))) {
    reject('output item', object(item) ? item.type : undefined);
  }
}
export function validateCodexTextOnlyResponse(value: unknown, guestRead = false): void {
  if (!object(value)) return reject();
  const validateOutput = (response: unknown) => {
    if (!object(response)) return reject();
    if (response.output !== undefined) {
      if (!Array.isArray(response.output)) return reject();
      response.output.forEach(item => validateItem(item, guestRead));
    }
  };
  if ('output' in value) validateOutput(value);
  if ('response' in value) validateOutput(value.response);
  if ('item' in value) validateItem(value.item, guestRead);
  if (value.object === 'response' || Array.isArray(value.output)) { validateOutput(value); return; }
  const type = String(value.type ?? '');
  if (type === 'error' || (value.error && !type)) return;
  if (['response.created', 'response.in_progress', 'response.completed', 'response.done',
    'response.incomplete', 'response.failed', 'response.queued'].includes(type)) {
    validateOutput(value.response); return;
  }
  if (type === 'response.output_item.added' || type === 'response.output_item.done') {
    validateItem(value.item, guestRead); return;
  }
  if (type === 'response.content_part.added' || type === 'response.content_part.done') {
    if (!object(value.part) || !['output_text', 'text', 'refusal', 'reasoning_text', 'summary_text'].includes(String(value.part.type))) {
      reject('content part', object(value.part) ? value.part.type : undefined);
    }
    return;
  }
  if (guestRead && (type === 'response.function_call_arguments.delta' || type === 'response.function_call_arguments.done')
    && (value.name === undefined || value.name === FEISHU_GUEST_READ_TOOL) && value.namespace == null) return;
  if (!type || /^response\.[^.]*_call(?:[._]|$)/.test(type)) {
    reject('tool event or missing event type', type);
  }
}

function parseResponse(bytes: string): unknown {
  try { return JSON.parse(bytes); }
  catch { return reject('invalid response JSON'); }
}

export function createCodexTextOnlyResponseGuard(contentType: string, encoding = '', guestRead = false): Transform {
  if (encoding && encoding !== 'identity') return reject();
  const sse = contentType.toLowerCase().includes('text/event-stream');
  if (!sse && !contentType.toLowerCase().includes('application/json')) return reject();
  const decoder = new StringDecoder('utf8');
  let pending = '';
  const validateFrame = (frame: string) => {
    const data = frame.split(/\r?\n/).filter(line => line.startsWith('data:'))
      .map(line => line.slice(5).trimStart()).join('\n');
    if (data && data !== '[DONE]') validateCodexTextOnlyResponse(parseResponse(data), guestRead);
  };
  return new Transform({
    transform(chunk: Buffer, _encoding, callback) {
      try {
        pending += decoder.write(chunk);
        if (pending.length > 16 * 1024 * 1024) reject();
        if (sse) {
          let boundary: RegExpExecArray | null;
          while ((boundary = /\r?\n\r?\n/.exec(pending))) {
            const end = boundary.index + boundary[0].length;
            const frame = pending.slice(0, end);
            validateFrame(frame); this.push(frame); pending = pending.slice(end);
          }
        }
        callback();
      } catch (error) { callback(error as Error); }
    },
    flush(callback) {
      try {
        pending += decoder.end();
        if (pending.trim()) {
          if (sse) validateFrame(pending);
          else validateCodexTextOnlyResponse(parseResponse(pending), guestRead);
          this.push(pending);
        }
        callback();
      } catch (error) { callback(error as Error); }
    },
  });
}

export function codexTextOnlyRequestGuard(
  disabled: Restriction,
  ctx: { method: string; url: string; headers: Readonly<Record<string, string>> },
  requiresSerial: (upstreamBase: string | undefined) => boolean = () => false,
): ReturnType<NonNullable<ProxyOptions['requestGuard']>> {
  if (!disabled || ctx.method === 'GET' || ctx.method === 'HEAD') return null;
  if (!/\/responses\/?(?:\?.*)?$/.test(ctx.url)
    || (ctx.headers['content-encoding'] && ctx.headers['content-encoding'] !== 'identity')) return reject();
  return {
    transformBody: (body, route) => restrictCodexRequest(body, {
      guestRead: disabled === 'guest-read',
      afterProvider: Boolean(route),
      serial: Boolean(route) && (requiresSerial(route?.upstreamBase)
        || ctx.headers['x-openai-internal-codex-responses-lite'] === 'true'),
    }),
    response: headers => createCodexTextOnlyResponseGuard(String(headers['content-type'] ?? ''), String(headers['content-encoding'] ?? ''), disabled === 'guest-read'),
  };
}

export function codexTextOnlyWebSocketTransforms(
  disabled: () => Restriction,
  requiresSerial = false,
  transformRequest: (message: Buffer, signal: AbortSignal) => Buffer | Promise<Buffer> = message => message,
  observeInbound?: (message: Buffer) => void,
) {
  let restricted: Restriction = false;
  let completed = true;
  return {
    outbound: createWebSocketMessageTransform(true, (message, signal) => {
      const next = disabled();
      if (restricted && !completed) reject();
      restricted = next;
      completed = false;
      return transformRequest(restricted ? restrictCodexRequest(message, { serial: requiresSerial, guestRead: restricted === 'guest-read' }) : message, signal);
    }),
    inbound: createWebSocketMessageTransform(false, message => {
      if (observeInbound) {
        try { observeInbound(message); } catch { }
      }
      if (restricted) {
        const event = parseResponse(message.toString('utf8'));
        validateCodexTextOnlyResponse(event, restricted === 'guest-read');
        if (object(event) && ['response.completed', 'response.done', 'response.failed', 'response.incomplete', 'error'].includes(String(event.type))) completed = true;
      }
      return message;
    }),
  };
}
