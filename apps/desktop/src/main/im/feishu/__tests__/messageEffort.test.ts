import { describe, expect, it } from 'vitest';
import { parseFeishuMessageEffort, parseFeishuMessageEventEffort } from '../messageEffort.js';

describe('Feishu single-message effort', () => {
  it.each([
    ['/low  给我介绍目前的项目中哪些系统有红点规则', 'low', '给我介绍目前的项目中哪些系统有红点规则'],
    ['/medium\n按日期排序\n保留文字', 'medium', '按日期排序\n保留文字'],
    ['\u3000/high：核对文档', 'high', '核对文档'],
    ['/max', 'max', ''],
    ['/high\t', 'high', ''],
    ['这次认真想想，规划的规则是什么？', 'high', '规划的规则是什么？'],
    ['这句用最高档：\n整理调优与优化文档', 'max', '整理调优与优化文档'],
    ['本次用低档 看一下', 'low', '看一下'],
    ['这句用中档', 'medium', ''],
    ['/low /high 原文', 'low', '/high 原文'],
  ])('recognizes one leading request in %s', (input, requested, text) => {
    expect(parseFeishuMessageEffort(input)).toEqual({ requested, text });
  });

  it.each([
    '', '你好', '/maximal', '/high/dir', '/low.txt', '/medium-foo', '/effort high', '/high档',
    '请解释 /max', '介绍这句用最高档', '这次认真想想法', '这句用最高档位做示例',
    '@_user_1 /low 进度', '@其他成员 /high 进度', '<at user_id="ou_other">Y</at> /max',
    '> /max 摘要', '“/high 分析”', '引用\n/high 继续', '群历史\n这次认真想想，分析',
    '<feishu_wiki_data>\n/max 摘要', '`/max` 解释', '```text\n/low 解释\n```',
    '~~~\n/high 1\n~~~', '    /max 代码', '\t/low 代码',
  ])('ignores non-prefix text and unverified mentions in %s', text => {
    expect(parseFeishuMessageEffort(text)).toBeUndefined();
  });

  it('uses only the normalized current message with the verified bot mention already removed', () => {
    const event = {
      text: '/medium 问 @Alice',
      invoked: true,
      raw: { message: {
        message_type: 'text', content: JSON.stringify({ text: '@_user_1 /medium 问 @_user_2' }),
        mentions: [{ key: '@_user_1', id: { open_id: 'ou_bot' } }, { key: '@_user_2', id: { open_id: 'ou_alice' }, name: 'Alice' }],
      } },
      replyContext: { author: 'Alice', text: '/max 规则' },
    };
    expect(parseFeishuMessageEventEffort(event)).toEqual({ requested: 'medium', text: '问 @Alice' });
    expect(parseFeishuMessageEventEffort({ ...event, text: '看下引用' })).toBeUndefined();
    expect(parseFeishuMessageEventEffort({ ...event, invoked: false })).toBeUndefined();
    expect(parseFeishuMessageEventEffort({ ...event, text: '/high 问 @Alice' })).toBeUndefined();
  });

  it.each([
    '@_user_1 \n    /max 代码', '@_user_1\n\t/max 代码', '@_user_1 /low 代码', '@_user_2 /max 代码',
    '@其他人 /max 代码', '@_user_1 > /max 代码', '正文\n/max 代码', '普通问题', '/high 代码',
  ])('rejects an unverified, indented or conflicting raw request in %s', text => {
    const raw = { message: {
      message_type: 'text', content: JSON.stringify({ text }), mentions: [{ key: '@_user_1', id: { open_id: 'ou_bot' } }],
    } };
    expect(parseFeishuMessageEventEffort({ text: '/max 代码', invoked: true, raw })).toBeUndefined();
  });

  it('accepts a matching plain message with no bot placeholder', () => {
    const text = '/max 核对预算';
    const raw = { message: { message_type: 'text', content: JSON.stringify({ text }) } };
    expect(parseFeishuMessageEventEffort({ text, raw })).toEqual({ requested: 'max', text: '核对预算' });
  });

  it('rejects an indented code sample even when the transport has trimmed it', () => {
    const raw = { message: { message_type: 'text', content: JSON.stringify({ text: '\n    /low 代码' }) } };
    expect(parseFeishuMessageEventEffort({ text: '/low 代码', raw })).toBeUndefined();
  });

  it.each(['post', 'card', 'interactive', 'merge_forward', 'file', undefined])(
    'ignores flattened %s content that looks like a request',
    messageType => {
      const raw = { message: { message_type: messageType, content: JSON.stringify({
        content: [[{ tag: 'code_block', text: '/high 解释' }]],
      }) } };
      expect(parseFeishuMessageEventEffort({ text: '/high 解释', raw })).toBeUndefined();
    },
  );
});
