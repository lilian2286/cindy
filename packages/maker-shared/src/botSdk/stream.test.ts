import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { CindyBotClient, createAgentBridge, type CindyBotClientOptions, type CindyBotSocket } from './index.js';

const scope = 'bot:alice';
const message = { roomId: 'room', id: 'source', seq: '27', authorId: 'bob', text: 'Hello', mentions: ['alice'] };
const changes = (seq: string, source = message) => ({
  type: 'changes', cursor: seq, scope,
  changes: [{ type: 'message.created', seq, data: { message: source } }],
});
const tick = () => vi.advanceTimersByTimeAsync(0);
function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>(done => { resolve = done; });
  return { promise, resolve };
}
const reset = { type: 'scope_error', scope, error: { code: 'RESET_REQUIRED', details: { head: '90' } } };

function setup(options: Partial<CindyBotClientOptions> = {}) {
  const sockets: ReturnType<typeof openSocket>[] = [];
  function openSocket() {
    const socket: CindyBotSocket = { onopen: null, onmessage: null, onclose: null, onerror: null, close: vi.fn(),
      send: data => { frames.push(JSON.parse(String(data))); } };
    const frames: unknown[] = [];
    const emit = (value: unknown) => socket.onmessage?.call(socket as WebSocket, { data: JSON.stringify(value) } as MessageEvent);
    const ready = () => {
      socket.onopen?.call(socket as WebSocket, {} as Event);
      emit({ type: 'ready', heartbeatSeconds: 1 });
    };
    return { socket, frames, ready, emit };
  }
  const webSocketFactory = vi.fn(() => {
    const ws = openSocket();
    sockets.push(ws);
    return ws.socket;
  });
  const onError = vi.fn();
  const client = new CindyBotClient({
    baseUrl: 'https://chat.example', botId: 'alice', botToken: 'cbt_test', webSocketFactory, onError, ...options,
  } as CindyBotClientOptions);
  client.connect();
  const ws = sockets[0]!;
  ws.ready();
  return { client, ws, sockets, onError, webSocketFactory };
}

beforeEach(() => { vi.useFakeTimers(); });
afterEach(() => { vi.useRealTimers(); });

describe('Bot WebSocket', () => {
  it('authenticates in a frame and waits for ordered work and durable cursor save before ack', async () => {
    const work = deferred<void>();
    const durable = deferred<void>();
    const save = vi.fn(() => durable.promise);
    const { client, ws, webSocketFactory } = setup({ cursorStore: { load: () => '9007199254740992', save } });
    const listener = vi.fn(() => work.promise);
    client.onEvent(listener);
    const cursor = '9007199254740993';
    ws.emit(changes(cursor));
    ws.emit(changes(cursor));
    await tick();
    expect(webSocketFactory).toHaveBeenCalledWith('wss://chat.example/v1/ws');
    expect(ws.frames).toEqual([
      { type: 'auth', token: 'cbt_test', protocol: 'cindy-group-bot-v1' },
      { type: 'subscribe', scope, after: '9007199254740992' },
    ]);
    expect(listener).toHaveBeenCalledWith({ seq: cursor, type: 'message.created', message }, expect.anything());
    expect(save).not.toHaveBeenCalled();
    work.resolve();
    await tick();
    expect(save).toHaveBeenCalledWith('wss://chat.example/v1/ws/bot:alice', cursor);
    expect(ws.frames).toHaveLength(2);
    durable.resolve();
    await tick();
    expect(listener).toHaveBeenCalledOnce();
    expect(save).toHaveBeenCalledOnce();
    expect(ws.frames.slice(2)).toEqual(Array(2).fill({ type: 'ack', scope, cursor }));
    client.close();
    expect(vi.getTimerCount()).toBe(0);
  });

  it('services heartbeat during slow work, reconnects after a missed pong and resumes only committed work', async () => {
    const { client, ws, sockets, onError } = setup();
    ws.emit(changes('5'));
    await tick();
    const slow = deferred<void>();
    client.onEvent(() => slow.promise);
    ws.emit(changes('6'));
    await vi.advanceTimersByTimeAsync(1000);
    expect(ws.frames.at(-1)).toEqual({ type: 'ping' });
    ws.emit({ type: 'pong' });
    ws.emit({ type: 'ping' });
    expect(ws.frames.at(-1)).toEqual({ type: 'pong' });
    await vi.advanceTimersByTimeAsync(2000);
    expect(ws.socket.close).toHaveBeenCalledOnce();
    expect(onError.mock.calls[0]![0].message).toBe('BOT_HEARTBEAT_TIMEOUT');
    slow.resolve();
    await vi.advanceTimersByTimeAsync(500);
    expect(sockets).toHaveLength(2);
    sockets[1]!.ready();
    await tick();
    expect(sockets[1]!.frames.at(-1)).toEqual({ type: 'subscribe', scope, after: '5' });
    expect(ws.frames).not.toContainEqual({ type: 'ack', scope, cursor: '6' });
    client.close();
  });

  it('resyncs before committing the new head, then acknowledges unknown additive changes', async () => {
    const resync = deferred<void>();
    const onResetRequired = vi.fn(() => resync.promise);
    const save = vi.fn();
    const { client, ws } = setup({ onResetRequired, cursorStore: { load: () => '7', save } });
    ws.emit(reset);
    await tick();
    expect(onResetRequired).toHaveBeenCalledWith('90', expect.anything());
    expect(save).not.toHaveBeenCalled();
    expect(ws.frames.at(-1)).toMatchObject({ after: '7' });
    resync.resolve();
    await tick();
    expect(save).toHaveBeenCalledWith(expect.any(String), '90');
    expect(ws.frames.at(-1)).toEqual({ type: 'subscribe', scope, after: '90' });
    ws.emit({ type: 'changes', scope, cursor: '91', changes: [{ type: 'future', seq: '91' }] });
    await tick();
    expect(ws.frames.at(-1)).toEqual({ type: 'ack', scope, cursor: '91' });
    client.close();
  });

  it('fails closed without a reset handler and hides thrown secrets on a failed save', async () => {
    const { client, ws, sockets, onError } = setup({ cursorStore: {
      load: () => '0', save: () => { throw new Error('cbt_test'); },
    } });
    ws.emit(changes('8'));
    await vi.advanceTimersByTimeAsync(500);
    expect(onError.mock.calls[0]![0].message).toBe('BOT_EVENT_FAILED');
    expect(ws.frames).toHaveLength(2);
    sockets[1]!.ready();
    sockets[1]!.emit(reset);
    await tick();
    expect(sockets[1]!.frames.at(-1)).toMatchObject({ after: '0' });
    expect(onError.mock.calls[1]![0].message).toBe('BOT_RESYNC_REQUIRED');
    expect(vi.getTimerCount()).toBe(0);
    client.close();
  });

  it('cancels reconnect on abort and isolates legacy actor authentication', async () => {
    const controller = new AbortController();
    const { ws, sockets } = setup({ signal: controller.signal, botToken: undefined, legacyActor: { accessToken: 'human' } });
    expect(ws.frames[0]).toEqual({ type: 'auth', token: 'human', actorId: 'alice', protocol: 'cindy-group-bot-v1' });
    ws.socket.onclose?.call(ws.socket as WebSocket, {} as CloseEvent);
    controller.abort();
    expect(vi.getTimerCount()).toBe(0);
    await vi.advanceTimersByTimeAsync(1000);
    expect(sockets).toHaveLength(1);
  });
});

describe('external agent bridge', () => {
  function mockApi(heartbeatStatus = 204) {
    return vi.fn<typeof globalThis.fetch>(async url => {
      const path = new URL(String(url)).pathname;
      if (path.endsWith('/context')) return Response.json({ messages: [message] });
      if (path.endsWith('/messages')) return Response.json({ ...message, authorId: 'alice', id: 'reply' });
      if (path.endsWith('/claim')) return Response.json({ execution: { id: 'job', epoch: 3 } });
      return new Response(null, { status: path.endsWith('/job') ? heartbeatStatus : 204 });
    });
  }

  it('filters self and unmentioned messages, refreshes typing, quotes the trigger and respects explicit DM summaries', async () => {
    const fetch = mockApi();
    const { client, ws } = setup({ fetch });
    const answer = deferred<string>();
    const run = vi.fn().mockReturnValueOnce(answer.promise).mockResolvedValueOnce({ text: 'DM answer', summary: 'Explicit' });
    const remove = createAgentBridge({ client, run, contextLimit: 8 });
    ws.emit(changes('1', { ...message, authorId: 'alice' }));
    ws.emit(changes('2', { ...message, mentions: [] }));
    ws.emit(changes('3'));
    await tick();
    expect(run).toHaveBeenCalledExactlyOnceWith({ message, context: [message], signal: expect.anything() });
    expect(fetch.mock.calls.map(([url]) => String(url).split('/room/')[1])).toEqual(['context?limit=8', 'typing']);
    for (let i = 0; i < 4; i++) {
      await vi.advanceTimersByTimeAsync(1000);
      ws.emit({ type: 'pong' });
    }
    expect(fetch.mock.calls[2]![0]).toMatch(/\/typing$/);
    answer.resolve('a'.repeat(200));
    await tick();
    expect(JSON.parse(String(fetch.mock.calls[3]![1]?.body))).toEqual({
      text: 'a'.repeat(200), summary: 'a'.repeat(159) + '…', replyToMessageId: 'source', operationId: 'reply:source',
    });
    expect(ws.frames.at(-1)).toMatchObject({ type: 'ack', cursor: '3' });
    const dm = { ...message, id: 'direct', mentions: [], direct: true };
    ws.emit(changes('4', dm));
    await tick();
    expect(JSON.parse(String(fetch.mock.calls.at(-1)![1]?.body))).toMatchObject({ replyToMessageId: 'direct', summary: 'Explicit' });
    remove();
    ws.emit(changes('5'));
    await tick();
    expect(run).toHaveBeenCalledTimes(2);
    client.close();
  });

  it.each([204, 409])('claims once and fences the reply after a heartbeat with status %i', async status => {
    const fetch = mockApi(status);
    const { client, ws } = setup({ fetch, lease: { mode: 'explicit', executorId: 'runner', heartbeatMs: 200 } });
    const answer = deferred<string>();
    const run = vi.fn(() => answer.promise);
    createAgentBridge({ client, run });
    const trigger = { ...message, executionId: 'job' };
    ws.emit(changes('1', trigger));
    await vi.advanceTimersByTimeAsync(250);
    const bodies = () => fetch.mock.calls.map(([, init]) => JSON.parse(String(init?.body ?? '{}')));
    expect(bodies()[0]).toMatchObject({ executorId: 'runner', executionId: 'job', roomId: 'room' });
    expect(bodies()[3]).toMatchObject({ executorId: 'runner', action: 'heartbeat', epoch: 3 });
    answer.resolve('done');
    await tick();
    if (status === 204) {
      expect(bodies()[4]).toMatchObject({ lease: { executorId: 'runner', executionId: 'job', epoch: 3 } });
      expect(ws.frames.at(-1)).toMatchObject({ type: 'ack', cursor: '1' });
    } else {
      expect(fetch).toHaveBeenCalledTimes(4);
      expect(ws.frames).toHaveLength(2);
    }
    client.close();
    expect(vi.getTimerCount()).toBe(0);
  });
});
