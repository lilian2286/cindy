import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createGroupDispatch, type GroupOrigin, type GroupRequest } from '../groupDispatch.js';

const origin = (message: string, chat = 'a', sender = 'one', thread = 'topic'): GroupOrigin =>
  ({ app: 'app', service: 'feishu', chat, thread, message, sender });

function markdown(card: unknown) {
  return (card as { body: { elements: { content: string }[] } }).body.elements.at(-1)!.content;
}

function fixture(withCards = false) {
  const db = new Map<string, string>();
  const tasks = new Map<string, { request: GroupRequest; finish(text: string): void; abort: ReturnType<typeof vi.fn> }>();
  const runs: string[] = [];
  const sent: string[] = [];
  const permission = { identity: 'bot', grant: 'read' as string | null, write: true, fail: false, resultOnly: false };
  const create = vi.fn(async (source: GroupOrigin, _card: unknown, _uuid: string, check: () => void): Promise<string | null> => {
    check();
    return 'card-' + source.message;
  });
  const patch = vi.fn(async (_source: GroupOrigin, _message: string, _card: unknown, check: () => void) => {
    check();
    return true;
  });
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
      ...(withCards ? { cards: { resultOnly: () => permission.resultOnly, create, patch } } : {}),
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
  return { open, permission, deliver, runs, tasks, sent, create, patch };
}

describe('Feishu group request journal', () => {
  beforeEach(() => { vi.useFakeTimers(); });
  afterEach(() => { vi.useRealTimers(); });
  const tick = () => vi.advanceTimersByTimeAsync(0);

  it('uses one final Markdown card for quick answers and result-only connections', async () => {
    const f = fixture(true);
    const q = f.open();
    q.submit(origin('fast'), 'normal');
    await tick();
    f.tasks.get('fast')!.finish('**OK**');
    await tick();
    f.permission.resultOnly = true;
    q.submit(origin('off'), 'worker');
    await tick();
    f.tasks.get('off')!.request.progress({ phase: 'tool', text: 'hidden', steps: 1 });
    await vi.advanceTimersByTimeAsync(6000);
    f.tasks.get('off')!.finish('done');
    await tick();
    expect(f.create.mock.calls.map(([o, card]) => [o.message, markdown(card)])).toEqual([
      ['fast', '**OK**'], ['off', 'done'],
    ]);
    expect(f.patch).not.toHaveBeenCalled();
    expect(f.deliver).not.toHaveBeenCalled();
    q.close();
  });

  it('retains the first reply, throttles snapshots, finishes on the same card and ignores late updates', async () => {
    const f = fixture(true);
    const q = f.open();
    q.submit(origin('a'), 'worker');
    await tick();
    const job = f.tasks.get('a')!;
    job.request.progress({ phase: 'tool', steps: 1, text: '我先查一下。' });
    await tick();
    expect(f.deliver).toHaveBeenCalledExactlyOnceWith(origin('a'), '我先查一下。', expect.any(String), expect.any(Function));
    expect(f.create).toHaveBeenCalledOnce();
    expect(f.create.mock.invocationCallOrder[0]).toBeGreaterThan(f.deliver.mock.invocationCallOrder[0]!);
    expect(f.create.mock.calls[0]![2]).not.toBe(f.deliver.mock.calls[0]![2]);
    expect(markdown(f.create.mock.calls[0]![1])).not.toContain('我先查一下。');
    for (let steps = 2; steps <= 42; steps++) job.request.progress({ phase: 'tool', steps });
    await vi.advanceTimersByTimeAsync(1499);
    expect(f.patch).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    expect(markdown(f.patch.mock.calls[0]![2])).toContain('42');
    job.request.progress({ phase: 'writing', steps: 42, text: 'unfinished' });
    job.finish('我先查一下。\n\n**查完了**');
    await tick();
    job.request.progress({ phase: 'writing', steps: 42, text: 'late' });
    await vi.advanceTimersByTimeAsync(10000);
    expect(f.patch.mock.calls.map(([o, id]) => [o.message, id])).toEqual([['a', 'card-a'], ['a', 'card-a']]);
    expect(markdown(f.patch.mock.calls[1]![2])).toBe('**查完了**');
    expect(f.create).toHaveBeenCalledOnce();
    expect(f.deliver).toHaveBeenCalledOnce();
    q.close();
  });

  it('does not wait for a pending preview to admit the next input or race its final patch', async () => {
    const f = fixture(true);
    let release!: (id: string) => void;
    f.create.mockImplementationOnce(() => new Promise(resolve => { release = resolve; }));
    const q = f.open();
    q.submit(origin('1'), 'normal');
    q.submit(origin('2'), 'normal');
    await vi.advanceTimersByTimeAsync(5100);
    expect(f.create).toHaveBeenCalledOnce();
    f.tasks.get('1')!.finish('one');
    await tick();
    expect(f.runs).toEqual(['1', '2']);
    f.tasks.get('2')!.finish('two');
    await tick();
    expect(markdown(f.create.mock.calls[1]![1])).toBe('two');
    expect(f.patch).not.toHaveBeenCalled();
    release('card-first');
    await tick();
    expect(f.patch).toHaveBeenCalledExactlyOnceWith(origin('1'), 'card-first', expect.any(Object), expect.any(Function));
    expect(markdown(f.patch.mock.calls[0]![2])).toBe('one');
    q.close();
  });

  it('drains a slow patch before the final one, even if the final reply is immediately available', async () => {
    const f = fixture(true);
    let release!: (ok: boolean) => void;
    f.patch.mockImplementationOnce(() => new Promise(resolve => { release = resolve; }));
    const q = f.open();
    q.submit(origin('a'), 'worker');
    await vi.advanceTimersByTimeAsync(2200);
    const job = f.tasks.get('a')!;
    job.request.progress({ phase: 'writing', steps: 1, text: 'draft' });
    await vi.advanceTimersByTimeAsync(1800);
    job.finish('final');
    await tick();
    expect(f.patch).toHaveBeenCalledOnce();
    release(true);
    await tick();
    expect(f.patch).toHaveBeenCalledTimes(2);
    expect(markdown(f.patch.mock.calls[1]![2])).toBe('final');
    q.close();
  });

  it.each(['create', 'patch'] as const)('falls back once on confirmed %s rejection', async method => {
    const f = fixture(true);
    const q = f.open();
    if (method === 'create') f.create.mockResolvedValueOnce(null);
    else f.patch.mockResolvedValueOnce(false);
    const id = q.submit(origin('a'), 'worker');
    await vi.advanceTimersByTimeAsync(method === 'create' ? 20 : 2100);
    f.tasks.get('a')!.finish('fallback');
    await tick();
    expect(q.submit(origin('a'), 'worker')).toBe(id);
    await vi.advanceTimersByTimeAsync(60000);
    expect(f.sent.filter(s => s.endsWith('/fallback'))).toEqual(['a/topic/one/a/fallback']);
    expect(f.create).toHaveBeenCalledOnce();
    expect(f.patch).toHaveBeenCalledTimes(method === 'create' ? 0 : 1);
    q.close();
  });

  it('uses the original UUID on a lost preview receipt, then patches the recovered card', async () => {
    const f = fixture(true);
    f.create.mockRejectedValueOnce(new Error('timeout'));
    const q = f.open();
    q.submit(origin('a'), 'worker');
    await vi.advanceTimersByTimeAsync(2200);
    f.tasks.get('a')!.finish('terminal');
    await tick();
    expect(f.create).toHaveBeenCalledTimes(2);
    expect(f.create.mock.calls[0]![2]).toBe(f.create.mock.calls[1]![2]);
    expect(markdown(f.patch.mock.calls[0]![2])).toBe('terminal');
    expect(f.sent).toHaveLength(1);
    q.close();
  });

  it('reconciles an active card on restart and never reruns the old worker', async () => {
    const f = fixture(true);
    const q = f.open();
    q.submit(origin('b'), 'worker');
    await vi.advanceTimersByTimeAsync(2200);
    q.close();
    const next = f.open();
    next.recover();
    await tick();
    f.tasks.get('b')!.finish('late');
    await vi.advanceTimersByTimeAsync(3000);
    expect(f.runs).toEqual(['b']);
    expect(f.create).toHaveBeenCalledOnce();
    expect(f.patch.mock.calls[0]![1]).toBe('card-b');
    expect(markdown(f.patch.mock.calls[0]![2])).toContain('中断');
    expect(f.patch).toHaveBeenCalledOnce();
    next.close();
  });

  it('does not send the draft or the result after loss of authority during the opener', async () => {
    const f = fixture(true);
    let release!: (id: string) => void;
    f.deliver.mockImplementationOnce(() => new Promise(resolve => { release = resolve; }));
    const q = f.open();
    q.submit(origin('a'), 'worker');
    await vi.advanceTimersByTimeAsync(2200);
    f.permission.grant = null;
    release('intro');
    f.tasks.get('a')!.finish('private');
    await tick();
    expect(f.create).not.toHaveBeenCalled();
    expect(f.patch).not.toHaveBeenCalled();
    expect(f.deliver).toHaveBeenCalledOnce();
    q.close();
  });

  it('persists completed long-card parts and reuses the uncertain part UUID after reconnect', async () => {
    const f = fixture(true);
    const q = f.open();
    f.create.mockResolvedValueOnce('first').mockRejectedValueOnce(new Error('lost'));
    const text = '项目进度很顺利。\n'.repeat(2200);
    q.submit(origin('a'), 'normal');
    await tick();
    f.tasks.get('a')!.finish(text);
    await tick();
    expect(f.create).toHaveBeenCalledTimes(2);
    q.close();
    const next = f.open();
    next.recover();
    await tick();
    const ids = f.create.mock.calls.map(call => call[2]);
    expect(ids[0]).not.toBe(ids[1]);
    expect(ids[1]).toBe(ids[2]);
    expect(ids.filter(id => id === ids[0])).toHaveLength(1);
    expect(f.create.mock.calls.filter((_, i) => i !== 1).map(call => markdown(call[1])).join('').replace(/\s/g, ''))
      .toBe(text.replace(/\s/g, ''));
    expect(f.deliver).not.toHaveBeenCalled();
    next.close();
  });

  it('does not retry the opener after an unknown response or lose the final card', async () => {
    const f = fixture(true);
    f.deliver.mockRejectedValueOnce(new Error('unconfirmed'));
    const q = f.open();
    q.submit(origin('a'), 'worker');
    await vi.advanceTimersByTimeAsync(2100);
    const job = f.tasks.get('a')!;
    job.request.progress({ phase: 'tool', steps: 2, text: 'after timeout' });
    await vi.advanceTimersByTimeAsync(300000);
    job.finish('final');
    await tick();
    expect(f.deliver).toHaveBeenCalledOnce();
    expect(f.create).toHaveBeenCalledOnce();
    expect(markdown(f.create.mock.calls[0]![1])).toBe('final');
    q.close();
  });

  it('does not send fallback text after losing a final receipt and receiving a later rejection', async () => {
    const f = fixture(true);
    f.create.mockRejectedValueOnce(new Error('connection lost')).mockResolvedValue(null);
    const q = f.open();
    q.submit(origin('a'), 'normal');
    await tick();
    f.tasks.get('a')!.finish('unknown');
    await vi.advanceTimersByTimeAsync(300000);
    const attempts = f.create.mock.calls.length;
    expect(attempts).toBeGreaterThan(1);
    expect(new Set(f.create.mock.calls.map(call => call[2])).size).toBe(1);
    expect(f.deliver).not.toHaveBeenCalled();
    q.close();
    const next = f.open();
    next.recover();
    await vi.advanceTimersByTimeAsync(300000);
    expect(f.create).toHaveBeenCalledTimes(attempts);
    next.close();
  });

  it('recovers a split reply without repeating its opener or shifting the continuation boundary', async () => {
    const f = fixture(true);
    const q = f.open();
    q.submit(origin('a'), 'worker');
    await tick();
    const job = f.tasks.get('a')!;
    job.request.progress({ phase: 'tool', text: '开始处理。', steps: 1 });
    job.request.progress({ phase: 'writing', text: '草稿', steps: 1 });
    await tick();
    expect(f.deliver.mock.calls[0]![1]).toBe('开始处理。');
    f.create.mockRejectedValueOnce(new Error('dropped part'));
    const answer = Array.from({ length: 3100 }, (_, n) => '测试段落' + n).join('\n');
    job.finish('开始处理。\n\n' + answer);
    await tick();
    q.close();
    const next = f.open();
    next.recover();
    await tick();
    const result = [markdown(f.patch.mock.calls[0]![2]), ...f.create.mock.calls.slice(2).map(call => markdown(call[1]))];
    expect(result.join('').replace(/\s/g, '')).toBe(answer.replace(/\s/g, ''));
    expect(f.deliver).toHaveBeenCalledOnce();
    next.close();
  });

  it('closes an active preview on cancellation without allowing late output or a second card', async () => {
    const f = fixture(true);
    const q = f.open();
    q.submit(origin('a'), 'worker');
    await vi.advanceTimersByTimeAsync(2100);
    const job = f.tasks.get('a')!;
    q.submit(origin('stop'), 'stop');
    await tick();
    job.request.progress({ phase: 'tool', steps: 8, text: 'late' });
    job.finish('late');
    await vi.advanceTimersByTimeAsync(5000);
    expect(job.abort).toHaveBeenCalledOnce();
    expect(f.create.mock.calls.map(c => c[0].message)).toEqual(['a', 'stop']);
    expect(f.patch).toHaveBeenCalledOnce();
    expect(markdown(f.patch.mock.calls[0]![2])).toContain('已取消');
    expect(f.deliver).toHaveBeenCalledOnce();
    q.close();
  });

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
