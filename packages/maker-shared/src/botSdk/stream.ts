import { isRecord, readBotMessage, readSequence } from './protocol.js';
import type { CindyBotClientOptions, CindyBotListener, CindyBotSocket } from './types.js';

export class BotEventStream {
  private readonly listeners = new Set<CindyBotListener>();
  private readonly scope: string;
  private readonly key: string;
  private retryMs = 500;
  private reconnect?: ReturnType<typeof setTimeout>;
  private active?: AbortController;
  private cursor?: string;
  private pending = Promise.resolve();
  private readonly stop = () => this.close();

  constructor(private readonly options: CindyBotClientOptions, private readonly url: string) {
    this.scope = 'bot:' + options.botId;
    this.key = url + '/' + this.scope;
  }

  onEvent(listener: CindyBotListener) {
    this.listeners.add(listener);
    return () => { this.listeners.delete(listener); };
  }

  connect() {
    if (this.active || this.reconnect || this.options.signal?.aborted) return;
    const controller = new AbortController();
    this.active = controller;
    const { signal } = controller;
    this.options.signal?.addEventListener('abort', this.stop, { once: true });
    let socket: CindyBotSocket;
    let heartbeat: ReturnType<typeof setInterval>;
    const timeout = setTimeout(() => retry('BOT_READY_TIMEOUT'), 15_000);
    signal.addEventListener('abort', () => {
      clearTimeout(timeout);
      clearInterval(heartbeat);
      try { socket?.close(); } catch { return; }
    }, { once: true });
    const retry = (code: string) => {
      if (signal.aborted) return;
      controller.abort();
      this.active = undefined;
      const delay = Math.round(this.retryMs * (0.5 + Math.random() / 2));
      this.retryMs = Math.min(this.retryMs * 2, 30_000);
      this.reconnect = setTimeout(() => {
        this.reconnect = undefined;
        this.connect();
      }, delay);
      this.options.onError?.(new Error(code));
    };
    const send = (frame: object) => {
      if (signal.aborted) return;
      try { socket.send(JSON.stringify(frame)); }
      catch { retry('BOT_SOCKET_SEND_FAILED'); }
    };
    try {
      socket = this.options.webSocketFactory?.(this.url) ?? new WebSocket(this.url);
    } catch {
      retry('BOT_SOCKET_OPEN_FAILED');
      return;
    }
    socket.onopen = () => {
      const { botToken, legacyActor, botId } = this.options;
      send({ type: 'auth', protocol: 'cindy-group-bot-v1', token: legacyActor?.accessToken ?? botToken,
        ...(legacyActor ? { actorId: botId } : {}) });
    };
    socket.onclose = () => retry('BOT_SOCKET_CLOSED');
    socket.onerror = () => retry('BOT_SOCKET_ERROR');
    let ready = false;
    let waitingForPong = false;
    socket.onmessage = event => {
      if (signal.aborted) return;
      let frame: unknown;
      try { frame = JSON.parse(String(event.data)); }
      catch { return retry('INVALID_BOT_FRAME'); }
      if (!isRecord(frame)) return retry('INVALID_BOT_FRAME');
      if (frame.type === 'ping') return send({ type: 'pong' });
      if (frame.type === 'pong') { waitingForPong = false; return; }
      if (frame.type === 'error') {
        this.close();
        this.options.onError?.(new Error('BOT_STREAM_REFUSED'));
        return;
      }
      if (frame.type === 'ready') {
        if (ready) return retry('INVALID_BOT_FRAME');
        ready = true;
        clearTimeout(timeout);
        this.retryMs = 500;
        const seconds = frame.heartbeatSeconds;
        heartbeat = setInterval(() => {
          if (waitingForPong) return retry('BOT_HEARTBEAT_TIMEOUT');
          waitingForPong = true;
          send({ type: 'ping' });
        }, typeof seconds === 'number' && seconds >= 1 && seconds <= 300 ? seconds * 1000 : 20_000);
      } else if (!ready || frame.scope !== this.scope) return;
      this.pending = this.pending.then(() => this.receive(frame, send, signal))
        .catch(() => retry('BOT_EVENT_FAILED'));
    };
  }

  close() {
    this.options.signal?.removeEventListener('abort', this.stop);
    clearTimeout(this.reconnect);
    this.reconnect = undefined;
    this.active?.abort();
    this.active = undefined;
  }

  private async save(cursor: string, signal: AbortSignal) {
    signal.throwIfAborted();
    await this.options.cursorStore?.save(this.key, cursor);
    this.cursor = cursor;
  }

  private async receive(frame: Record<string, unknown>, send: (frame: object) => void, signal: AbortSignal) {
    if (signal.aborted) return;
    const scope = this.scope;
    if (frame.type === 'ready') {
      this.cursor ??= readSequence(await this.options.cursorStore?.load(this.key) ?? '0');
      send({ type: 'subscribe', scope, after: this.cursor });
      return;
    }
    if (frame.type === 'scope_error') {
      const error = frame.error;
      if (!isRecord(error) || error.code !== 'RESET_REQUIRED' || !isRecord(error.details)
        || !this.options.onResetRequired) {
        this.close();
        this.options.onError?.(new Error('BOT_RESYNC_REQUIRED'));
        return;
      }
      const head = readSequence(error.details.head);
      await this.options.onResetRequired(head, signal);
      await this.save(head, signal);
      send({ type: 'subscribe', scope, after: head });
      return;
    }
    if (frame.type !== 'changes') return;
    const cursor = readSequence(frame.cursor);
    if (!Array.isArray(frame.changes)) throw new Error('INVALID_BOT_FRAME');
    let previous = 0n;
    for (const change of frame.changes) {
      if (!isRecord(change) || typeof change.type !== 'string') throw new Error('INVALID_BOT_CHANGE');
      const seq = readSequence(change.seq);
      if (BigInt(seq) <= previous || BigInt(seq) > BigInt(cursor)) throw new Error('INVALID_BOT_SEQUENCE');
      previous = BigInt(seq);
      if (previous <= BigInt(this.cursor!) || change.type !== 'message.created') continue;
      if (!isRecord(change.data)) throw new Error('INVALID_BOT_CHANGE');
      const message = readBotMessage(change.data.message);
      for (const listener of this.listeners) {
        signal.throwIfAborted();
        await listener({ type: 'message.created', seq, message }, signal);
      }
    }
    if (BigInt(cursor) > BigInt(this.cursor!)) await this.save(cursor, signal);
    send({ type: 'ack', scope, cursor: this.cursor });
  }
}
