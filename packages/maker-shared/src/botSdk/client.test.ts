import { afterEach, describe, expect, it, vi } from 'vitest';
import { CindyBotClient, botMessageSummary } from './index.js';

const baseUrl = 'https://chat.example';
const options = { baseUrl, botId: 'bot', botToken: 'cbt_unit-test' };
const message = { id: 'message', seq: '7', roomId: 'room', text: 'Hello', authorId: 'bot' };
const image = { filename: 'one.jpg', contentType: 'image/jpeg', bytes: new Uint8Array([1, 2, 3]) };
const uploadUrl = 'https://storage.example/object?signature=private';
const thumbnailUploadUrl = 'https://storage.example/cover?signature=private';

afterEach(() => { vi.useRealTimers(); });

describe('CindyBotClient REST', () => {
  it('sends a standalone credential, preserves reply metadata and only accepts context in this room', async () => {
    const fetch = vi.fn<typeof globalThis.fetch>()
      .mockResolvedValueOnce(Response.json({ ...message, summary: 'Short', replyToMessageId: 'source' }))
      .mockResolvedValueOnce(Response.json({ messages: [message] }))
      .mockResolvedValueOnce(Response.json({ messages: [{ ...message, roomId: 'other' }] }));
    const client = new CindyBotClient({ ...options, fetch });
    const input = { roomId: 'room', text: 'Hello', summary: 'Short', replyToMessageId: 'source' };
    await expect(client.sendMessage(input)).resolves.toMatchObject(input);
    expect(fetch).toHaveBeenCalledWith(baseUrl + '/bot/v1/rooms/room/messages', expect.objectContaining({
      method: 'POST', redirect: 'error', credentials: 'omit',
      headers: { Authorization: 'Bearer ' + options.botToken, 'Content-Type': 'application/json' },
    }));
    expect(JSON.parse(String(fetch.mock.calls[0]![1]?.body))).toEqual({
      text: 'Hello', summary: 'Short', replyToMessageId: 'source', operationId: expect.any(String),
    });
    await expect(client.getRecentContext('room', 4)).resolves.toEqual([message]);
    expect(fetch.mock.calls[1]![0]).toBe(baseUrl + '/bot/v1/rooms/room/context?limit=4');
    await expect(client.getRecentContext('room')).rejects.toThrow('INVALID_BOT_ROOM');
    await expect(client.getRecentContext('room', 101)).rejects.toThrow('INVALID_BOT_LIMIT');
    await expect(client.getRecentContext('..')).rejects.toThrow('INVALID_BOT_ID');
    expect(fetch).toHaveBeenCalledTimes(3);
  });

  it('uses a session only in explicit actor mode and refuses mixed credentials', async () => {
    const fetch = vi.fn<typeof globalThis.fetch>().mockResolvedValue(new Response(null, { status: 204 }));
    const legacyActor = { accessToken: 'human' };
    const client = new CindyBotClient({ baseUrl, botId: 'bot', legacyActor, fetch });
    await client.sendTyping('room');
    expect(fetch.mock.calls[0]![1]?.headers).toEqual({
      Authorization: 'Bearer human', 'X-Chat-Actor': 'bot', 'Content-Type': 'application/json',
    });
    expect(() => new CindyBotClient({ ...options, legacyActor } as never)).toThrow('INVALID_BOT_AUTH');
    expect(() => new CindyBotClient({ ...options, botToken: legacyActor.accessToken })).toThrow('INVALID_BOT_AUTH');
    expect(() => new CindyBotClient({ baseUrl, botId: 'bot', legacyActor: { accessToken: options.botToken } })).toThrow('INVALID_BOT_AUTH');
    expect(() => new CindyBotClient({ ...options, baseUrl: 'http://chat.example' })).toThrow('INVALID_BOT_URL');
  });

  it('does not expose a rejected secret, server error body or request diagnostics', async () => {
    const fetch = vi.fn<typeof globalThis.fetch>()
      .mockResolvedValueOnce(new Response(options.botToken, { status: 401 }))
      .mockRejectedValueOnce(new Error(options.botToken))
      .mockResolvedValueOnce(new Response(options.botToken));
    const client = new CindyBotClient({ ...options, fetch });
    for (const code of ['BOT_HTTP_401', 'BOT_NETWORK_ERROR', 'INVALID_BOT_RESPONSE']) {
      const error = await client.sendTyping('room').catch(error => error);
      expect(error).toMatchObject({ message: code });
      expect(error.cause).toBeUndefined();
      expect(error.stack).not.toContain(options.botToken);
    }
    expect(JSON.stringify(client)).not.toContain(options.botToken);
  });

  it('bounds a long summary by Unicode code points without changing short replies', () => {
    expect(botMessageSummary('No preview', true)).toBeUndefined();
    expect(botMessageSummary('   one\ntwo   ')).toBe('one two');
    expect(botMessageSummary('🚀'.repeat(161), true)).toBe('🚀'.repeat(159) + '…');
    expect(botMessageSummary(12)).toBeUndefined();
  });

  it.each([true, false])('refreshes typing and clears the timer after success=%s', async success => {
    vi.useFakeTimers();
    const fetch = vi.fn<typeof globalThis.fetch>().mockResolvedValue(new Response(null, { status: 204 }));
    const client = new CindyBotClient({ ...options, fetch });
    let complete!: () => void;
    const result = client.withTyping('room', () => new Promise<string>((resolve, reject) => {
      complete = () => success ? resolve('OK') : reject(new Error('task failed'));
    }), 200);
    await vi.advanceTimersByTimeAsync(450);
    expect(fetch).toHaveBeenCalledTimes(3);
    complete();
    if (success) await expect(result).resolves.toBe('OK');
    else await expect(result).rejects.toThrow('task failed');
    await vi.advanceTimersByTimeAsync(500);
    expect(fetch).toHaveBeenCalledTimes(3);
    expect(vi.getTimerCount()).toBe(0);
  });
});

describe('direct media upload', () => {
  it.each(['image', 'video'] as const)('presigns, uploads %s, seals and sends only the media ID', async kind => {
    const fetch = vi.fn<typeof globalThis.fetch>(async (url, init) => {
      if (String(url).endsWith('/media')) return Response.json({ id: 'media', uploadUrl, thumbnailUploadUrl });
      if (String(url).endsWith('/messages')) return Response.json({ ...message, mediaIds: ['media'] });
      expect(init?.redirect).toBe('error');
      return new Response(null, { status: 204 });
    });
    const client = new CindyBotClient({ ...options, fetch });
    const input = kind === 'video'
      ? { kind, filename: 'clip.mp4', contentType: 'video/mp4', bytes: new Uint8Array([4]), thumbnail: image }
      : { ...image, kind };
    const id = await client.uploadMedia(input);
    await client.sendMessage({ roomId: 'room', text: '', mediaIds: [id] });
    const calls = fetch.mock.calls;
    expect(calls.map(([url, init]) => [url, init?.method])).toEqual([
      [baseUrl + '/bot/v1/media', 'POST'], [uploadUrl, 'PUT'],
      ...(kind === 'video' ? [[thumbnailUploadUrl, 'PUT']] : []),
      [baseUrl + '/bot/v1/media/media/complete', 'POST'], [baseUrl + '/bot/v1/rooms/room/messages', 'POST'],
    ]);
    const metadata = JSON.parse(String(calls[0]![1]?.body));
    expect(metadata).toMatchObject({ kind, type: input.contentType, name: input.filename, size: input.bytes.length });
    if (kind === 'video') expect(metadata.thumbnail).toEqual({ type: 'image/jpeg', name: image.filename, size: 3 });
    else expect(metadata.thumbnail).toBeUndefined();
    for (const [url, init] of calls.filter(([, init]) => init?.method === 'PUT')) {
      const file = url === uploadUrl ? input : image;
      expect(init?.headers).toEqual({ 'Content-Type': file.contentType });
      expect(init?.credentials).toBe('omit');
      expect(init?.body).toEqual(file.bytes);
    }
    expect(JSON.parse(String(calls.at(-1)![1]?.body))).toEqual({ text: '', operationId: expect.any(String), mediaIds: ['media'] });
  });

  it.each(['url', 'network', 'server', 'cover'] as const)('stops before complete and sanitizes %s failure', async failure => {
    const fetch = vi.fn<typeof globalThis.fetch>()
      .mockResolvedValueOnce(Response.json({ id: 'media', uploadUrl: failure === 'url' ? 'http://bad/?signature=private' : uploadUrl,
        thumbnailUploadUrl }))
      .mockImplementationOnce(async () => {
        if (failure === 'network') throw new Error(uploadUrl);
        return new Response(null, { status: failure === 'server' ? 403 : 200 });
      })
      .mockRejectedValueOnce(new Error(thumbnailUploadUrl));
    const client = new CindyBotClient({ ...options, fetch });
    const error = await client.uploadMedia({ ...image, contentType: 'video/mp4', kind: 'video', thumbnail: image }).catch(error => error);
    expect(error).toBeInstanceOf(Error);
    expect(error.stack).not.toContain('signature');
    expect(error.cause).toBeUndefined();
    expect(fetch).toHaveBeenCalledTimes(failure === 'url' ? 1 : failure === 'cover' ? 3 : 2);
  });
});
