import type { IMMessageEvent } from '@cindy/im';

export function isFeishuWorkerRequest(event: IMMessageEvent) {
  if (!event.invoked || event.ambient || event.protectedContent || !event.speaker?.id ||
    (event.raw as { message?: { message_type?: string } } | undefined)?.message?.message_type !== 'text') return false;
  const input = event.text.trim();
  if (!input || /[?？]|(?:吗|么|呢)[。！!]*$|^(?:不|别|仅|只|如果)|(?:不要|不用|无需|只需|只说|只想|只问|举例|怎么|如何|为什么|是否|是什么|是什么意思|有什么|有哪些|可以吗|能否|什么|哪里|为何|怎么样|哪些|多少|何时|多长时间)/u.test(input)) return false;
  const direct = input.replace(/^(?:请|麻烦|劳驾)?(?:你)?(?:帮我|帮忙|给我|帮我们)?\s*/u, '');
  if (/^(?:后台执行|后台任务|并行处理|独立任务)[：:\s]+\S/u.test(direct)) return true;
  if (/^(?:跑测试|运行测试|执行测试|跑一下测试|跑一下单元测试|跑一下回归测试|打包|重新打包)[。！!]*$/u.test(direct)) return true;
  if (/^(?:修复|修一下|修好|重构|写代码|编写代码|实现|开发|新增|深入排查|深查|复现并修复|定位并修复|排查并修复|补齐测试|添加测试|编写测试|跑一下测试|跑测试|运行测试|执行测试|打包)(?:一下)?\s*\S/u.test(direct)
    && !/^(?:修复|开发|实现|测试|打包|写代码|运行测试|执行测试|跑测试|深入排查)(?:了|过|方案|原理|过程|进度|情况|方式|方法|思路|建议|文档|时间|说明|结果|的)/u.test(direct)) return true;
  return /^(?:(?:运行|跑一下|跑|执行|补充|编写|添加|写)(?:[^\n]{0,64})(?:单元测试|测试用例|回归测试|集成测试|类型检查|测试套件)|(?:please\s+)?(?:fix|implement|refactor|debug|write (?:code|tests?)|run (?:the )?(?:tests?|test suite)|background task:)\s+\S)/iu.test(direct);
}
