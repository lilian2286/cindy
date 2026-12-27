import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { FeishuAppRegistrationBegin, FeishuAppRegistrationPoll } from '@cindy/im';

import type { BotImFeishuRegistrationStatus } from '../../../../shared/botImConnection';
import {
  cancelFeishuConnectionRegistration,
  startFeishuConnectionRegistration,
} from '../botImFeishuRegistration';
import { connectEnterpriseFeishuApp } from '../botImFeishuRegistrationCore';

const begin: FeishuAppRegistrationBegin = {
  deviceCode: 'device-code',
  userCode: 'user-code',
  verificationUrl: 'https://example.test/authorize',
  expiresIn: 600,
  interval: 1,
};

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

function setup(
  poll: ReturnType<typeof vi.fn>,
  commit = vi.fn(async () => undefined),
  service: 'feishu' | 'lark' = 'feishu',
) {
  const statuses: BotImFeishuRegistrationStatus[] = [];
  const started = startFeishuConnectionRegistration({
    service,
    request: vi.fn(async () => begin),
    poll: poll as unknown as (
      brand: 'feishu' | 'lark',
      deviceCode: string,
      interval: number,
    ) => Promise<FeishuAppRegistrationPoll>,
    commit,
    isCurrent: () => true,
    onStatus: (status) => statuses.push(status),
  });
  return { started, commit, statuses };
}

beforeEach(() => {
  vi.useFakeTimers();
  cancelFeishuConnectionRegistration();
});

afterEach(async () => {
  cancelFeishuConnectionRegistration();
  await vi.runOnlyPendingTimersAsync();
  vi.useRealTimers();
});

describe('伙伴飞书扫码授权会话', () => {
  it('commits the registered app once and reports success', async () => {
    const poll = vi.fn(async () => ({
      status: 'success' as const,
      result: {
        clientId: 'cli_registered',
        clientSecret: 'registered-secret',
        tenantBrand: null,
        ownerOpenId: 'ou_owner',
      },
    }));
    const { started, commit, statuses } = setup(poll);

    await expect(started).resolves.toMatchObject({ ok: true, runId: expect.any(Number) });
    await vi.advanceTimersByTimeAsync(1000);

    expect(commit).toHaveBeenCalledWith(
      expect.objectContaining({
        clientId: 'cli_registered',
        clientSecret: 'registered-secret',
        tenantBrand: 'feishu',
      }),
      expect.any(Function),
    );
    expect(statuses.at(-1)).toMatchObject({ status: 'success' });
  });

  it('does not commit after cancel', async () => {
    const poll = vi.fn(async () => ({ status: 'pending' as const }));
    const { started, commit, statuses } = setup(poll);

    await expect(started).resolves.toMatchObject({ ok: true });
    cancelFeishuConnectionRegistration();
    await vi.advanceTimersByTimeAsync(5000);

    expect(commit).not.toHaveBeenCalled();
    expect(statuses.map((item) => item.status)).toContain('cancelled');
    expect(statuses.map((item) => item.status)).not.toContain('success');
  });

  it('ignores a cancel that belongs to another round', async () => {
    const poll = vi.fn(async () => ({ status: 'pending' as const }));
    const { started, statuses } = setup(poll);
    await expect(started).resolves.toMatchObject({ ok: true });

    cancelFeishuConnectionRegistration(999);
    expect(statuses.map((item) => item.status)).not.toContain('cancelled');

    cancelFeishuConnectionRegistration();
    expect(statuses.map((item) => item.status)).toContain('cancelled');
  });

  it('drops an old round once a new registration starts', async () => {
    const firstPoll = deferred<FeishuAppRegistrationPoll>();
    const poll = vi.fn(() => firstPoll.promise);
    const firstCommit = vi.fn(async () => undefined);
    const first = setup(poll, firstCommit);

    await expect(first.started).resolves.toMatchObject({ ok: true });
    await vi.advanceTimersByTimeAsync(1000);
    expect(poll).toHaveBeenCalledTimes(1);

    const second = setup(vi.fn(async () => ({ status: 'pending' as const })));
    await expect(second.started).resolves.toMatchObject({ ok: true });

    firstPoll.resolve({
      status: 'success',
      result: {
        clientId: 'cli_stale',
        clientSecret: 'stale-secret',
        tenantBrand: 'feishu',
        ownerOpenId: 'ou_stale',
      },
    });
    await vi.advanceTimersByTimeAsync(1000);

    expect(firstCommit).not.toHaveBeenCalled();
  });

  it('switches to Lark immediately when the poll discovers the tenant', async () => {
    const poll = vi
      .fn()
      .mockResolvedValueOnce({ status: 'pending', tenantBrand: 'lark' })
      .mockResolvedValue({ status: 'pending' });
    const { started } = setup(
      poll,
      vi.fn(async () => undefined),
      'lark',
    );

    await expect(started).resolves.toMatchObject({ ok: true });
    await vi.advanceTimersByTimeAsync(1000);
    await vi.advanceTimersByTimeAsync(1000);

    expect(poll).toHaveBeenNthCalledWith(1, 'feishu', 'device-code', 1);
    expect(poll).toHaveBeenNthCalledWith(2, 'lark', 'device-code', 1);
  });

  it('reports an expired round when polling runs out', async () => {
    const poll = vi.fn(async () => ({ status: 'pending' as const }));
    const statuses: BotImFeishuRegistrationStatus[] = [];
    await startFeishuConnectionRegistration({
      service: 'feishu',
      request: async () => ({ ...begin, expiresIn: 2 }),
      poll,
      commit: vi.fn(async () => undefined),
      isCurrent: () => true,
      onStatus: (status) => statuses.push(status),
    });

    await vi.advanceTimersByTimeAsync(5000);

    expect(statuses.at(-1)).toMatchObject({ status: 'expired' });
  });
});

describe('Enterprise Self-Built Feishu App direct connection', () => {
  it('binds a companion with enterprise-self-built appId and appSecret', async () => {
    const addConnection = vi.fn(async () => ({ connection: { id: 'conn-ent-1' } }));
    const res = await connectEnterpriseFeishuApp(
      {
        readBotStatus: async () => 'active',
        activeOwnerKey: () => 'owner-1',
        isOwnerBoundaryPending: () => false,
        addConnection,
      },
      {
        botId: 'bot-1',
        appId: 'cli_enterprise_123',
        appSecret: 'sec_enterprise_456',
        service: 'lark',
      },
    );

    expect(res).toEqual({ connection: { id: 'conn-ent-1' } });
    expect(addConnection).toHaveBeenCalledWith(
      {
        botId: 'bot-1',
        channel: 'feishu',
        appId: 'cli_enterprise_123',
        appSecret: 'sec_enterprise_456',
        service: 'lark',
        feishuAppMode: 'enterprise-self-built',
      },
      { shouldProceed: expect.any(Function) },
    );
  });

  it('only accepts an explicit Feishu Open ID for enterprise access', async () => {
    const deps = {
      readBotStatus: async () => 'active', activeOwnerKey: () => 'owner-1', isOwnerBoundaryPending: () => false,
      addConnection: vi.fn(async () => ({ connection: { id: 'conn-ent-2' } })),
    };
    const input = { botId: 'bot-1', appId: 'cli_app', appSecret: 'fixture', service: 'feishu' };
    for (const invalid of [1234, 'user', 'ou_bad id', 'ou_', 'ou_' + 'x'.repeat(126)]) {
      await expect(connectEnterpriseFeishuApp(deps, { ...input, ownerUserId: invalid })).rejects.toThrow('ownerUserId is invalid');
    }
    expect(deps.addConnection).not.toHaveBeenCalled();
    await connectEnterpriseFeishuApp(deps, { ...input, ownerOpenId: ' ou_bound ' });
    expect(deps.addConnection).toHaveBeenCalledWith(expect.objectContaining({
      feishuAppMode: 'enterprise-self-built', ownerUserId: 'ou_bound',
    }), expect.objectContaining({ shouldProceed: expect.any(Function) }));
  });

  it('rejects missing credentials or inactive bots', async () => {
    const base = {
      readBotStatus: async () => 'active',
      activeOwnerKey: () => 'owner-1',
      isOwnerBoundaryPending: () => false,
      addConnection: vi.fn(async () => ({ connection: { id: 'x' } })),
    };

    await expect(
      connectEnterpriseFeishuApp(base, { botId: 'bot-1', appId: '', appSecret: 'sec', service: 'feishu' }),
    ).rejects.toThrow(/appId is required/);
    await expect(
      connectEnterpriseFeishuApp(base, { botId: 'bot-1', appId: 'cli_1', appSecret: '', service: 'feishu' }),
    ).rejects.toThrow(/appSecret is required/);
    await expect(
      connectEnterpriseFeishuApp(
        { ...base, readBotStatus: async () => 'archived' },
        { botId: 'bot-1', appId: 'cli_1', appSecret: 'sec', service: 'feishu' },
      ),
    ).rejects.toThrow(/BOT_INACTIVE/);
  });
});
