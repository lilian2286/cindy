import { ExecutionLeaseHelper } from './lease.js';
import { botIdPart, botMessageSummary, isRecord, readBotMessage, secureUrl } from './protocol.js';
import { BotEventStream } from './stream.js';
import type {
  CindyBotClientOptions, CindyBotFile, CindyBotListener, CindyBotMediaPresign, CindyBotMessage,
  CindyBotSendMessageInput, CindyBotUploadInput,
} from './types.js';

function mediaMetadata(file: CindyBotFile) {
  const size = file.bytes.byteLength;
  if (!size || size > 100 * 1024 * 1024 || !file.filename.trim()
    || !/^[\w.+-]+\/[\w.+-]+$/.test(file.contentType)) throw new Error('INVALID_BOT_MEDIA');
  return { name: file.filename, type: file.contentType, size };
}

export class CindyBotClient {
  readonly botId: string;
  readonly lease: ExecutionLeaseHelper;
  readonly #base: string;
  readonly #options: CindyBotClientOptions;
  readonly #stream: BotEventStream;

  constructor(options: CindyBotClientOptions) {
    const url = secureUrl(options.baseUrl);
    if (url.search) throw new Error('INVALID_BOT_URL');
    const { botToken, legacyActor } = options;
    const valid = legacyActor
      ? botToken === undefined && typeof legacyActor.accessToken === 'string' && /^(?!cbt_)\S+$/.test(legacyActor.accessToken)
      : typeof botToken === 'string' && /^cbt_[A-Za-z0-9._~-]+$/.test(botToken);
    if (!valid) throw new Error('INVALID_BOT_AUTH');
    this.botId = botIdPart(options.botId);
    this.#base = url.href.replace(/\/$/, '');
    this.#options = legacyActor ? { ...options, botToken: undefined, legacyActor: { ...legacyActor } } : { ...options };
    this.#stream = new BotEventStream(this.#options, this.#base.replace(/^https:/, 'wss:') + '/v1/ws');
    this.lease = new ExecutionLeaseHelper(options.lease ?? { mode: 'implicit' },
      (path, body, signal) => this.request(path, body, signal));
  }

  onEvent(listener: CindyBotListener) { return this.#stream.onEvent(listener); }
  connect() { this.#stream.connect(); }
  close() { this.#stream.close(); }

  private async fetchResponse(url: string, init: RequestInit, signal?: AbortSignal): Promise<Response> {
    const signals = [AbortSignal.timeout(init.method === 'PUT' ? 60_000 : 15_000)];
    if (signal) signals.push(signal);
    if (this.#options.signal) signals.push(this.#options.signal);
    let response: Response;
    try {
      const fetchImpl = this.#options.fetch ?? globalThis.fetch;
      response = await fetchImpl(url, {
        ...init, credentials: 'omit', redirect: 'error', referrerPolicy: 'no-referrer', signal: AbortSignal.any(signals),
      });
    } catch {
      throw new Error('BOT_NETWORK_ERROR');
    }
    if (!response.ok) {
      void response.body?.cancel().catch(() => undefined);
      throw new Error('BOT_HTTP_' + response.status);
    }
    return response;
  }

  private async request(path: string, body?: object, signal?: AbortSignal): Promise<unknown> {
    const { botToken, legacyActor } = this.#options;
    const response = await this.fetchResponse(this.#base + '/bot/v1' + path, {
      method: body ? 'POST' : 'GET',
      headers: {
        Authorization: 'Bearer ' + (legacyActor?.accessToken ?? botToken),
        ...(legacyActor ? { 'X-Chat-Actor': this.botId } : {}),
        ...(body ? { 'Content-Type': 'application/json' } : {}),
      },
      ...(body ? { body: JSON.stringify(body) } : {}),
    }, signal);
    if (response.status === 204) return;
    try { return await response.json(); }
    catch { throw new Error('INVALID_BOT_RESPONSE'); }
  }

  async sendMessage(input: CindyBotSendMessageInput, signal?: AbortSignal): Promise<CindyBotMessage> {
    const { roomId, text, replyToMessageId, mediaIds, operationId = crypto.randomUUID(), lease } = input;
    if (!text.trim() && !mediaIds?.length) throw new Error('EMPTY_BOT_MESSAGE');
    const result = await this.request('/rooms/' + botIdPart(roomId) + '/messages', {
      operationId, text, summary: botMessageSummary(input.summary),
      replyToMessageId: replyToMessageId === undefined ? undefined : botIdPart(replyToMessageId),
      mediaIds: mediaIds?.map(botIdPart), lease,
    }, signal);
    const message = readBotMessage(result);
    if (message.roomId !== roomId) throw new Error('INVALID_BOT_ROOM');
    return message;
  }

  async sendTyping(roomId: string, signal?: AbortSignal): Promise<void> {
    await this.request('/rooms/' + botIdPart(roomId) + '/typing', {}, signal);
  }

  async withTyping<T>(roomId: string, task: () => Promise<T>, intervalMs = 4_000, signal?: AbortSignal): Promise<T> {
    if (!Number.isSafeInteger(intervalMs) || intervalMs <= 0) throw new Error('INVALID_TYPING_INTERVAL');
    botIdPart(roomId);
    const controller = new AbortController();
    const active = AbortSignal.any([controller.signal, signal, this.#options.signal].filter((s): s is AbortSignal => !!s));
    active.throwIfAborted();
    let sending = false;
    const refresh = async () => {
      if (sending || active.aborted) return;
      sending = true;
      try { await this.sendTyping(roomId, active); }
      catch { if (!active.aborted) this.#options.onError?.(new Error('BOT_TYPING_FAILED')); }
      finally { sending = false; }
    };
    void refresh();
    const timer = setInterval(refresh, intervalMs);
    active.addEventListener('abort', () => clearInterval(timer), { once: true });
    try { return await task(); }
    finally { controller.abort(); }
  }

  async getRecentContext(roomId: string, limit = 20, signal?: AbortSignal): Promise<CindyBotMessage[]> {
    if (!Number.isInteger(limit) || limit < 1 || limit > 100) throw new Error('INVALID_BOT_LIMIT');
    const result = await this.request('/rooms/' + botIdPart(roomId) + '/context?limit=' + limit, undefined, signal);
    if (!isRecord(result) || !Array.isArray(result.messages)) throw new Error('INVALID_BOT_CONTEXT');
    const messages = result.messages.map(readBotMessage);
    if (messages.some(message => message.roomId !== roomId)) throw new Error('INVALID_BOT_ROOM');
    return messages;
  }

  async uploadMedia(input: CindyBotUploadInput, signal?: AbortSignal): Promise<string> {
    const { thumbnail, kind } = input;
    if (thumbnail && (kind !== 'video' || !thumbnail.contentType.startsWith('image/'))) throw new Error('INVALID_BOT_THUMBNAIL');
    const result = await this.request('/media', {
      ...mediaMetadata(input), kind, operationId: crypto.randomUUID(),
      ...(thumbnail ? { thumbnail: mediaMetadata(thumbnail) } : {}),
    }, signal);
    if (!isRecord(result) || typeof result.uploadUrl !== 'string'
      || (thumbnail && typeof result.thumbnailUploadUrl !== 'string')) throw new Error('INVALID_BOT_PRESIGN');
    const presign: CindyBotMediaPresign = {
      id: botIdPart(result.id), uploadUrl: secureUrl(result.uploadUrl).href,
      ...(typeof result.thumbnailUploadUrl === 'string' ? { thumbnailUploadUrl: secureUrl(result.thumbnailUploadUrl).href } : {}),
    };
    const put = async (url: string, file: CindyBotFile) => {
      const response = await this.fetchResponse(url, {
        method: 'PUT', headers: { 'Content-Type': file.contentType }, body: new Uint8Array(file.bytes),
      }, signal);
      void response.body?.cancel().catch(() => undefined);
    };
    await put(presign.uploadUrl, input);
    if (thumbnail && presign.thumbnailUploadUrl) await put(presign.thumbnailUploadUrl, thumbnail);
    await this.request('/media/' + presign.id + '/complete', { operationId: 'seal:' + presign.id }, signal);
    return presign.id;
  }
}
