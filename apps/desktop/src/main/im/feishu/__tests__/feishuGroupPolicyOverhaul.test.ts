import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { FeishuIM, IMMessageEvent } from '@cindy/im';

import {
  DEFAULT_FEISHU_GROUP_BOT_POLICY,
  isBotImGroupChatId,
  normalizeFeishuAdminMemberIds,
  normalizeFeishuGroupBotPolicy,
  normalizeFeishuTrustedMemberIds,
  type FeishuGroupBotPolicy,
} from '../../../../shared/botImConnection';
import {
  __testing as chatSettingsTesting,
  feishuConnectionSettingsKey,
  listFeishuGroupBotPolicies,
  readFeishuAdminMemberIds,
  readFeishuAppMode,
  readFeishuGroupBotPolicy,
  readPersonalFeishuGroupBotPolicy,
  writeFeishuAdminMemberIds,
  writeImChatSettings,
  writeFeishuAppMode,
  writeFeishuGuestWikiDefault,
  writeFeishuGroupBotPolicy,
  seedImChatMembers,
} from '../../shared/chatSettingsStore';
import {
  evaluateFeishuGroupPermissionInteraction,
  formatFeishuGroupFinalReplyText,
} from '../../shared/turnRunner';
import { buildFeishuAdapter, desktopFeishuAdapterPorts } from '../adapter';
import { buildFeishuAdapterCore, feishuGroupPolicyReader } from '../adapterCore';
import { createFeishuGroupRuntime, isFeishuGroupScopeCurrent, matchesFeishuGroupRuntime, noteFeishuGroupRuntimeStarted } from '../groupRuntime';
import {
  createFeishuGroupTurnPermissionPolicy,
  isFeishuGroupMemberAllowed,
  isNonStallingFeishuGroupTier,
  resolveFeishuGroupExecutionHandoff,
  resolveFeishuGroupTurn,
  setFeishuExecutionPolicyAdapter,
} from '../permissionPolicy';

describe('botImConnection Feishu group helpers', () => {
  it('accepts Feishu oc_ chat IDs alongside Telegram and iMessage group IDs', () => {
    expect(isBotImGroupChatId('oc_1234567890abcdef')).toBe(true);
    expect(isBotImGroupChatId('-1001234567890')).toBe(true);
    expect(isBotImGroupChatId('iMessage;+;chat123456')).toBe(true);
    expect(isBotImGroupChatId('ou_user_open_id')).toBe(false);
    expect(isBotImGroupChatId('oc_invalid space')).toBe(false);
  });

  it('normalizes FeishuGroupBotPolicy and trusted member lists safely', () => {
    expect(normalizeFeishuTrustedMemberIds([' ou_1 ', 'ou_1', '', 'ou_2'])).toEqual(['ou_1', 'ou_2']);
    expect(normalizeFeishuGroupBotPolicy(null)).toEqual(DEFAULT_FEISHU_GROUP_BOT_POLICY);
    expect(
      normalizeFeishuGroupBotPolicy({
        whoCanAsk: 'trusted',
        trustedMemberIds: ['ou_a', 'ou_a', 'ou_b'],
        adminMemberIds: [' ou_admin1 ', 'ou_admin1', 'invalid_id', 'ou_admin2'],
        guestPermission: 'read-only-project',
        allowGuestMemory: true,
        groupActivation: 'always',
        systemPrompt: '  Stay brief  ',
        summaryEnabled: true,
      }),
    ).toEqual({
      whoCanAsk: 'trusted',
      trustedMemberIds: ['ou_a', 'ou_b'],
      adminMemberIds: ['ou_admin1', 'ou_admin2'],
      guestPermission: 'read-only-project',
      allowGuestMemory: true,
      groupActivation: 'always',
      systemPrompt: 'Stay brief',
      projectDir: null,
      summaryEnabled: true,
    });
    expect(normalizeFeishuAdminMemberIds(['ou_ok', 'bad', 'ou_ok', 'oc_chat'])).toEqual(['ou_ok']);
  });
});

describe('chatSettingsStore Feishu group policy & appMode persistence', () => {
  let tmpDir: string;

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cindy-feishu-policy-'));
    chatSettingsTesting.resetCache();
  });

  afterEach(() => {
    chatSettingsTesting.resetCache();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it('does not turn a legacy personal members or project setting into an execution tier', () => {
    const key = 'cli_personal';
    const chat = 'oc_classic';
    writeImChatSettings('feishu', key, chat, { members: true, projectDir: tmpDir }, null, tmpDir);
    expect(readPersonalFeishuGroupBotPolicy(key, chat, tmpDir)).toBeUndefined();
    writeFeishuGroupBotPolicy(key, chat, { guestPermission: 'chat' }, null, tmpDir);
    expect(readPersonalFeishuGroupBotPolicy(key, chat, tmpDir)).toMatchObject({ guestPermission: 'chat' });
  });

  it('keeps Wiki access opt-in per connection and group, preserving unrelated settings and revoking explicitly', () => {
    const key = feishuConnectionSettingsKey('test');
    const chat = 'oc_team';
    const guestWiki = { chatId: chat, appId: 'cli_bot', companionId: 'companion', spaces: ['123'] };
    const read = () => readFeishuGroupBotPolicy(key, chat, {}, tmpDir);
    expect(read().guestWiki).toBeUndefined();
    writeFeishuGroupBotPolicy(key, chat, { guestWiki }, null, tmpDir);
    writeFeishuGroupBotPolicy(key, chat, { groupActivation: 'always' }, null, tmpDir);
    expect(read()).toMatchObject({ guestWiki, groupActivation: 'always', allowGuestMemory: false });
    expect(readFeishuGroupBotPolicy(key, 'oc_other', {}, tmpDir).guestWiki).toBeUndefined();
    expect(readFeishuGroupBotPolicy('conn-other', chat, {}, tmpDir).guestWiki).toBeUndefined();
    writeFeishuGroupBotPolicy(key, chat, { guestWiki: undefined }, null, tmpDir);
    expect(read().guestWiki).toEqual(guestWiki);
    writeImChatSettings('feishu', key, chat, { guestWiki: null }, null, tmpDir);
    expect(read().guestWiki).toBeUndefined();
    expect(read().groupActivation).toBe('always');
  });

  it('applies a connection Wiki default to existing and future groups only on the selected companion', () => {
    const key = feishuConnectionSettingsKey('conn01');
    const source = { appId: 'cli_demo', companionId: 'bot-demo', spaces: 'all' as const };
    const read = (chat: string) => readFeishuGroupBotPolicy(key, chat, {}, tmpDir);
    writeFeishuGroupBotPolicy(key, 'oc_current', { groupActivation: 'always' }, null, tmpDir);
    writeFeishuGuestWikiDefault(key, source, tmpDir);
    writeFeishuAdminMemberIds(key, ['ou_admin'], tmpDir);
    writeFeishuAppMode(key, 'enterprise-self-built', tmpDir);
    chatSettingsTesting.resetCache();
    expect(read('oc_current')).toMatchObject({ guestWiki: { ...source, chatId: 'oc_current' }, groupActivation: 'always' });
    const fresh = read('oc_future');
    expect(fresh).toMatchObject({
      guestWiki: { ...source, chatId: 'oc_future' }, guestPermission: 'read-only-project',
      allowGuestMemory: false, adminMemberIds: ['ou_admin'], groupActivation: 'mention',
    });
    const guest = resolveFeishuGroupTurn({ policy: fresh, senderId: 'ou_guest', isOwner: false });
    expect(guest.subject).toMatchObject({ policy: { guestWiki: fresh.guestWiki } });
    expect(guest.sendOptions.toolsDisabled).toBe(true);
    expect(readFeishuGroupBotPolicy('conn-else', 'oc_future', {}, tmpDir).guestWiki).toBeUndefined();
    expect(readPersonalFeishuGroupBotPolicy('cli_demo', 'oc_future', tmpDir)).toBeUndefined();
    expect(read('ou_dm').guestWiki).toBeUndefined();
    writeFeishuGroupBotPolicy(key, 'oc_private', { guestWikiSpaces: 'off' }, null, tmpDir);
    writeFeishuGroupBotPolicy(key, 'oc_private', { groupActivation: 'always' }, null, tmpDir);
    chatSettingsTesting.resetCache();
    expect(read('oc_private').guestWiki).toBeUndefined();
    expect(read('oc_private').guestWikiMode).toBe('off');
    writeFeishuGroupBotPolicy(key, 'oc_private', { guestWikiSpaces: 'inherit' }, null, tmpDir);
    expect(read('oc_private').guestWiki).toEqual({ ...source, chatId: 'oc_private' });
    expect(() => writeFeishuGuestWikiDefault('cli_demo', source, tmpDir)).toThrow('IM_CHAT_SETTINGS_INVALID');
    const wrong = { ...source, chatId: 'oc_current' };
    expect(() => writeFeishuGuestWikiDefault(key, wrong, tmpDir)).toThrow('IM_CHAT_SETTINGS_INVALID');
    writeFeishuGroupBotPolicy(key, 'oc_chat', { guestPermission: 'chat' }, null, tmpDir);
    expect(read('oc_chat').guestWiki).toBeUndefined();
    writeFeishuGroupBotPolicy(key, 'oc_limited', { guestWiki: { ...source, chatId: 'oc_limited', spaces: ['123'] } }, null, tmpDir);
    expect(read('oc_limited').guestWiki?.spaces).toEqual(['123']);
    expect(listFeishuGroupBotPolicies(key, tmpDir).oc_current?.guestWiki?.spaces).toBe('all');
    writeFeishuAppMode(key, null, tmpDir);
    seedImChatMembers('feishu', key, [{ chatId: 'oc_current', name: 'Current' }], tmpDir);
    expect(read('oc_current').groupActivation).toBe('always');
    expect(read('oc_future').guestWiki?.spaces).toBe('all');
    writeFeishuGuestWikiDefault(key, null, tmpDir);
    chatSettingsTesting.resetCache();
    expect(read('oc_current').guestWiki).toBeUndefined();
    expect(read('oc_future').guestWiki).toBeUndefined();
    expect(read('oc_limited').guestWiki?.spaces).toEqual(['123']);
    expect(read('oc_future').adminMemberIds).toEqual(['ou_admin']);
  });

  it('persists the default even without saved groups and fails closed on a malformed grant', () => {
    const key = feishuConnectionSettingsKey('connection');
    const source = { appId: 'cli_demo', companionId: 'bot-demo', spaces: 'all' as const };
    writeFeishuGuestWikiDefault(key, source, tmpDir);
    writeFeishuAdminMemberIds(key, [], tmpDir);
    writeFeishuAppMode(key, null, tmpDir);
    chatSettingsTesting.resetCache();
    expect(readFeishuGroupBotPolicy(key, 'oc_first', {}, tmpDir).guestWiki?.spaces).toBe('all');
    expect(() => writeFeishuGuestWikiDefault(key, { ...source, spaces: [] }, tmpDir)).toThrow('IM_CHAT_SETTINGS_INVALID');
    writeFeishuGuestWikiDefault(key, null, tmpDir);
    expect(readFeishuGroupBotPolicy(key, 'oc_first', {}, tmpDir).guestWiki).toBeUndefined();
  });

  it('persists and reads back per-group Feishu policies and appMode without breaking legacy JSON', () => {
    const key = feishuConnectionSettingsKey('conn01');
    writeFeishuAppMode(key, 'enterprise-self-built', tmpDir);
    expect(readFeishuAppMode(key, tmpDir)).toBe('enterprise-self-built');

    const saved = writeFeishuGroupBotPolicy(
      key,
      'oc_team_1',
      {
        whoCanAsk: 'trusted',
        trustedMemberIds: ['ou_alice', 'ou_bob'],
        guestPermission: 'read-only-project',
        allowGuestMemory: true,
        groupActivation: 'always',
        systemPrompt: 'Respond with action items.',
        summaryEnabled: true,
      },
      'Engineering',
      tmpDir,
    );
    expect(saved).toMatchObject({
      whoCanAsk: 'trusted',
      trustedMemberIds: ['ou_alice', 'ou_bob'],
      guestPermission: 'read-only-project',
      allowGuestMemory: true,
      groupActivation: 'always',
      systemPrompt: 'Respond with action items.',
      summaryEnabled: true,
    });

    chatSettingsTesting.resetCache();
    expect(readFeishuAppMode(key, tmpDir)).toBe('enterprise-self-built');
    expect(readFeishuGroupBotPolicy(key, 'oc_team_1', {}, tmpDir)).toEqual(saved);
    expect(listFeishuGroupBotPolicies(key, tmpDir)).toEqual({ oc_team_1: saved });
  });
});

describe('Feishu group permission policy & non-stalling turnRunner UX', () => {
  afterEach(() => {
    setFeishuExecutionPolicyAdapter(null);
  });

  it('enforces whoCanAsk trusted allowlist while always allowing owner', () => {
    const policy: FeishuGroupBotPolicy = {
      ...DEFAULT_FEISHU_GROUP_BOT_POLICY,
      whoCanAsk: 'trusted',
      trustedMemberIds: ['ou_trusted'],
    };
    expect(isFeishuGroupMemberAllowed(policy, 'ou_owner', true)).toBe(true);
    expect(isFeishuGroupMemberAllowed(policy, 'ou_trusted', false)).toBe(true);
    expect(isFeishuGroupMemberAllowed(policy, 'ou_other', false)).toBe(false);
  });

  it('maps guest permission tiers to non-stalling execution handoffs and supports Wave-2 adapter hook', () => {
    const chatHandoff = resolveFeishuGroupExecutionHandoff({
      chatId: 'oc_1',
      isOwner: false,
      policy: { ...DEFAULT_FEISHU_GROUP_BOT_POLICY, guestPermission: 'chat' },
    });
    expect(chatHandoff.tier).toBe('chat');
    expect(chatHandoff.allowOwnerDmApprovalCard).toBe(false);
    expect(isNonStallingFeishuGroupTier(chatHandoff.tier)).toBe(true);

    const readOnlyHandoff = resolveFeishuGroupExecutionHandoff({
      chatId: 'oc_1',
      isOwner: false,
      policy: { ...DEFAULT_FEISHU_GROUP_BOT_POLICY, guestPermission: 'read-only-project' },
    });
    expect(readOnlyHandoff.tier).toBe('read-only-project');
    expect(readOnlyHandoff.allowOwnerDmApprovalCard).toBe(false);
    expect(isNonStallingFeishuGroupTier(readOnlyHandoff.tier)).toBe(true);

    const autoHandoff = resolveFeishuGroupExecutionHandoff({
      chatId: 'oc_1',
      isOwner: false,
      policy: { ...DEFAULT_FEISHU_GROUP_BOT_POLICY, guestPermission: 'auto' },
    });
    expect(autoHandoff.tier).toBe('auto');
    expect(autoHandoff.allowOwnerDmApprovalCard).toBe(true);
    expect(isNonStallingFeishuGroupTier(autoHandoff.tier)).toBe(false);

    const fallbackPolicy = createFeishuGroupTurnPermissionPolicy('om_1', false);
    const resolveTurnPermissionPolicy = vi.fn(() => fallbackPolicy);
    setFeishuExecutionPolicyAdapter({ resolveTurnPermissionPolicy });
    createFeishuGroupTurnPermissionPolicy('om_1', false, 'mutating', {
      chatId: 'oc_1',
      policy: { ...DEFAULT_FEISHU_GROUP_BOT_POLICY, guestPermission: 'read-only-project' },
    });
    expect(resolveTurnPermissionPolicy).toHaveBeenCalledWith(
      expect.objectContaining({
        chatId: 'oc_1',
        taskId: 'om_1',
        isOwner: false,
        policy: expect.objectContaining({ guestPermission: 'read-only-project' }),
      }),
    );
  });

  it('denies guest permission interactions immediately for chat and read-only-project tiers without owner DM stall', () => {
    expect(
      evaluateFeishuGroupPermissionInteraction({
        channel: 'feishu',
        userId: 'g/oc_team',
        requesterIsOwner: false,
        policy: { ...DEFAULT_FEISHU_GROUP_BOT_POLICY, guestPermission: 'chat' },
        toolName: 'Bash',
      }),
    ).toMatchObject({ block: true });

    expect(
      evaluateFeishuGroupPermissionInteraction({
        channel: 'feishu',
        userId: 'g/oc_team',
        requesterIsOwner: false,
        policy: { ...DEFAULT_FEISHU_GROUP_BOT_POLICY, guestPermission: 'read-only-project' },
        toolName: 'Write',
      }),
    ).toMatchObject({ block: true });

    expect(
      evaluateFeishuGroupPermissionInteraction({
        channel: 'feishu',
        userId: 'g/oc_team',
        requesterIsOwner: false,
        policy: { ...DEFAULT_FEISHU_GROUP_BOT_POLICY, guestPermission: 'auto' },
        toolName: 'Write',
      }),
    ).toEqual({ block: false });

    expect(
      evaluateFeishuGroupPermissionInteraction({
        channel: 'feishu',
        userId: 'g/oc_team',
        requesterIsOwner: true,
        policy: { ...DEFAULT_FEISHU_GROUP_BOT_POLICY, guestPermission: 'chat' },
        toolName: 'Bash',
      }),
    ).toEqual({ block: false });

    expect(
      evaluateFeishuGroupPermissionInteraction({
        channel: 'feishu',
        userId: 'ou_dm_user',
        requesterIsOwner: false,
        policy: { ...DEFAULT_FEISHU_GROUP_BOT_POLICY, guestPermission: 'chat' },
        toolName: 'Bash',
      }),
    ).toEqual({ block: false });
  });

  it('formats long fallback replies with a summary header when summaryEnabled is true', () => {
    const longReply = 'Release completed cleanly across all regions.\n\n' + 'Details line. '.repeat(60);
    const withSummary = formatFeishuGroupFinalReplyText({
      channel: 'feishu',
      userId: 'g/oc_team',
      text: longReply,
      policy: { ...DEFAULT_FEISHU_GROUP_BOT_POLICY, summaryEnabled: true },
    });
    expect(withSummary).toContain('**Summary:**');

    const withoutSummary = formatFeishuGroupFinalReplyText({
      channel: 'feishu',
      userId: 'g/oc_team',
      text: longReply,
      policy: { ...DEFAULT_FEISHU_GROUP_BOT_POLICY, summaryEnabled: false },
    });
    expect(withoutSummary).toBe(longReply);
  });
});

describe('Feishu adapter ambient reply judge and per-group system prompt', () => {
  function fakeFeishuIm(): FeishuIM {
    return {
      getStatus: () => ({ kind: 'connected', appId: 'cli_ent_1', mode: 'ws' }),
      getBotAppId: () => 'cli_ent_1',
      getOwnerOpenId: () => 'ou_owner',
      getBotOpenId: () => 'ou_bot',
      getBotDisplayName: () => 'Cindy',
      getService: () => 'feishu',
      fetchChatHistoryPage: vi.fn(async () => ({
        messages: [
          {
            messageId: 'om_prev',
            senderOpenId: 'ou_alice',
            senderName: 'Alice',
            senderIsBot: false,
            text: 'Can anyone summarize yesterday’s outage?',
            createTimeMs: Date.now() - 10_000,
          },
        ],
        hasMore: false,
      })),
      callApi: vi.fn(async () => ({ code: 0, data: {} })),
      sendText: vi.fn(async () => 'om_sent'),
      sendInteractiveCard: vi.fn(async () => 'om_card'),
      updateCard: vi.fn(async () => undefined),
      beginStreamingText: vi.fn(async () => null),
      onMessage: () => () => undefined,
      onCardAction: () => () => undefined,
      onStatusChange: () => () => undefined,
      setGuests: vi.fn(),
      setGroupActivation: vi.fn(),
      setSummaryEnabled: vi.fn(),
    } as unknown as FeishuIM;
  }

  function ambientEvent(overrides: Partial<IMMessageEvent> = {}): IMMessageEvent {
    return {
      channelName: 'feishu',
      contextId: 'cli_ent_1',
      senderId: 'g/oc_team',
      chatId: 'oc_team',
      messageId: 'om_now',
      text: 'Anyone remember the root cause?',
      attachments: [],
      unsupported: [],
      invoked: false,
      ambient: true,
      speaker: { id: 'ou_bob', name: 'Bob', isOwner: false },
      replyContext: {
        messageId: 'om_prev',
        author: 'Alice',
        text: 'Can anyone summarize yesterday’s outage?',
      },
      ...overrides,
    };
  }

  it('keeps the legacy personal gate while applying the normalized companion default', () => {
    const im = fakeFeishuIm();
    const config = { agentKind: 'claude-code', defaultModel: 'm', defaultPermissionMode: 'auto' } as const;
    const event = ambientEvent();
    expect(feishuGroupPolicyReader(im, {})('oc_team')).toBeUndefined();
    const personal = buildFeishuAdapter(im, config);
    expect(personal.turnPermissionPolicyFor?.(event)).toMatchObject({ confirmationSurface: 'channel' });
    const personalScope = personal.channelToolScopeFor?.(event);
    if (personalScope?.channel !== 'feishu') throw new Error('expected Feishu scope');
    expect(personalScope.readGroupPolicy?.()).toBeUndefined();
    const companion = { companionBotId: 'bot', connectionId: 'abcdef123456' };
    expect(feishuGroupPolicyReader(im, companion)('oc_team')).toMatchObject(DEFAULT_FEISHU_GROUP_BOT_POLICY);
    expect(buildFeishuAdapter(im, config, companion).turnPermissionPolicyFor?.(event)).toBeUndefined();
    expect(evaluateFeishuGroupPermissionInteraction({ channel: 'feishu', userId: event.senderId, requesterIsOwner: false }))
      .toEqual({ block: false });
  });

  it('returns false on a revoked scope without throwing from a permission check', () => {
    expect(isFeishuGroupScopeCurrent(undefined)).toBe(true);
    expect(isFeishuGroupScopeCurrent({ assertCurrent: () => {} })).toBe(true);
    expect(isFeishuGroupScopeCurrent({ assertCurrent: () => { throw new Error('revoked'); } })).toBe(false);
  });

  it.each(['policy', 'judge'] as const)('skips ambient messages on %s failure without exposing message text', async source => {
    const warn = vi.fn();
    const event = ambientEvent();
    const judge = vi.fn(async () => { throw new Error(event.text); });
    const adapter = buildFeishuAdapterCore(fakeFeishuIm(), {
      agentKind: 'claude-code', defaultModel: 'm', defaultPermissionMode: 'auto',
    }, { ...desktopFeishuAdapterPorts, log: { warn } }, {
      readGroupPolicy: () => {
        if (source === 'policy') throw new Error(event.text);
        return { ...DEFAULT_FEISHU_GROUP_BOT_POLICY, groupActivation: 'always' };
      },
      ambientJudge: judge,
    });
    await expect(adapter.ambientTurnGate?.(event)).resolves.toBe('skip');
    expect(judge).toHaveBeenCalledTimes(source === 'judge' ? 1 : 0);
    expect(warn).toHaveBeenCalledExactlyOnceWith('Feishu ambient decision unavailable');
  });

  it('routes Feishu ambient messages through ambientReplyJudge and skips when verdict is not reply', async () => {
    const judge = vi
      .fn()
      .mockResolvedValueOnce('reply')
      .mockResolvedValueOnce('skip')
      .mockResolvedValueOnce('unknown');

    const adapter = buildFeishuAdapter(
      fakeFeishuIm(),
      {
        agentKind: 'claude-code',
        defaultModel: 'claude-sonnet-4-6',
        defaultPermissionMode: 'auto',
      },
      {
        companionBotId: 'bot-1',
        readGroupPolicy: () => ({
          ...DEFAULT_FEISHU_GROUP_BOT_POLICY,
          groupActivation: 'always',
          systemPrompt: 'Always answer in bullet points.',
        }),
        ambientJudge: judge,
        describeCompanion: async () => ({ name: 'Cindy', description: 'Engineering helper' }),
      },
    );

    expect(await adapter.ambientTurnGate?.(ambientEvent())).toBe('proceed');
    expect(judge).toHaveBeenCalledWith(
      expect.objectContaining({
        botName: 'Cindy',
        botDescription: 'Engineering helper',
        groupContext: expect.stringContaining('Can anyone summarize yesterday’s outage?'),
        speaker: 'Bob',
        text: 'Anyone remember the root cause?',
        replyTo: { author: 'Alice', text: 'Can anyone summarize yesterday’s outage?' },
      }),
    );

    expect(await adapter.ambientTurnGate?.(ambientEvent())).toBe('skip');
    expect(await adapter.ambientTurnGate?.(ambientEvent())).toBe('skip');

    const prepared = await adapter.prepareAgentTurnText?.(ambientEvent({ ambient: false, invoked: true }));
    expect(prepared?.agentText).toContain(ambientEvent().text);
    expect(prepared?.agentText).not.toContain('<group_instructions>');
    expect(prepared?.agentText).not.toContain('Always answer in bullet points.');
  });

  it('skips ambient messages when groupActivation is mention or sender is not trusted', async () => {
    const judge = vi.fn(async () => 'reply' as const);
    let currentPolicy: FeishuGroupBotPolicy = {
      ...DEFAULT_FEISHU_GROUP_BOT_POLICY,
      groupActivation: 'mention',
    };
    const adapter = buildFeishuAdapter(
      fakeFeishuIm(),
      {
        agentKind: 'claude-code',
        defaultModel: 'claude-sonnet-4-6',
        defaultPermissionMode: 'auto',
      },
      {
        readGroupPolicy: () => currentPolicy,
        ambientJudge: judge,
      },
    );

    expect(await adapter.ambientTurnGate?.(ambientEvent())).toBe('skip');
    expect(judge).not.toHaveBeenCalled();

    currentPolicy = {
      ...DEFAULT_FEISHU_GROUP_BOT_POLICY,
      groupActivation: 'always',
      whoCanAsk: 'trusted',
      trustedMemberIds: ['ou_alice'],
    };
    expect(await adapter.ambientTurnGate?.(ambientEvent({ speaker: { id: 'ou_bob', name: 'Bob', isOwner: false } }))).toBe('skip');
    expect(judge).not.toHaveBeenCalled();
  });

  it('applies connection-level Feishu admins globally across all groups, keeps non-admins restricted, isolates runtimes, and revokes globally', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cindy-feishu-admin-'));
    chatSettingsTesting.resetCache();
    try {
      const key = feishuConnectionSettingsKey('conn-admin');
      const savedAdmins = writeFeishuAdminMemberIds(
        key,
        ['ou_admin_alice', 'not_valid_id', 'ou_admin_alice'],
        tmpDir,
      );
      expect(savedAdmins).toEqual(['ou_admin_alice']);
      expect(readFeishuAdminMemberIds(key, tmpDir)).toEqual(['ou_admin_alice']);

      const saved = writeFeishuGroupBotPolicy(
        key,
        'oc_team_room',
        {
          whoCanAsk: 'all',
          guestPermission: 'chat',
        },
        'Ops Group',
        tmpDir,
      );
      expect(saved.adminMemberIds).toEqual(['ou_admin_alice']);
      expect(readFeishuGroupBotPolicy(key, 'oc_team_room', {}, tmpDir).adminMemberIds).toEqual(['ou_admin_alice']);
      expect(readFeishuGroupBotPolicy(key, 'oc_brand_new_group', {}, tmpDir).adminMemberIds).toEqual(['ou_admin_alice']);

      const adminHandoff = resolveFeishuGroupExecutionHandoff({
        chatId: 'oc_team_room',
        senderId: 'ou_admin_alice',
        isOwner: false,
        policy: saved,
      });
      const memberHandoff = resolveFeishuGroupExecutionHandoff({
        chatId: 'oc_team_room',
        senderId: 'ou_regular_bob',
        isOwner: false,
        policy: saved,
      });
      expect(adminHandoff.tier).toBe('same-as-owner');
      expect(adminHandoff.toolAccess).toBe('owner-equivalent');
      expect(memberHandoff.tier).toBe('chat');
      expect(memberHandoff.toolAccess).toBe('no-tools');

      const adminTurn = resolveFeishuGroupTurn({
        policy: saved,
        senderId: 'ou_admin_alice',
        isOwner: false,
        sessionId: 'sess-1',
        taskPermissionMode: 'bypassPermissions',
        projectDir: '/repo',
      });
      const memberTurn = resolveFeishuGroupTurn({
        policy: saved,
        senderId: 'ou_regular_bob',
        isOwner: false,
        sessionId: 'sess-1',
        taskPermissionMode: 'bypassPermissions',
        projectDir: '/repo',
      });
      expect(adminTurn.toolsDisabled).toBe(false);
      expect(adminTurn.readOnlyTools).toBe(false);
      expect(adminTurn.effectivePermissionMode).toBe('bypassPermissions');
      expect(memberTurn.toolsDisabled).toBe(true);
      expect(memberTurn.effectivePermissionMode).toBe('ask');

      const makeRuntime = (respondent: string, turn: ReturnType<typeof resolveFeishuGroupTurn>) => ({
        sessionId: 'sess-1',
        companionId: 'bot-1',
        policy: saved,
        turn,
        scope: {
          channel: 'feishu' as const,
          im: fakeFeishuIm(),
          botId: 'cli_app',
          chatId: 'oc_team_room',
          threadId: '',
          laneUserId: 'g/oc_team_room',
          triggerMessageId: 'om_trigger_1',
          companion: true,
          chatKind: 'group' as const,
          respondent,
          requesterIsOwner: false,
        },
      });
      const fakeSession = { id: 'sess-1', readOnlyTools: false, workDir: '/repo' } as never;
      const adminRt = makeRuntime('ou_admin_alice', adminTurn);
      const memberRt = makeRuntime('ou_regular_bob', memberTurn);
      await createFeishuGroupRuntime(adminRt, async () => {
        noteFeishuGroupRuntimeStarted('sess-1');
        return fakeSession;
      });
      expect(matchesFeishuGroupRuntime(fakeSession, adminRt)).toBe(true);
      expect(matchesFeishuGroupRuntime(fakeSession, memberRt)).toBe(false);

      writeFeishuGroupBotPolicy(key, 'oc_team_room', { summaryEnabled: true }, 'Ops Group', tmpDir);
      writeFeishuAdminMemberIds(key, [], tmpDir);
      const afterRevoke = readFeishuGroupBotPolicy(key, 'oc_team_room', {}, tmpDir);
      expect(afterRevoke.adminMemberIds).toEqual([]);
      expect(readFeishuGroupBotPolicy(key, 'oc_brand_new_group', {}, tmpDir).adminMemberIds).toEqual([]);
      expect(
        resolveFeishuGroupExecutionHandoff({
          chatId: 'oc_team_room',
          senderId: 'ou_admin_alice',
          isOwner: false,
          policy: afterRevoke,
        }).tier,
      ).toBe('chat');
      expect(
        isFeishuGroupMemberAllowed(
          { ...DEFAULT_FEISHU_GROUP_BOT_POLICY, whoCanAsk: 'trusted', trustedMemberIds: [], adminMemberIds: ['ou_admin_alice'] },
          'ou_admin_alice',
          false,
        ),
      ).toBe(true);
    } finally {
      chatSettingsTesting.resetCache();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});
