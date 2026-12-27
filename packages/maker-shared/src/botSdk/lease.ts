import { botIdPart, isRecord } from './protocol.js';
import type { CindyBotLease, CindyBotLeaseConfig, CindyBotMessage } from './types.js';

type Post = (path: string, body: object, signal: AbortSignal) => Promise<unknown>;

export class ExecutionLeaseHelper {
  constructor(private readonly config: CindyBotLeaseConfig, private readonly post: Post) {}

  async run<T>(message: CindyBotMessage, signal: AbortSignal,
    task: (lease: CindyBotLease | undefined, signal: AbortSignal) => Promise<T>): Promise<T | undefined> {
    signal.throwIfAborted();
    if (this.config.mode === 'implicit') return task(undefined, signal);
    const { executorId, heartbeatMs = 15_000 } = this.config;
    if (!Number.isSafeInteger(heartbeatMs) || heartbeatMs < 1 || heartbeatMs >= 45_000) throw new Error('INVALID_LEASE_INTERVAL');
    botIdPart(executorId);
    const executionId = botIdPart(message.executionId);
    const roomId = botIdPart(message.roomId);
    const claim = await this.post('/executions/claim', {
      executionId, executorId, roomId, operationId: crypto.randomUUID(),
    }, signal);
    if (!isRecord(claim)) throw new Error('INVALID_BOT_CLAIM');
    const execution = claim.execution;
    if (execution === null) return;
    if (!isRecord(execution) || execution.id !== executionId || typeof execution.epoch !== 'number'
      || !Number.isSafeInteger(execution.epoch) || execution.epoch < 1) throw new Error('INVALID_BOT_CLAIM');
    const lease = { executionId, executorId, epoch: execution.epoch };
    const controller = new AbortController();
    const active = AbortSignal.any([signal, controller.signal]);
    let renewing = false;
    const timer = setInterval(async () => {
      if (renewing || active.aborted) return;
      renewing = true;
      try {
        await this.post('/rooms/' + roomId + '/executions/' + executionId, {
          action: 'heartbeat', executorId, epoch: lease.epoch, operationId: crypto.randomUUID(),
        }, active);
      } catch {
        controller.abort(new Error('BOT_LEASE_LOST'));
      } finally {
        renewing = false;
      }
    }, heartbeatMs);
    const stop = () => clearInterval(timer);
    active.addEventListener('abort', stop, { once: true });
    try {
      active.throwIfAborted();
      return await task(lease, active);
    } finally {
      stop();
      controller.abort();
    }
  }
}
