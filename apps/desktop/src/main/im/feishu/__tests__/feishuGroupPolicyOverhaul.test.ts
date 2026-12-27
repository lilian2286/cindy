import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { FeishuIM, IMMessageEvent } from '@cindy/im';

import {
  DEFAULT_FEISHU_GROUP_BOT_POLICY,
  isBotImGroupChatId,
  normalizeFeishuGroupBotPolicy,
  normalizeFeishuTrustedMemberIds,
  type FeishuGroupBotPolicy,
} from '../../../../shared/botImConnection';
import {
  __testing as chatSettingsTesting,
  feishuConnectionSettingsKey,
  listFeishuGroupBotPolicies,
  readFeishuAppMode,
  readFeishuGroupBotPolicy,
  readPersonalFeishuGroupBotPolicy,
  writeImChatSettings,
  writeFeishuAppMode,
  writeFeishuGroupBotPolicy,
} from '../../shared/chatSettingsStore';
import {
  evaluateFeishuGroupPermissionInteraction,
  formatFeishuGroupFinalReplyText,
} from '../../shared/turnRunner';
import { buildFeishuAdapter, desktopFeishuAdapterPorts } from '../adapter';
import { buildFeishuAdapterCore, feishuGroupPolicyReader } from '../adapterCore';
import { isFeishuGroupScopeCurrent } from '../groupRuntime';
import {
  createFeishuGroupTurnPermissionPolicy,
  isFeishuGroupMemberAllowed,
  isNonStallingFeishuGroupTier,
  resolveFeishuGroupExecutionHandoff,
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
        guestPermission: 'read-only-project',
        allowGuestMemory: true,
        groupActivation: 'always',
        systemPrompt: '  Stay brief  ',
        summaryEnabled: true,
      }),
    ).toEqual({
      whoCanAsk: 'trusted',
      trustedMemberIds: ['ou_a', 'ou_b'],
      guestPermission: 'read-only-project',
      allowGuestMemory: true,
      groupActivation: 'always',
      systemPrompt: 'Stay brief',
      projectDir: null,
      summaryEnabled: true,
    });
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
});
