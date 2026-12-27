import { describe, expect, it } from 'vitest';
import {
  DEFAULT_GROUP_BOT_SETTINGS,
  canGroupMemberAsk,
  normalizeExternalGroupBotSettings,
  normalizeGroupBotSettings,
  resolveExternalGroupGuestPermission,
} from '../groupBotSettings.js';

describe('external group bot settings', () => {
  it('preserves the cloud shape and defaults to mention-triggered chat without memory', () => {
    expect(normalizeGroupBotSettings()).toEqual(DEFAULT_GROUP_BOT_SETTINGS);
    const settings = normalizeExternalGroupBotSettings();
    expect(settings).toEqual({ ...DEFAULT_GROUP_BOT_SETTINGS, activationMode: 'mention', replyFormat: {} });
    expect(canGroupMemberAsk(settings, 'guest', false)).toBe(true);
    expect(resolveExternalGroupGuestPermission(settings, 'guest', false)).toBe('chat');
    expect(settings.allowGuestMemory).toBe(false);
  });

  it('normalizes trusted ids and distinguishes denied, admitted, and bound senders', () => {
    const settings = normalizeExternalGroupBotSettings({
      activationMode: 'always', whoCanAsk: 'trusted', trustedMemberIds: [' abc ', '', 'abc'],
      projectMode: 'project', projectDir: ' /repo ', guestPermission: 'read-only-project',
      replyFormat: { summaryEnabled: false, summaryThresholdChars: 400 },
    });
    expect(settings).toMatchObject({
      activationMode: 'always', trustedMemberIds: ['abc'], projectDir: '/repo',
      replyFormat: { summaryEnabled: false, summaryThresholdChars: 400 },
    });
    expect(canGroupMemberAsk(settings, undefined, false)).toBe(false);
    expect(resolveExternalGroupGuestPermission(settings, 'ABC', false)).toBeNull();
    expect(resolveExternalGroupGuestPermission(settings, 'abc', false)).toBe('read-only-project');
    expect(canGroupMemberAsk(settings, 'other', true)).toBe(true);
    expect(resolveExternalGroupGuestPermission(settings, 'other', true)).toBe('same-as-owner');
  });

  it.each([0, -1, 1.5, NaN, Infinity])('omits invalid summary thresholds (%s)', summaryThresholdChars => {
    expect(normalizeExternalGroupBotSettings({ replyFormat: { summaryThresholdChars } }).replyFormat).toEqual({});
  });
});
