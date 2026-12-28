import type { ProviderView } from '@cindy/model-providers';
import { describe, expect, it, vi } from 'vitest';
import { registerSessionSubscriptionAccount } from '../../../subscription-accounts/session.js';
import { resolveMessageEffort } from '../resolveMessageEffort.js';

function runtime(overrides = {}) {
  return {
    id: 'local-session', agentKind: 'codex', model: 'model',
    capabilities: { effort: { supported: true }, effortLevels: ['low', 'high', 'xhigh', 'ultra'].map(id => ({ id })) },
    ...overrides,
  } as Parameters<typeof resolveMessageEffort>[0];
}

function catalog(fields = {}) {
  const model = { id: 'model', efforts: ['xhigh', 'high', 'low'], ...fields };
  return vi.fn(async () => [{ id: 'local', models: { codex: [model], pi: [model] } }] as unknown as ProviderView[]);
}

describe('single-message reasoning selection', () => {
  it.each(['codex', 'pi'])('selects the strongest available %s level regardless of catalog order', async agentKind => {
    const list = catalog();
    const session = runtime({ agentKind });
    expect(await resolveMessageEffort(session, 'local', 'max', list)).toEqual({ model: 'model', effort: 'xhigh' });
    expect(list).toHaveBeenCalledWith(false);
    expect(await resolveMessageEffort(session, 'local', 'medium', list)).toBeUndefined();
  });

  it('uses the bound account instead of another account or a static catalog', async () => {
    const list = catalog();
    const session = runtime();
    const readCodexModelEfforts = vi.fn().mockReturnValueOnce(['high', 'low', 'ultra']).mockReturnValueOnce(undefined);
    const release = registerSessionSubscriptionAccount(session.id, { id: 'one', assertCurrent: vi.fn(), readCodexModelEfforts } as never);
    try {
      expect(await resolveMessageEffort(session, 'local', 'max', list)).toEqual({ model: 'model', effort: 'ultra' });
      expect(await resolveMessageEffort(session, 'local', 'high', list)).toBeUndefined();
      expect(list).not.toHaveBeenCalled();
    } finally {
      release();
    }
  });

  it.each([{ effortsUnknown: true }, { disabled: true }, { efforts: [] }])('rejects unavailable levels %j', async fields => {
    expect(await resolveMessageEffort(runtime(), 'local', 'max', catalog(fields))).toBeUndefined();
  });

  it.each([{ agentKind: 'claude-code' }, { agentKind: 'acp' }, { remoteHostId: 'ssh' },
    { agentDeviceId: 'device' }, { capabilities: { effort: { supported: false } } },
  ])('does not override unsupported or remote engines %j', async fields => {
    expect(await resolveMessageEffort(runtime(fields), 'local', 'high', catalog())).toBeUndefined();
  });

  it('rejects a stale model selection', async () => {
    const session = runtime();
    const pending = resolveMessageEffort(session, 'local', 'high', catalog());
    Object.assign(session, { model: 'changed' });
    expect(await pending).toBeUndefined();
  });
});
