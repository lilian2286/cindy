import type { IMMessageEvent } from '@cindy/im';

export type FeishuMessageEffort = 'low' | 'medium' | 'high' | 'max';

const prefixes: ReadonlyArray<[FeishuMessageEffort, RegExp]> = [
  ['low', /^(?:\/low|(?:这次|这句|本次)用低档)(?=$|[\s:：,，])/i],
  ['medium', /^(?:\/medium|(?:这次|这句|本次)用中档)(?=$|[\s:：,，])/i],
  ['high', /^(?:\/high|(?:这次|这句|本次)(?:认真想想|用高档))(?=$|[\s:：,，])/i],
  ['max', /^(?:\/max|(?:这次|这句|本次)用最高档)(?=$|[\s:：,，])/i],
];

const codeIndent = /^(?:[ \t]*\r?\n)*(?: {4}| *\t)/;

export function parseFeishuMessageEffort(text: string): { requested: FeishuMessageEffort; text: string } | undefined {
  if (codeIndent.test(text)) return;
  const body = text.trimStart();
  for (const [requested, pattern] of prefixes) {
    const match = pattern.exec(body);
    if (match) return { requested, text: body.slice(match[0].length).replace(/^[:：,，]/, '').trimStart() };
  }
}

function currentText(raw: unknown, invoked: boolean): string | undefined {
  if (!raw || typeof raw !== 'object' || !('message' in raw)) return;
  const message = raw.message;
  if (!message || typeof message !== 'object' || !('message_type' in message) || message.message_type !== 'text'
    || !('content' in message) || typeof message.content !== 'string') return;
  let content: unknown;
  try {
    content = JSON.parse(message.content);
  } catch {
    return;
  }
  if (!content || typeof content !== 'object' || !('text' in content) || typeof content.text !== 'string') return;
  const text = content.text;
  const key = /^@_user_\d+/.exec(text.trimStart())?.[0];
  if (!key) return text;
  if (!invoked || codeIndent.test(text) || !('mentions' in message) || !Array.isArray(message.mentions)
    || !message.mentions.some(mention => mention?.key === key && mention.id?.open_id)) return;
  return text.trimStart().slice(key.length);
}

export function parseFeishuMessageEventEffort(event: Pick<IMMessageEvent, 'text' | 'raw' | 'invoked'>) {
  const parsed = parseFeishuMessageEffort(event.text);
  if (!parsed || event.raw === undefined) return parsed;
  const original = currentText(event.raw, event.invoked === true);
  if (original !== undefined && parseFeishuMessageEffort(original)?.requested === parsed.requested) return parsed;
}
