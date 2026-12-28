import { buildMarkdownCardV2 } from './cards.js';
import { FEISHU_MARKDOWN_MAX_TABLES, countMarkdownTables, cutMarkdownPrefix } from './cardSplit.js';
import { messages as transportMessages } from './messages.js';
import { hasTrailingSharedBotSignature } from '../sharedBotAttribution.js';
import type { StreamingPlanSnapshot } from '../types.js';

export const FEISHU_CARD_REQUEST_MAX_BYTES = 30 * 1024;

export function cardRequestBytes(card: unknown): number {
  return Buffer.byteLength(JSON.stringify({ content: JSON.stringify(card) }), 'utf8');
}

export function fitsOneCard(card: unknown, markdown: string): boolean {
  return (
    cardRequestBytes(card) <= FEISHU_CARD_REQUEST_MAX_BYTES &&
    countMarkdownTables(markdown) <= FEISHU_MARKDOWN_MAX_TABLES
  );
}

export function fitIntermediateCard(
  text: string,
  footerNote?: string,
  plan?: StreamingPlanSnapshot | null,
): unknown {
  const effectiveFooter = footerNote && !hasTrailingSharedBotSignature(text) ? footerNote : undefined;
  const activePlan = plan && plan.items.length > 0 ? plan : null;
  const cardOf = (markdown: string, snapshot?: StreamingPlanSnapshot | null): unknown =>
    buildMarkdownCardV2(markdown, effectiveFooter, snapshot);
  const full = cardOf(text, activePlan);
  if (fitsOneCard(full, text)) return full;
  const suffix = transportMessages.streaming.replyContinues;
  const cut = cutMarkdownPrefix(text, (chunk) =>
    fitsOneCard(cardOf(`${chunk}${suffix}`, activePlan), chunk),
  );
  if (cut) return cardOf(`${cut.chunk}${suffix}`, activePlan);
  if (activePlan) {
    const planOnly = cardOf(suffix.trim(), activePlan);
    if (fitsOneCard(planOnly, suffix.trim())) return planOnly;
    const cutWithoutPlan = cutMarkdownPrefix(text, (chunk) =>
      fitsOneCard(cardOf(`${chunk}${suffix}`), chunk),
    );
    return cardOf(cutWithoutPlan ? `${cutWithoutPlan.chunk}${suffix}` : suffix.trim());
  }
  return cardOf(suffix.trim());
}
