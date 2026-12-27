import type { CindyBotMessage } from './types.js';

export const isRecord = (value: unknown): value is Record<string, unknown> =>
  !!value && typeof value === 'object' && !Array.isArray(value);

export function botIdPart(value: unknown): string {
  if (typeof value !== 'string' || !/^[a-zA-Z0-9_-]{1,128}$/.test(value)) throw new Error('INVALID_BOT_ID');
  return value;
}

export function readSequence(value: unknown): string {
  if (typeof value !== 'string' || !/^\d{1,30}$/.test(value)) throw new Error('INVALID_BOT_SEQUENCE');
  return value;
}

const summaryLimit = 160;

export function botMessageSummary(value: unknown, longOnly = false): string | undefined {
  if (typeof value !== 'string') return;
  const text = value.replace(/\s+/gu, ' ').trim();
  const chars = Array.from(text.slice(0, (summaryLimit + 1) * 2));
  if (chars.length <= summaryLimit) return longOnly || !text ? undefined : text;
  return chars.slice(0, summaryLimit - 1).join('').trimEnd() + '…';
}

export function readBotMessage(value: unknown): CindyBotMessage {
  if (!isRecord(value) || typeof value.text !== 'string') throw new Error('INVALID_BOT_MESSAGE');
  const summary = botMessageSummary(value.summary);
  return {
    id: botIdPart(value.id),
    roomId: botIdPart(value.roomId),
    authorId: botIdPart(value.authorId),
    seq: readSequence(value.seq),
    text: value.text,
    ...(summary ? { summary } : {}),
    ...(value.direct === true ? { direct: true } : {}),
    ...(Array.isArray(value.mentions) ? { mentions: value.mentions.map(botIdPart) } : {}),
    ...(Array.isArray(value.mediaIds) ? { mediaIds: value.mediaIds.map(botIdPart) } : {}),
    ...(value.replyToMessageId != null ? { replyToMessageId: botIdPart(value.replyToMessageId) } : {}),
    ...(value.executionId != null ? { executionId: botIdPart(value.executionId) } : {}),
  };
}

export function secureUrl(input: string): URL {
  if (!URL.canParse(input)) throw new Error('INVALID_BOT_URL');
  const url = new URL(input);
  if (url.protocol !== 'https:' || url.username || url.password || url.hash) throw new Error('INVALID_BOT_URL');
  return url;
}
