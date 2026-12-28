import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createGroupDispatch, type GroupOrigin, type GroupRequest } from '../groupDispatch.js';

const origin = (message: string, chat = 'a', sender = 'one', thread = 'topic'): GroupOrigin =>
  ({ app: 'app', service: 'feishu', chat, thread, message, sender });

function fixture() {
  const db = new Map<string, string>();
  const tasks = new Map<string, { request: GroupRequest; finish(text: string): void; abort: ReturnType<typeof vi.fn> }>();
  const runs: string[] = [];
  const sent: string[] = [];
  const permission = { identity: 'bot', grant: 'read' as string | null, write: true, fail: false };
  const deliver = vi.fn(async (source: GroupOrigin, answer: string, uuid: string, check: () => void) => {
    check();
    if (permission.fail) throw new Error('lost transport');
    sent.push([source.chat, source.thread, source.sender, source.message, answer].join('/'));
    return uuid;
  });
  function open() {
    return createGroupDispatch<string>({
      prefix: 'account', current: () => true, identity: () => permission.identity, authority: () => permission.grant,
      secrets: {
        isAvailable: () => true,
        read: name => db.get(name) ?? null, remove: name => db.delete(name),
        readResult: name => db.has(name) ? { kind: 'value', value: db.get(name)! } : { kind: 'missing' },
        write: (name, data) => permission.write && !!db.set(name, data),
      },
      warn: vi.fn(), reply: deliver,
      async prepare(source, payload, request) {
        request.handle(() => {
          if (payload === 'stop') {
            request.reply('stopped ' + request.cancelEarlier('a'));
            return;
          }
          runs.push(source.message);
          const worker = payload === 'worker';
          if (worker) request.assign('reused');
          request.start(worker ? 'reused' : source.chat, worker);
          const abort = vi.fn();
          request.watch(new Promise(resolve => {
            tasks.set(source.message, { request, abort, finish: text => resolve({ kind: 'done', text }) });
          }), abort);
        }, payload === 'stop');
        return true;
      },
    });
  }
  return { open, permission, deliver, runs, tasks, sent };
}

describe('Feishu group request journal', () => {
  beforeEach(() => { vi.useFakeTimers(); });
  afterEach(() => { vi.useRealTimers(); });
  const tick = () => vi.advanceTimersByTimeAsync(0);

  it('resumes queued input after restart without replaying running work or a completed event', async () => {
    const f = fixture();
    const first = f.open();
    const id = first.submit(origin('1'), 'same');
    first.submit(origin('2'), 'same');
    await tick();
    expect(f.runs).toEqual(['1']);
    first.close();
    const second = f.open();
    second.recover();
    second.recover();
    await tick();
    f.tasks.get('1')!.finish('late answer');
    f.tasks.get('2')!.finish('ok');
    await tick();
    expect(f.runs).toEqual(['1', '2']);
    expect(f.sent).toEqual([expect.stringContaining('执行期间中断'), 'a/topic/one/2/ok']);
    second.close();
    const third = f.open();
    expect(third.submit(origin('1'), 'same')).toBe(id);
    await tick();
    expect(f.runs).toHaveLength(2);
    third.close();
  });

  it('keeps distinct origins for a reused session and suppresses stale or duplicate results', async () => {
    const f = fixture();
    const q = f.open();
    q.submit(origin('a'), 'worker');
    q.submit(origin('b', 'a', 'two'), 'worker');
    q.submit(origin('c', 'b', 'three', 'other'), 'same');
    await tick();
    expect(f.tasks.size).toBe(3);
    f.tasks.get('b')!.finish('B');
    f.tasks.get('b')!.finish('again');
    f.tasks.get('a')!.finish('A');
    f.tasks.get('c')!.finish('C');
    await tick();
    expect(f.sent).toEqual(['a/topic/two/b/B', 'a/topic/one/a/A', 'b/other/three/c/C']);
    q.close();
  });

  it('writes before admitting, retries delivery with the same uuid across restarts and never reruns a task', async () => {
    const f = fixture();
    const q = f.open();
    f.permission.write = false;
    expect(() => q.submit(origin('x'), 'query')).toThrow('IM_REQUEST_STORE_FAILED');
    f.permission.write = true;
    f.permission.fail = true;
    q.submit(origin('x'), 'query');
    await tick();
    f.tasks.get('x')!.finish('ok');
    await tick();
    q.close();
    f.permission.fail = false;
    const recovered = f.open();
    recovered.recover();
    await tick();
    expect(f.deliver.mock.calls.map(call => call[2])).toEqual([expect.any(String), f.deliver.mock.calls[0]![2]]);
    expect(f.sent).toEqual(['a/topic/one/x/ok']);
    expect(f.runs).toEqual(['x']);
    recovered.close();
  });

  it.each(['identity', 'grant'] as const)('invalidates active and queued input after a change in %s', async field => {
    const f = fixture();
    const q = f.open();
    q.submit(origin('x'), 'same');
    q.submit(origin('y'), 'same');
    await tick();
    f.permission[field] = 'new';
    expect(f.tasks.get('x')!.request.check).toThrow();
    f.tasks.get('x')!.finish('private answer');
    await tick();
    expect(f.sent.join('')).not.toContain('private answer');
    if (field === 'identity') expect(f.sent).toEqual([]);
    else expect(f.sent).toHaveLength(2);
    expect(f.runs).toEqual(['x']);
    q.close();
  });

  it('stops only the targeted task and drops its late completion', async () => {
    const f = fixture();
    const q = f.open();
    q.submit(origin('a'), 'worker');
    q.submit(origin('b'), 'worker');
    await tick();
    q.submit(origin('stop'), 'stop');
    await tick();
    expect(f.tasks.get('a')!.abort).toHaveBeenCalledOnce();
    expect(f.tasks.get('b')!.abort).not.toHaveBeenCalled();
    f.tasks.get('a')!.finish('late');
    f.tasks.get('b')!.finish('ok');
    await tick();
    expect(f.sent).toEqual(['a/topic/one/a/本次请求已取消。', 'a/topic/one/stop/stopped 1', 'a/topic/one/b/ok']);
    q.close();
  });

  it('times out once and suppresses late output after revocation', async () => {
    const f = fixture();
    const q = f.open();
    q.submit(origin('z'), 'same');
    await vi.advanceTimersByTimeAsync(3600001);
    expect(f.tasks.get('z')!.abort).toHaveBeenCalledOnce();
    f.tasks.get('z')!.finish('late');
    q.submit(origin('b'), 'worker');
    await tick();
    f.permission.grant = null;
    f.tasks.get('b')!.finish('sensitive');
    await tick();
    expect(f.sent).toEqual([expect.stringContaining('超时')]);
    q.close();
  });
});
