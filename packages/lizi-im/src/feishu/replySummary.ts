import { buildReplyCardV2, type ReplyCardSpec } from './cards.js';

export const FEISHU_LONG_REPLY_SUMMARY_MIN_CHARS = 480;
export const FEISHU_LONG_REPLY_SUMMARY_MAX_CHARS = 160;

export interface FeishuReplySummaryOptions {
  minChars?: number;
  maxSummaryChars?: number;
  summaryLabel?: string;
  detailsLabel?: string;
  summaryExpanded?: boolean;
}

export interface FeishuReplySummaryResult {
  summary: string;
  isLong: boolean;
}

export interface FeishuFormattedLongReply {
  summary: string | null;
  text: string;
}

function stripMarkdownForSummary(markdown: string): string {
  return markdown
    .replace(/```[\s\S]*?```/g, ' ')
    .replace(/!\[([^\]]*)\]\([^)]*\)/g, '$1')
    .replace(/\[([^\]]+)\]\([^)]*\)/g, '$1')
    .replace(/^\s{0,3}#{1,6}\s+/gm, '')
    .replace(/^\s*>\s?/gm, '')
    .replace(/^\s*[-*+]\s+/gm, '')
    .replace(/^\s*\d+\.\s+/gm, '')
    .replace(/[*_~`]+/g, '')
    .replace(/\r\n/g, '\n')
    .replace(/[ \t]+/g, ' ')
    .trim();
}

function clipSummaryText(text: string, maxChars: number): string {
  const compact = text.replace(/\s+/g, ' ').trim();
  if (!compact) return '';
  if (compact.length <= maxChars) return compact;
  const slice = compact.slice(0, Math.max(1, maxChars - 1)).trimEnd();
  return `${slice}…`;
}

export function extractFeishuReplySummary(
  markdown: string,
  opts?: Pick<FeishuReplySummaryOptions, 'minChars' | 'maxSummaryChars'>,
): FeishuReplySummaryResult {
  const trimmed = markdown.trim();
  const minChars = opts?.minChars ?? FEISHU_LONG_REPLY_SUMMARY_MIN_CHARS;
  const maxSummaryChars = opts?.maxSummaryChars ?? FEISHU_LONG_REPLY_SUMMARY_MAX_CHARS;
  if (trimmed.length < minChars) {
    return { summary: '', isLong: false };
  }
  const plain = stripMarkdownForSummary(trimmed);
  const firstBlock = plain
    .split(/\n{2,}/)
    .map((block) => block.trim())
    .find((block) => block.length > 0);
  const fallbackLine = trimmed
    .split('\n')
    .map((line) => line.replace(/^```+\w*$/, '').trim())
    .find((line) => line.length > 0);
  const candidate = firstBlock ?? fallbackLine ?? trimmed;
  const sentenceMatch = /^(.{24,}?[。！？.!?])(?:\s|$)/.exec(candidate.replace(/\s+/g, ' ').trim());
  const chosen = sentenceMatch && sentenceMatch[1]!.length <= maxSummaryChars
    ? sentenceMatch[1]!
    : candidate;
  const summary = clipSummaryText(chosen, maxSummaryChars);
  return { summary, isLong: summary.length > 0 };
}

export function formatFeishuLongReplyWithSummary(
  markdown: string,
  opts?: Pick<FeishuReplySummaryOptions, 'minChars' | 'maxSummaryChars' | 'summaryLabel'>,
): FeishuFormattedLongReply {
  const { summary, isLong } = extractFeishuReplySummary(markdown, opts);
  if (!isLong || !summary) {
    return { summary: null, text: markdown };
  }
  const label = opts?.summaryLabel?.trim() || 'Summary:';
  return {
    summary,
    text: `> **${label}** ${summary}\n\n${markdown}`,
  };
}

export interface SummaryReplyCardSpec extends ReplyCardSpec {
  summary?: string;
  summaryLabel?: string;
  detailsLabel?: string;
  summaryExpanded?: boolean;
}

export function buildSummaryReplyCardV2(spec: SummaryReplyCardSpec): unknown {
  const summary = spec.summary?.trim();
  if (!summary) {
    return buildReplyCardV2(spec);
  }
  const baseCard = buildReplyCardV2(spec) as {
    schema?: string;
    config?: Record<string, unknown>;
    body?: { elements?: unknown[] };
  };
  const baseElements = Array.isArray(baseCard.body?.elements) ? baseCard.body!.elements! : [];
  if (baseElements.length === 0) {
    return baseCard;
  }
  const summaryLabel = spec.summaryLabel?.trim() || 'Summary';
  const detailsLabel = spec.detailsLabel?.trim() || 'Full Reply';
  const elements: unknown[] = [
    {
      tag: 'markdown',
      content: `**${summaryLabel}**\n${summary}`,
    },
    {
      tag: 'collapsible_panel',
      expanded: spec.summaryExpanded === true,
      header: {
        title: { tag: 'plain_text', content: detailsLabel },
        vertical_align: 'center',
        icon: { tag: 'standard_icon', token: 'down-small-ccm_outlined', size: '16px 16px' },
        icon_position: 'right',
        icon_expanded_angle: -180,
      },
      border: { color: 'grey', corner_radius: '5px' },
      vertical_spacing: '8px',
      padding: '8px 12px 8px 12px',
      elements: baseElements,
    },
  ];
  return {
    schema: baseCard.schema ?? '2.0',
    config: baseCard.config ?? { update_multi: true },
    body: { elements },
  };
}
