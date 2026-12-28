import { createHash, randomUUID } from 'node:crypto';
import type { IMHost } from '../types.js';

export type GroupOrigin = {
  app: string; service: string; chat: string; thread: string; message: string; sender: string;
};

type Terminal = { kind: 'done' | 'error' | 'aborted'; text: string; errorCode?: string };
export interface GroupRequest {
  readonly id: string;
  check(): void;
  handle(run: () => Promise<void> | void, control?: boolean): void;
  assign(session: string): void;
  start(session: string, worker: boolean): void;
  watch(terminal: Promise<Terminal>, cancel?: () => void): void;
  reply(message: string): void;
  reject(message?: string): void;
  defer(): void;
  cancelEarlier(parent?: string): number;
}

type State = 'queued' | 'running' | 'reply' | 'sending' | 'uncertain';
type Entry<T> = {
  id: string; origin: GroupOrigin; identity: string; authority: string; created: number;
  state: State; payload?: T; session?: string; worker?: boolean; answer?: string;
  part?: number; sendingAt?: number; attempts?: number;
};
type Live = {
  run?: () => Promise<void> | void;
  finishing?: boolean; deferred?: boolean; control?: boolean;
  busy?: boolean; detached?: boolean; watched?: boolean; cancel?: () => void;
  timer?: ReturnType<typeof setTimeout>;
};
type Ports<T> = {
  secrets: IMHost['secrets']; prefix: string;
  current(): boolean;
  identity(origin: GroupOrigin): string | null;
  authority(origin: GroupOrigin): string | null;
  prepare(origin: GroupOrigin, payload: T, request: GroupRequest): Promise<boolean>;
  reply(origin: GroupOrigin, text: string, uuid: string, check: () => void): Promise<string>;
  warn(reason: string): void;
};

function digest(value: unknown) {
  return createHash('sha256').update(JSON.stringify(value)).digest('hex');
}

function notice(result: Terminal) {
  if (result.kind === 'aborted') return '本次请求已取消。';
  if (result.kind === 'error') return result.errorCode === 'codex_reasoning_stalled' && result.text
    ? result.text : '本次任务执行中断，请重新 @ 机器人确认进度。';
  return result.text.trim() || '本次请求未产生可发送的结果，请重新 @ 机器人提问。';
}

const interrupted = '请求在执行期间中断，无法确认是否已经完成。请核对任务状态后再试。';
const failed = '本次请求未能受理，请稍后重新 @ 机器人。';
const changed = '群设置已变更，本次请求已停止。请重新 @ 机器人按最新权限查询。';
const lifetime = 60 * 60_000;
const retryWindow = 4 * 60_000;
const maxPart = 3500;

export function createGroupDispatch<T>(ports: Ports<T>) {
  const key = ports.prefix + 'feishu_requests_v1';
  const live = new Map<string, Live>();
  const sending = new Set<string>();
  const retries = new Map<string, ReturnType<typeof setTimeout>>();
  let entries: Entry<T>[] = [];
  let loaded = false;
  let closed = false;

  function read(name: string) {
    const result = ports.secrets.readResult?.(name);
    if (!result || result.kind === 'error') throw new Error('IM_REQUEST_STORE_UNAVAILABLE');
    return result.kind === 'missing' ? null : result.value;
  }
  function write(name: string, text: string) {
    if (closed || !ports.current() || !ports.secrets.write(name, text) || read(name) !== text)
      throw new Error('IM_REQUEST_STORE_FAILED');
  }
  function save(next: Entry<T>[]) {
    write(key, JSON.stringify({ version: 1, entries: next }));
    entries = next;
  }
  function receipt(origin: GroupOrigin) {
    return key + '_done_' + digest([origin.app, origin.service, origin.message]);
  }
  function complete(row: Entry<T>, outcome: string) {
    write(receipt(row.origin), JSON.stringify({ id: row.id, outcome }));
    save(entries.filter(e => e.id !== row.id));
    release(row);
  }
  function update(row: Entry<T>, patch: Partial<Entry<T>>) {
    if (!entries.includes(row)) throw new Error('IM_REQUEST_EXPIRED');
    const next = { ...row, ...patch };
    save(entries.map(e => e === row ? next : e));
    return next;
  }
  const lane = (row: Entry<T>) => JSON.stringify([row.origin.app, row.origin.chat, row.origin.thread]);
  const find = (id: string) => entries.find(row => row.id === id);
  function valid(row: Entry<T>) {
    return !closed && ports.current() && entries.includes(row) && ports.identity(row.origin) === row.identity;
  }
  function authorized(row: Entry<T>) {
    return valid(row) && ports.authority(row.origin) === row.authority;
  }
  function release(row: Entry<T>) {
    clearTimeout(live.get(row.id)?.timer);
    live.delete(row.id);
    queueMicrotask(() => pump(lane(row)));
  }
  function retry(row: Entry<T>) {
    if (closed || retries.has(row.id)) return;
    const timer = setTimeout(() => {
      retries.delete(row.id);
      const current = find(row.id);
      if (current) void deliver(current);
    }, Math.min(30_000, 1000 * 2 ** Math.min(row.attempts ?? 0, 5)));
    timer.unref?.();
    retries.set(row.id, timer);
  }
  async function deliver(row: Entry<T>) {
    if (closed || sending.has(row.id) || !ports.current()) return;
    sending.add(row.id);
    try {
      while (entries.includes(row) && (row.state === 'reply' || row.state === 'sending')) {
        if (!authorized(row)) return complete(row, 'revoked');
        if (row.sendingAt && Date.now() - row.sendingAt >= retryWindow) {
          update(row, { state: 'uncertain' });
          ports.warn('IM_REQUEST_DELIVERY_UNCERTAIN');
          return;
        }
        const start = row.part ?? 0;
        const text = row.answer!;
        let end = Math.min(start + maxPart, text.length);
        if (end < text.length && /[\uD800-\uDBFF]/.test(text[end - 1]!)) end--;
        row = update(row, { state: 'sending', sendingAt: row.sendingAt ?? Date.now(), attempts: (row.attempts ?? 0) + 1 });
        const check = () => {
          if (!authorized(row)) throw new Error('IM_REQUEST_EXPIRED');
        };
        const result = await ports.reply(row.origin, text.slice(start, end), digest([row.id, start]).slice(0, 32), check);
        check();
        if (!result) throw new Error('IM_REQUEST_NO_RECEIPT');
        if (end === text.length) return complete(row, result);
        row = update(row, { state: 'reply', part: end, sendingAt: undefined, attempts: 0 });
      }
    } catch {
      if (!closed && entries.includes(row)) retry(row);
      ports.warn('IM_REQUEST_REPLY_PENDING');
    } finally {
      sending.delete(row.id);
    }
  }
  function finish(id: string, answer?: string) {
    const job = live.get(id);
    if (!job || job.finishing) return;
    job.finishing = true;
    persistResult(id, answer);
  }
  function persistResult(id: string, answer?: string) {
    const row = find(id);
    if (!row || closed || !live.has(id)) return;
    try {
      if (!ports.current()) return;
      if (!valid(row)) return complete(row, 'identity-changed');
      const authority = ports.authority(row.origin);
      if (!authority) return complete(row, 'revoked');
      if (!answer) return complete(row, 'handled');
      const next = update(row, { state: 'reply', payload: undefined, authority,
        answer: authority !== row.authority ? changed : answer });
      release(next);
      void deliver(next);
    } catch {
      ports.warn('IM_REQUEST_FINISH_PENDING');
      if (!closed && live.has(id)) {
        const job = live.get(id)!;
        clearTimeout(job.timer);
        job.timer = setTimeout(() => persistResult(id, answer), 3000);
        job.timer.unref?.();
      }
    }
  }
  function pump(name: string) {
    if (closed || !ports.current()) return;
    const head = entries.find(e => lane(e) === name && live.has(e.id) && !live.get(e.id)?.detached);
    if (head) run(head.id);
  }
  function run(id: string) {
    const job = live.get(id);
    if (!job?.run || job.busy || job.finishing || closed) return;
    job.busy = true;
    job.deferred = false;
    const execute = job.run;
    void Promise.resolve().then(() => {
      const row = find(id);
      if (!row || !authorized(row)) throw new Error('IM_REQUEST_EXPIRED');
      if (job.control) update(row, { state: 'running', session: 'control', payload: undefined });
      return execute();
    }).then(() => {
      if (job.deferred) {
        const row = find(id);
        if (row) setTimeout(() => { job.busy = false; pump(lane(row)); }, 500).unref?.();
      } else if (!job.watched) finish(id);
    }, () => finish(id, failed));
  }
  function prepare(row: Entry<T>) {
    const { id, origin } = row;
    const job: Live = {};
    live.set(id, job);
    const check = () => {
      const active = find(id);
      if (job.finishing || !active || live.get(id) !== job || !authorized(active)) throw new Error('IM_REQUEST_EXPIRED');
    };
    const request: GroupRequest = {
      id, check,
      handle(operation, control) {
        check();
        if (job.run) throw new Error('IM_REQUEST_ALREADY_CLAIMED');
        job.control = control;
        job.run = operation;
        if (control) run(id);
        else pump(lane(row));
      },
      assign(session) {
        check();
        const entry = find(id)!;
        if (entry.session && entry.session !== session) throw new Error('IM_REQUEST_SESSION_CHANGED');
        if (!entry.session) update(entry, { session, worker: true });
        job.detached = true;
        pump(lane(row));
      },
      start(session, worker) {
        check();
        const entry = find(id)!;
        if (entry.session && entry.session !== session) throw new Error('IM_REQUEST_SESSION_CHANGED');
        if (entry.state === 'queued') update(entry, { state: 'running', session, worker, payload: undefined });
        else if (entry.session !== session || entry.worker !== worker) throw new Error('IM_REQUEST_SESSION_CHANGED');
      },
      watch(terminal, cancel) {
        if (job.watched) return;
        if (live.get(id) !== job) { cancel?.(); return; }
        job.watched = true;
        job.cancel = cancel;
        void terminal.then(result => finish(id, notice(result)), () => finish(id, failed));
        if (!job.detached && find(id)?.worker) {
          job.detached = true;
          pump(lane(row));
        }
      },
      reply(message) { finish(id, message); },
      reject(message) {
        finish(id, find(id)?.state === 'running' ? interrupted : message || failed);
      },
      defer() {
        check();
        if (find(id)?.state !== 'queued') return finish(id, interrupted);
        if (job.detached) return finish(id, failed);
        job.deferred = true;
      },
      cancelEarlier(parent) {
        check();
        let count = 0;
        for (const earlier of entries) {
          if (earlier.id === id) break;
          if (lane(earlier) !== lane(row) || (parent && earlier.origin.message !== parent)) continue;
          const active = live.get(earlier.id);
          if (!active) continue;
          active.cancel?.();
          finish(earlier.id, '本次请求已取消。');
          count++;
        }
        return count;
      },
    };
    job.timer = setTimeout(() => {
      job.cancel?.();
      finish(id, '请求等待超时，已停止跟踪。请先核对任务进度，避免重复执行。');
    }, Math.max(0, row.created + lifetime - Date.now()));
    job.timer.unref?.();
    void Promise.resolve().then(async () => {
      check();
      if (row.state === 'running') return finish(id, interrupted);
      if (!row.payload || Date.now() - row.created >= lifetime) return finish(id, failed);
      if (!await ports.prepare(origin, row.payload, Object.freeze(request))) finish(id);
      else if (!job.run) finish(id, failed);
    }).catch(() => finish(id, failed));
  }
  function recover() {
    if (closed || !ports.current()) return;
    if (!loaded) {
      const raw = read(key);
      if (raw !== null) {
        const state = JSON.parse(raw);
        if (state.version !== 1 || !Array.isArray(state.entries)) throw new Error('IM_REQUEST_STORE_INVALID');
        entries = state.entries;
      }
      loaded = true;
    }
    for (const row of entries) {
      if (live.has(row.id) || sending.has(row.id) || retries.has(row.id) || row.state === 'uncertain') continue;
      if (read(receipt(row.origin))) {
        save(entries.filter(e => e !== row));
        continue;
      }
      if (row.state === 'reply' || row.state === 'sending') void deliver(row);
      else prepare(row);
    }
  }
  return {
    recover,
    submit(origin: GroupOrigin, payload: T) {
      if (!ports.current() || closed) throw new Error('IM_REQUEST_EXPIRED');
      if (!loaded) recover();
      const existing = entries.find(e => e.origin.message === origin.message && e.origin.app === origin.app);
      if (existing) return existing.id;
      const done = read(receipt(origin));
      if (done) return JSON.parse(done).id as string;
      const identity = ports.identity(origin);
      const authority = ports.authority(origin);
      if (!identity || !authority) throw new Error('IM_REQUEST_DENIED');
      if (entries.length >= 512) throw new Error('IM_REQUEST_CAPACITY');
      const row: Entry<T> = { id: randomUUID(), origin: Object.freeze({ ...origin }), identity, authority,
        created: Date.now(), state: 'queued', payload: structuredClone(payload) };
      save([...entries, row]);
      prepare(row);
      return row.id;
    },
    close() {
      closed = true;
      for (const job of live.values()) {
        clearTimeout(job.timer);
        job.cancel?.();
      }
      for (const timer of retries.values()) clearTimeout(timer);
      live.clear();
      retries.clear();
    },
  };
}
