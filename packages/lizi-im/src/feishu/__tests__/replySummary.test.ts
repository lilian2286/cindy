import { describe, expect, it } from 'vitest';

import {
  FEISHU_LONG_REPLY_SUMMARY_MIN_CHARS,
  buildSummaryReplyCardV2,
  extractFeishuReplySummary,
  formatFeishuLongReplyWithSummary,
} from '../replySummary.js';

function longBody(): string {
  const lead = 'Deployment succeeded on production cluster with zero downtime across all three replicas.';
  const details = Array.from(
    { length: 12 },
    (_, idx) => `Step ${idx + 1}: verified service health checks, metrics endpoints, and rollout checkpoints.`,
  ).join('\n\n');
  return `# Release Summary\n\n${lead}\n\n\`\`\`bash\nkubectl rollout status deploy/api\n\`\`\`\n\n${details}`;
}

describe('Feishu reply summary helpers', () => {
  it('returns non-long result for short replies', () => {
    expect(extractFeishuReplySummary('Short answer.')).toEqual({ summary: '', isLong: false });
    expect(extractFeishuReplySummary('a'.repeat(FEISHU_LONG_REPLY_SUMMARY_MIN_CHARS - 1)).isLong).toBe(false);
  });

  it('extracts a concise plain-text summary for long replies', () => {
    const result = extractFeishuReplySummary(longBody());
    expect(result.isLong).toBe(true);
    expect(result.summary).not.toContain('```');
    expect(result.summary).toContain('Release Summary');
  });

  it('formats long replies with summary header and leaves short replies untouched', () => {
    expect(formatFeishuLongReplyWithSummary('Short text')).toEqual({
      summary: null,
      text: 'Short text',
    });

    const body = longBody();
    const formatted = formatFeishuLongReplyWithSummary(body);
    expect(formatted.summary).toBeTruthy();
    expect(formatted.text).toContain('**Summary:**');
    expect(formatted.text).toContain(body);
  });

  it('builds a Card 2.0 collapsible summary card when summary is provided and falls back otherwise', () => {
    const shortCard = buildSummaryReplyCardV2({ text: 'Brief note', imageMap: null }) as {
      schema: string;
      body: { elements: Array<{ tag: string }> };
    };
    expect(shortCard.schema).toBe('2.0');
    expect(shortCard.body.elements.some((el) => el.tag === 'collapsible_panel')).toBe(false);

    const longCard = buildSummaryReplyCardV2({
      text: longBody(),
      imageMap: null,
      summary: 'Release completed cleanly.',
    }) as {
      schema: string;
      body: { elements: Array<{ tag: string; content?: string }> };
    };
    expect(longCard.schema).toBe('2.0');
    expect(longCard.body.elements[0]?.tag).toBe('markdown');
    expect(longCard.body.elements[0]?.content).toContain('Release completed cleanly.');
    expect(longCard.body.elements.some((el) => el.tag === 'collapsible_panel')).toBe(true);
  });
});
