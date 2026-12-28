import { describe, expect, it } from 'vitest';
import type { IMMessageEvent } from '@cindy/im';
import { isFeishuWorkerRequest } from '../dispatchIntent.js';

describe('direct Feishu task intent', () => {
  const event = (text: string) => ({
    invoked: true, text, raw: { message: { message_type: 'text', content: JSON.stringify({ text }) } },
    speaker: { id: 'member' }, replyContext: { text: '写代码实现机器人' },
  }) as IMMessageEvent;
  it.each(['请帮我修复登录故障', '后台执行：编译测试版', '深查崩溃原因', '运行测试', '请编写单元测试', 'please implement paging'])(
    'accepts an explicit task %s', text => expect(isFeishuWorkerRequest(event(text))).toBe(true),
  );
  it.each(['如何写代码', '修复进度如何', '这个 bug 修复了吗', '测试用例有哪些', '修复了什么', '解释一下运行测试的意思',
    '只说方案，别写代码', '不要修复登录', '写代码需要什么', '“深查这个 bug”', '给我介绍红点规则', '一个普通问题'])(
    'leaves questions, references and negative instructions on the main lane %s',
    text => expect(isFeishuWorkerRequest(event(text))).toBe(false),
  );
  it('does not treat receipts, ambient traffic, or other content types as requests', () => {
    const direct = event('修复登录故障');
    expect(isFeishuWorkerRequest({ ...direct, invoked: false })).toBe(false);
    expect(isFeishuWorkerRequest({ ...direct, ambient: true })).toBe(false);
    expect(isFeishuWorkerRequest({ ...direct, raw: {} })).toBe(false);
  });
});
