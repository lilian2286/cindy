import { describe, expect, it, vi } from 'vitest';
import { adaptExternalImGroupToExecutionSubject } from '@cindy/maker-shared/execution-policy';
import { beginChannelToolScope, evaluateScopedGroupToolCall, type ChannelToolScope } from '../channelToolScope.js';

const session = { sessionId: 'group', sessionInstanceId: 'instance' };
const call = { ...session, inputClientId: 'input', toolName: 'memory_search', input: { scope: 'project', query: 'test' } };

function scope(): ChannelToolScope {
  return {
    channel: 'wecom', chatKind: 'group', botId: 'bot', laneUserId: 'lane', chatId: 'chat',
    requesterIsOwner: false, companion: true, inputClientId: 'input',
    groupSubject: adaptExternalImGroupToExecutionSubject({
      sessionId: session.sessionId, projectDir: '/repo',
      settings: { guestPermission: 'read-only-project', allowGuestMemory: true },
    }),
  };
}

describe('scoped group tool policy', () => {
  it('checks live input, instance, lease and binding before and after async authorization', async () => {
    const current = vi.fn();
    const release = beginChannelToolScope({ ...session, scope: { ...scope(), assertCurrent: current } });
    try {
      expect(await evaluateScopedGroupToolCall(call)).toBe('allow');
      expect(current).toHaveBeenCalledTimes(2);
      expect(await evaluateScopedGroupToolCall({ ...call, inputClientId: 'other' })).toBe('deny');
      expect(await evaluateScopedGroupToolCall({ ...call, sessionInstanceId: 'other' })).toBe('deny');
      current.mockImplementationOnce(() => { throw new Error('disconnected'); });
      expect(await evaluateScopedGroupToolCall(call)).toBe('deny');
      const pending = evaluateScopedGroupToolCall(call);
      release();
      expect(await pending).toBe('deny');
    } finally {
      release();
    }
    expect(await evaluateScopedGroupToolCall(call)).toBe('deny');
  });

  it('rejects stale, paused and mismatched subjects at registration', () => {
    for (const groupSubject of [
      adaptExternalImGroupToExecutionSubject({ isBoundUser: true }),
      adaptExternalImGroupToExecutionSubject({ sessionId: 'other' }),
      adaptExternalImGroupToExecutionSubject({ settings: { whoCanAsk: 'trusted' } }),
    ]) {
      expect(() => beginChannelToolScope({ ...session, scope: { ...scope(), groupSubject } })).toThrow();
    }
  });
});
