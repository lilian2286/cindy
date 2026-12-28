import { describe, expect, it } from 'vitest';
import {
  ExecutionPolicyIntegrityError,
  adaptCloudGroupToExecutionSubject,
  adaptExternalImGroupToExecutionSubject,
  adaptPluginImGroupToExecutionSubject,
  adaptImBotToExecutionSubject,
  adaptImHookToExecutionSubject,
  adaptPeerInboxToExecutionSubject,
  adaptPluginImToExecutionSubject,
  adaptProviderShareToExecutionSubject,
  adaptSharedTaskToExecutionSubject,
  assertSealedExecutionSubject,
  createBotLanePermissionEvaluator,
  effectiveBotLanePermissionModeFromPolicy,
  evaluateAutoReviewPolicy,
  evaluateCapabilityPolicy,
  evaluateCredentialBoundary,
  evaluateGroupExecutionPolicy,
  evaluateFeishuGuestReads,
  evaluateGroupToolCall,
  evaluateMessageSourcePolicy,
  evaluateTaskActionPolicy,
  evaluateTurnExecutionPolicy,
  isExternalGroupAdminMember,
  isSealedExecutionSubject,
  normalizeFeishuGuestWiki,
  resolveExternalGroupAccess,
  resolveHostExecutionSubject,
  type ExecutionCapability,
  type ExecutionSubject,
  type ImBotAdapterChannel,
  type SelfZoneOutlet,
} from '../executionPolicy.js';

describe('external group governance', () => {
  it('seals grants independently without mounting the private workspace or enabling raw tools', async () => {
    const binding = { appId: 'cli_demo', chatId: 'oc_room', companionId: 'bot-1' };
    const roots = ['/repo/client', '/repo/server'];
    const adapt = (settings = {}) => adaptExternalImGroupToExecutionSubject({
      senderId: 'ou_member', feishuCompanion: binding, projectDir: '/private',
      settings: { guestPermission: 'read-only-project', ...settings },
    });
    const read = (subject: ExecutionSubject) => evaluateFeishuGuestReads(subject, binding, 'ou_member');
    const local = adapt({ guestProjects: { ...binding, roots } });
    roots.push('/private');
    expect(read(local)?.roots).toEqual(['/repo/client', '/repo/server']);
    expect(Object.isFrozen(read(local)?.roots)).toBe(true);
    expect(read(adapt({ projectDir: '/explicit' }))?.roots).toEqual(['/explicit']);
    expect(read(adapt({ guestWiki: { ...binding, spaces: 'all' } }))).toMatchObject({ roots: [], wiki: { spaces: 'all' } });
    expect(read(adapt())).toBeUndefined();
    expect(read(adapt({ guestProjects: { ...binding, roots: [] }, projectDir: '/previous' }))).toBeUndefined();
    expect(read(adapt({ guestProjects: { ...binding, roots: ['/repo/../private'] } }))).toBeUndefined();
    expect(read(adapt({ guestProjects: { ...binding, roots }, guestPermission: 'chat' }))).toBeUndefined();
    expect(evaluateFeishuGuestReads(local, { ...binding, chatId: 'oc_other' }, 'ou_member')).toBeUndefined();
    expect(evaluateFeishuGuestReads(local, binding, 'ou_else')).toBeUndefined();
    expect(evaluateGroupExecutionPolicy(local)).toMatchObject({ toolsDisabled: true, projectDir: undefined });
    for (const name of ['Read', 'Write', 'Bash', 'memory_read', 'cindy_feishu_bot', 'cindy_group_read']) {
      await expect(evaluateGroupToolCall(local, name, {}, async () => true)).resolves.toBe('deny');
    }
  });

  it('seals the explicit Feishu reference scope without granting tools, memory or writes', () => {
    const spaces = ['123'];
    const guestWiki = { appId: 'cli_bot', companionId: 'companion', chatId: 'oc_team', spaces };
    const settings = { guestPermission: 'read-only-project' as const, guestWiki };
    const input = { senderId: 'ou_member', settings };
    const group = adaptExternalImGroupToExecutionSubject(input);
    spaces.push('456');
    if (group.zone !== 'external') throw new Error('Expected an external participant');
    expect(group.policy.guestWiki?.spaces).toEqual(['123']);
    expect(Object.isFrozen(group.policy.guestWiki)).toBe(true);
    expect(Object.isFrozen(group.policy.guestWiki?.spaces)).toBe(true);
    expect(evaluateGroupExecutionPolicy(group)).toMatchObject({ admitted: true, toolsDisabled: true, allowGuestMemory: false });
    expect(evaluateCapabilityPolicy(group, 'workspaceWrite').verdict).toBe('deny');
    expect(evaluateCapabilityPolicy(group, 'plugins').verdict).toBe('deny');
    for (const other of [
      adaptExternalImGroupToExecutionSubject({ settings }),
      adaptExternalImGroupToExecutionSubject({ ...input, membersPaused: true }),
      adaptExternalImGroupToExecutionSubject({ ...input, settings: { ...settings, whoCanAsk: 'trusted' } }),
      adaptExternalImGroupToExecutionSubject({ ...input, settings: { ...settings, guestPermission: 'chat' } }),
      adaptExternalImGroupToExecutionSubject({ ...input, settings: { ...settings, adminMemberIds: ['ou_member'] } }),
      adaptPluginImGroupToExecutionSubject({ ...input, allowGroupPluginTools: true }),
    ]) {
      expect(other).not.toHaveProperty('policy.guestWiki');
    }
    for (const bad of [true, '*', [], ['123', 'all'], ['123/../123'], [123], Array(51).fill('1')]) {
      expect(normalizeFeishuGuestWiki({ ...guestWiki, spaces: bad })).toBeUndefined();
    }
  });

  it.each(['external-im-group', 'plugin-im-group'] as const)('enforces the same tiers for %s', (surface) => {
    for (const [guestPermission, tier, mode, write] of [
      ['chat', 'chat-only', 'ask', 'deny'],
      ['read-only-project', 'read-only', 'ask', 'deny'],
      ['auto', 'ask-owner', 'auto', 'ask'],
      ['same-as-owner', 'trusted', 'bypassPermissions', 'allow'],
    ] as const) {
      const input = { settings: { guestPermission }, projectDir: '/repo', allowGroupPluginTools: true };
      const subject = surface === 'plugin-im-group'
        ? adaptPluginImGroupToExecutionSubject(input) : adaptExternalImGroupToExecutionSubject(input);
      expect(subject).toMatchObject({ zone: 'external', surface, policy: { tier, admission: 'now' } });
      expect(isSealedExecutionSubject(subject)).toBe(true);
      expect(evaluateTurnExecutionPolicy(subject, { taskPermissionMode: 'bypassPermissions' }).effectivePermissionMode).toBe(mode);
      expect(evaluateTurnExecutionPolicy(subject, { taskPermissionMode: 'plan' }).effectivePermissionMode).toBe('plan');
      expect(evaluateCapabilityPolicy(subject, 'workspaceWrite').verdict).toBe(write);
      for (const key of ['outboundIm', 'memory', 'taskActions', 'crossSession', 'teammateManagement'] as const) {
        expect(evaluateCapabilityPolicy(subject, key).verdict).toBe('deny');
      }
      expect(evaluateGroupExecutionPolicy(subject)).toMatchObject({
        toolsDisabled: guestPermission === 'chat', readOnlyTools: guestPermission === 'read-only-project',
      });
    }
  });

  it('elevates listed adminMemberIds to same-as-owner computer actions while keeping non-admins restricted and preserving super-admin boundaries', async () => {
    const settings = {
      whoCanAsk: 'all' as const,
      guestPermission: 'chat' as const,
      adminMemberIds: ['ou_admin_1'],
      allowGuestMemory: false,
    };

    expect(isExternalGroupAdminMember(settings, 'ou_admin_1')).toBe(true);
    expect(isExternalGroupAdminMember(settings, 'ou_member_2')).toBe(false);
    expect(resolveExternalGroupAccess(settings, 'ou_admin_1', false)).toBe('same-as-owner');
    expect(resolveExternalGroupAccess(settings, 'ou_member_2', false)).toBe('chat');

    const adminSubject = adaptExternalImGroupToExecutionSubject({
      settings,
      senderId: 'ou_admin_1',
      isBoundUser: false,
      projectDir: '/repo',
    });
    expect(adminSubject.zone).toBe('external');
    expect(evaluateGroupExecutionPolicy(adminSubject)).toEqual({
      admitted: true,
      toolsDisabled: false,
      readOnlyTools: false,
      allowGuestMemory: false,
      projectDir: '/repo',
    });
    expect(evaluateTurnExecutionPolicy(adminSubject, { taskPermissionMode: 'bypassPermissions' })).toMatchObject({
      zone: 'external',
      effectivePermissionMode: 'bypassPermissions',
      hardDenyDestructive: false,
      attachTurnPolicy: false,
    });
    expect(evaluateTurnExecutionPolicy(adminSubject, { taskPermissionMode: 'auto' })).toMatchObject({
      zone: 'external',
      effectivePermissionMode: 'auto',
      hardDenyDestructive: false,
      forceConfirmProfile: 'guest-memory-only',
    });
    expect(evaluateCapabilityPolicy(adminSubject, 'workspaceWrite').allowed).toBe(true);
    expect(evaluateCapabilityPolicy(adminSubject, 'teammateManagement').allowed).toBe(false);
    expect(evaluateCapabilityPolicy(adminSubject, 'taskActions').allowed).toBe(false);
    expect(evaluateCapabilityPolicy(adminSubject, 'crossSession').allowed).toBe(false);
    expect(evaluateCapabilityPolicy(adminSubject, 'outboundIm').allowed).toBe(false);
    expect(await evaluateGroupToolCall(adminSubject, 'Bash', { command: 'ls' }, async () => true)).toBe('defer');
    expect(await evaluateGroupToolCall(adminSubject, 'memory_write', { filename: 'MEMORY.md' }, async () => true)).toBe('deny');

    const regularSubject = adaptExternalImGroupToExecutionSubject({
      settings,
      senderId: 'ou_member_2',
      isBoundUser: false,
      projectDir: '/repo',
    });
    expect(evaluateGroupExecutionPolicy(regularSubject)).toEqual({
      admitted: true,
      toolsDisabled: true,
      readOnlyTools: false,
      allowGuestMemory: false,
      projectDir: undefined,
    });
    expect(await evaluateGroupToolCall(regularSubject, 'Bash', { command: 'ls' }, async () => true)).toBe('deny');

    const trustedOnlySettings = {
      whoCanAsk: 'trusted' as const,
      trustedMemberIds: ['ou_trusted_reader'],
      adminMemberIds: ['ou_admin_1'],
      guestPermission: 'read-only-project' as const,
    };
    expect(resolveExternalGroupAccess(trustedOnlySettings, 'ou_admin_1', false)).toBe('same-as-owner');
    expect(resolveExternalGroupAccess(trustedOnlySettings, 'ou_trusted_reader', false)).toBe('read-only-project');
    expect(resolveExternalGroupAccess(trustedOnlySettings, 'ou_stranger', false)).toBeNull();

    const pluginAdmin = adaptPluginImGroupToExecutionSubject({
      settings,
      senderId: 'ou_admin_1',
      isBoundUser: false,
      allowGroupPluginTools: true,
      projectDir: '/repo',
    });
    expect(evaluateGroupExecutionPolicy(pluginAdmin).toolsDisabled).toBe(true);
  });

  it('freezes trusted admission per turn and never upgrades a guest to self', async () => {
    const settings = { whoCanAsk: 'trusted', trustedMemberIds: [' A ', 'b'], guestPermission: 'same-as-owner',
      allowGuestMemory: true } as const;
    for (const senderId of [undefined, null, '', ' ', 'a', 'A1']) {
      const input = { settings, senderId, allowGroupPluginTools: true };
      for (const subject of [adaptPluginImGroupToExecutionSubject(input), adaptExternalImGroupToExecutionSubject(input)]) {
        expect(evaluateGroupExecutionPolicy(subject)).toMatchObject({ admitted: false, toolsDisabled: true, allowGuestMemory: false });
        expect(await evaluateGroupToolCall(subject, 'Read', { path: '.' }, async () => true)).toBe('deny');
      }
    }
    const subject = adaptExternalImGroupToExecutionSubject({ settings, senderId: 'A' });
    expect(subject).toMatchObject({ zone: 'external', policy: { admission: 'now', tier: 'trusted' } });
    expect(() => evaluateGroupExecutionPolicy({ ...subject })).toThrow(ExecutionPolicyIntegrityError);
    expect(adaptExternalImGroupToExecutionSubject({ settings, isBoundUser: true }).zone).toBe('self');
    const plugin = { settings, isBoundUser: true, ownerPaired: true };
    expect(adaptPluginImGroupToExecutionSubject(plugin).zone).toBe('self');
    expect(adaptPluginImGroupToExecutionSubject({ ...plugin, routeKey: `im:plugin:0123456789ab:guest:${'a'.repeat(64)}` }).zone).toBe('external');
    expect(adaptPluginImGroupToExecutionSubject({ ...plugin, ownerPaired: false }).zone).toBe('external');
  });

  it('requires an explicit plugin grant and a configured tier and never falls back to an unbound directory', () => {
    const groupSettings = { guestPermission: 'read-only-project', projectDir: '/project' } as const;
    for (const input of [{}, { groupSettings }, { allowGroupPluginTools: true }]) {
      expect(adaptPluginImToExecutionSubject({ ...input, chatKind: 'group' })).toMatchObject({
        surface: 'plugin-im-group', policy: { tier: 'chat-only', forceConfirmProfile: 'none' },
      });
    }
    const plugin = adaptPluginImToExecutionSubject({ groupSettings, chatKind: 'group', allowGroupPluginTools: true });
    const im = adaptImBotToExecutionSubject({ channel: 'feishu', chatKind: 'group', groupSettings });
    expect(evaluateGroupExecutionPolicy(plugin)).toEqual(evaluateGroupExecutionPolicy(im));
    expect(evaluateGroupExecutionPolicy(plugin).projectDir).toBe('/project');
    const unbound = adaptExternalImGroupToExecutionSubject({
      projectDir: '/private', settings: { ...groupSettings, projectMode: 'none' },
    });
    expect(evaluateGroupExecutionPolicy(unbound)).toMatchObject({ toolsDisabled: true, readOnlyTools: false });
  });

  it('allows only project memory lookups with explicit access, never account memory or mutations', async () => {
    for (const allowGuestMemory of [false, true]) {
      const subject = adaptExternalImGroupToExecutionSubject({
        projectDir: '/repo', settings: { guestPermission: 'read-only-project', allowGuestMemory },
      });
      const check = (name: string, input: unknown) => evaluateGroupToolCall(subject, name, input, async () => true);
      const expected = allowGuestMemory ? 'allow' : 'deny';
      expect(await check('memory_read', { filename: 'project.md', scope: 'project' })).toBe(expected);
      expect(await check('knowledge_search', { query: 'project', scope: 'project' })).toBe(expected);
      expect(await check('mcp__cindy_memory__call_tool', { name: 'memory_search', args: { scope: 'project' } })).toBe(expected);
      expect(await check('memory_read', { filename: '../user.md', scope: 'project' })).toBe('deny');
      expect(await check('memory_read', { filename: 'user.md' })).toBe('deny');
      expect(await check('memory_search', { query: 'all' })).toBe('deny');
      expect(await check('memory_list', { scope: 'project' })).toBe('deny');
      expect(await check('memory_search', { scope: 'user' })).toBe('deny');
      expect(await check('mcp__cindy_memory__call_tool', { name: 'memory_write', args: {} })).toBe('deny');
      expect(await check('mcp__other__call_tool', { name: 'memory_search', args: {} })).toBe('deny');
    }
  });
});

const ALL_SELF_OUTLETS: readonly SelfZoneOutlet[] = [
  'desktop',
  'mobile',
  'remote-control',
  'im-owner',
  'im-hook',
  'plugin-im-owner',
  'companion',
  'scheduler',
  'session-handoff',
  'plugin-task',
  'cloud-group-owner',
];

const ALL_CAPABILITIES: readonly ExecutionCapability[] = [
  'workspaceWrite',
  'memory',
  'taskActions',
  'crossSession',
  'outboundIm',
  'discordPersonal',
  'imessageDirect',
  'teammateManagement',
  'plugins',
];

const PERMISSION_MODES = ['ask', 'auto', 'bypassPermissions', 'plan'] as const;

describe('ExecutionPolicyController integrity and anti-tamper guarantees', () => {
  it('rejects forged, cloned, prototype-inherited, and fake-symbol subjects across all evaluators', () => {
    const validSelf = resolveHostExecutionSubject({
      accountScopeActive: true,
      outlet: 'desktop',
    });
    const fakeSymbol = Symbol('cindy.execution-policy.subject-seal');
    const forgedCandidates: unknown[] = [
      null,
      undefined,
      { zone: 'self', outlet: 'desktop' },
      Object.freeze({ zone: 'self', outlet: 'desktop' }),
      Object.freeze({ [fakeSymbol]: true, zone: 'self', outlet: 'desktop' }),
      { ...validSelf },
      Object.freeze({ ...validSelf }),
      Object.create(validSelf),
    ];

    for (const forged of forgedCandidates) {
      expect(isSealedExecutionSubject(forged)).toBe(false);
      expect(() => assertSealedExecutionSubject(forged as ExecutionSubject)).toThrow(
        ExecutionPolicyIntegrityError,
      );
      expect(() => evaluateTurnExecutionPolicy(forged as ExecutionSubject)).toThrow(
        ExecutionPolicyIntegrityError,
      );
      expect(() => evaluateTaskActionPolicy(forged as ExecutionSubject, {})).toThrow(
        ExecutionPolicyIntegrityError,
      );
      expect(() => evaluateCapabilityPolicy(forged as ExecutionSubject, 'outboundIm')).toThrow(
        ExecutionPolicyIntegrityError,
      );
      expect(() => evaluateAutoReviewPolicy(forged as ExecutionSubject)).toThrow(
        ExecutionPolicyIntegrityError,
      );
      expect(() => evaluateMessageSourcePolicy(forged as ExecutionSubject)).toThrow(
        ExecutionPolicyIntegrityError,
      );
      expect(() =>
        evaluateCredentialBoundary(forged as ExecutionSubject, {
          usesThirdPartySharedProvider: false,
          shareTrusted: false,
        }),
      ).toThrow(ExecutionPolicyIntegrityError);
    }
  });

  it('deeply freezes issued subjects and fails closed when any external or unverified flag is set', () => {
    const selfSubject = resolveHostExecutionSubject({
      accountScopeActive: true,
      outlet: 'companion',
      sessionId: 'sess-1',
      botId: 'bot-1',
    });
    expect(Object.isFrozen(selfSubject)).toBe(true);
    expect(isSealedExecutionSubject(selfSubject)).toBe(true);

    const externalCases = [
      { accountScopeActive: false, outlet: 'desktop' as const },
      { accountScopeActive: true, outlet: 'desktop' as const, sharedTaskGuest: true },
      { accountScopeActive: true, outlet: 'desktop' as const, channelGuest: true },
      { accountScopeActive: true, outlet: 'desktop' as const, channelNonOwner: true },
      { accountScopeActive: true, outlet: 'desktop' as const, peerInboxGuest: true },
      { accountScopeActive: true, outlet: 'desktop' as const, providerShareGuest: true },
      { accountScopeActive: true, outlet: 'desktop' as const, cloudGroupMode: 'chat' as const },
      { accountScopeActive: true, outlet: 'desktop' as const, cloudGroupMode: 'tools' as const },
    ];
    for (const attestation of externalCases) {
      const subject = resolveHostExecutionSubject(attestation);
      expect(subject.zone).toBe('external');
      expect(Object.isFrozen(subject)).toBe(true);
      if (subject.zone === 'external') {
        expect(Object.isFrozen(subject.policy)).toBe(true);
        expect(Object.isFrozen(subject.policy.capabilities)).toBe(true);
      }
    }
  });
});

describe('Self Zone equality across all outlets and permission modes', () => {
  it('never adds turn policy, destructive hard-deny, or capability downgrades on any Self Zone outlet', () => {
    for (const outlet of ALL_SELF_OUTLETS) {
      const subject = resolveHostExecutionSubject({
        accountScopeActive: true,
        outlet,
        sessionId: `session-${outlet}`,
      });
      expect(subject.zone).toBe('self');

      for (const mode of PERMISSION_MODES) {
        const turn = evaluateTurnExecutionPolicy(subject, {
          taskPermissionMode: mode,
          guestCapped: true,
        });
        expect(turn).toEqual({
          zone: 'self',
          effectivePermissionMode: mode,
          attachTurnPolicy: false,
          forceConfirmProfile: 'none',
          hardDenyDestructive: false,
          confirmationSurface: 'desktop',
        });
      }

      for (const capability of ALL_CAPABILITIES) {
        expect(evaluateCapabilityPolicy(subject, capability, { sessionStatus: 'active' })).toEqual({
          allowed: true,
          verdict: 'allow',
          zone: 'self',
        });
      }

      expect(evaluateMessageSourcePolicy(subject)).toEqual({
        ownerVerified: true,
        framing: 'owner-neutral',
      });
      expect(evaluateAutoReviewPolicy(subject)).toEqual({
        allowFastApprove: true,
        allowLocalTierFastApprove: true,
        stripUserIntent: false,
      });
      expect(evaluateAutoReviewPolicy(subject, { leadAuthorizationRevoked: true })).toEqual({
        allowFastApprove: false,
        allowLocalTierFastApprove: true,
        stripUserIntent: false,
      });
      expect(evaluateAutoReviewPolicy(subject, { hasDelegatedTaskScope: true })).toEqual({
        allowFastApprove: false,
        allowLocalTierFastApprove: false,
        stripUserIntent: false,
      });
    }
  });

  it('still blocks deleted sessions and enforces plan mode on Self Zone task actions', () => {
    const subject = resolveHostExecutionSubject({
      accountScopeActive: true,
      outlet: 'companion',
    });
    expect(evaluateCapabilityPolicy(subject, 'outboundIm', { sessionStatus: 'deleted' }).allowed).toBe(false);
    expect(
      evaluateTaskActionPolicy(subject, {
        permission: { permissionMode: 'plan', planModeEnabled: false, isCurrent: () => true },
      }),
    ).toMatchObject({ verdict: 'deny' });
    expect(
      evaluateTaskActionPolicy(subject, {
        permission: { permissionMode: 'auto', planModeEnabled: true, isCurrent: () => true },
      }),
    ).toMatchObject({ verdict: 'deny' });
    expect(
      evaluateTaskActionPolicy(subject, {
        permission: { permissionMode: 'bypassPermissions', planModeEnabled: false, isCurrent: () => true },
      }),
    ).toEqual({ verdict: 'allow-runtime-permissions' });
    expect(
      evaluateTaskActionPolicy(subject, {
        permission: null,
        isReceiptReply: true,
      }),
    ).toEqual({ verdict: 'allow-receipt-route' });
  });
});

describe('External Zone Golden Compatibility Matrix across all 7 legacy adapters', () => {
  const IM_CHANNELS: readonly ImBotAdapterChannel[] = [
    'feishu',
    'telegram',
    'wechat',
    'discord',
    'wecom',
    'dingtalk',
    'imessage',
  ];

  it('maps self-built IM bot owners to Self Zone and guests to channel-compatible External Zone policies', () => {
    for (const channel of IM_CHANNELS) {
      const owner = adaptImBotToExecutionSubject({
        channel,
        isOwner: true,
        chatKind: 'group',
        companion: false,
      });
      expect(owner.zone).toBe('self');
      expect(evaluateTurnExecutionPolicy(owner, { taskPermissionMode: 'auto' })).toMatchObject({
        attachTurnPolicy: false,
        hardDenyDestructive: false,
        forceConfirmProfile: 'none',
      });

      const guest = adaptImBotToExecutionSubject({
        channel,
        isOwner: false,
        chatKind: 'group',
        companion: false,
      });
      expect(guest.zone).toBe('external');
      const turn = evaluateTurnExecutionPolicy(guest, { taskPermissionMode: 'auto' });
      expect(turn.attachTurnPolicy).toBe(true);
      expect(turn.hardDenyDestructive).toBe(true);
      expect(turn.forceConfirmProfile).toBe(
        channel === 'feishu' ? 'guest-mutating' : 'guest-destructive',
      );
      expect(turn.confirmationSurface).toBe(channel === 'imessage' ? 'desktop' : 'channel');
      expect(evaluateCapabilityPolicy(guest, 'taskActions').allowed).toBe(false);
      expect(evaluateCapabilityPolicy(guest, 'outboundIm').allowed).toBe(false);
    }

    const wechatUnknownDm = adaptImBotToExecutionSubject({
      channel: 'wechat',
      chatKind: 'direct',
    });
    expect(evaluateTurnExecutionPolicy(wechatUnknownDm, { taskPermissionMode: 'auto' })).toMatchObject({
      attachTurnPolicy: true,
      forceConfirmProfile: 'destructive',
      autoReviewContext: { requesterAuthority: 'unknown', source: 'direct' },
    });
  });

  it('preserves official IM hook, cloud group route_key, peer inbox, plugin IM, shared task, and provider share adapters', () => {
    expect(adaptImHookToExecutionSubject({ authenticatedOwner: true }).zone).toBe('self');
    expect(adaptImHookToExecutionSubject({ authenticatedOwner: false }).zone).toBe('external');

    const groupOwner = adaptCloudGroupToExecutionSubject({
      routeKey: 'group:11111111-1111-1111-1111-111111111111:access:owner:1',
    });
    expect(groupOwner.zone).toBe('self');
    const groupRo = adaptCloudGroupToExecutionSubject({
      routeKey: 'group:11111111-1111-1111-1111-111111111111:access:tools:2:policy:ro',
    });
    expect(evaluateTurnExecutionPolicy(groupRo, { taskPermissionMode: 'bypassPermissions' }).effectivePermissionMode).toBe('ask');
    expect(
      effectiveBotLanePermissionModeFromPolicy(
        'bypassPermissions',
        'group',
        'group:11111111-1111-1111-1111-111111111111:access:tools:2:policy:auto',
      ),
    ).toBe('auto');
    expect(
      effectiveBotLanePermissionModeFromPolicy(
        'bypassPermissions',
        'group',
        'group:11111111-1111-1111-1111-111111111111:access:tools:2:policy:full',
      ),
    ).toBe('bypassPermissions');

    const peerInbox = adaptPeerInboxToExecutionSubject({ arrival: 'scheduled' });
    expect(peerInbox.zone).toBe('external');
    expect(evaluateTurnExecutionPolicy(peerInbox, { taskPermissionMode: 'bypassPermissions' })).toMatchObject({
      effectivePermissionMode: 'auto',
      attachTurnPolicy: true,
      forceConfirmProfile: 'guest-destructive',
      hardDenyDestructive: true,
      confirmationSurface: 'desktop',
    });

    const pluginHash = 'a'.repeat(64);
    const pluginOwner = adaptPluginImToExecutionSubject({
      routeKey: `im:plugin:abcdef123456:owner:${pluginHash}`,
      ownerPaired: true,
      senderIsOwner: true,
    });
    expect(pluginOwner.zone).toBe('self');
    const pluginGuest = adaptPluginImToExecutionSubject({
      routeKey: `im:plugin:abcdef123456:guest:${pluginHash}`,
      ownerPaired: true,
      senderIsOwner: false,
      allowGroupPluginTools: false,
    });
    expect(pluginGuest.zone).toBe('external');
    expect(evaluateCapabilityPolicy(pluginGuest, 'plugins').allowed).toBe(false);
    expect(
      effectiveBotLanePermissionModeFromPolicy(
        'bypassPermissions',
        'channel',
        `im:plugin:abcdef123456:guest:${pluginHash}`,
      ),
    ).toBe('ask');
    expect(
      effectiveBotLanePermissionModeFromPolicy(
        'bypassPermissions',
        'channel',
        `im:plugin:abcdef123456:owner:${pluginHash}:auto`,
      ),
    ).toBe('auto');

    const sharedGuest = adaptSharedTaskToExecutionSubject({ isSharedGuestTurn: true });
    expect(sharedGuest.zone).toBe('external');
    expect(evaluateTurnExecutionPolicy(sharedGuest, { taskPermissionMode: 'bypassPermissions' })).toMatchObject({
      effectivePermissionMode: 'auto',
      forceConfirmProfile: 'guest-memory-only',
      hardDenyDestructive: false,
    });
    expect(evaluateTaskActionPolicy(sharedGuest, {})).toMatchObject({ verdict: 'deny' });

    const remoteOwner = adaptProviderShareToExecutionSubject({ isGuest: false });
    const shareGuest = adaptProviderShareToExecutionSubject({ isGuest: true });
    expect(remoteOwner.zone).toBe('self');
    expect(shareGuest.zone).toBe('external');
    expect(
      evaluateCredentialBoundary(remoteOwner, {
        usesThirdPartySharedProvider: false,
        shareTrusted: false,
      }),
    ).toEqual({ confirmCredentials: false, reason: 'self-zone' });
    expect(
      evaluateCredentialBoundary(remoteOwner, {
        usesThirdPartySharedProvider: true,
        shareTrusted: false,
      }),
    ).toEqual({ confirmCredentials: true, reason: 'untrusted-third-party-provider' });
    expect(
      evaluateCredentialBoundary(remoteOwner, {
        usesThirdPartySharedProvider: true,
        shareTrusted: true,
      }),
    ).toEqual({ confirmCredentials: false, reason: 'trusted-share' });
  });

  it('limits guest delegation to the helper send action without granting general task access', () => {
    const facts = {
      accountScopeActive: false, outlet: 'session-handoff' as const,
      sharedTaskGuest: true, sharedTaskGuestDelegation: true,
    };
    const guest = resolveHostExecutionSubject(facts);
    const action = { server: 'cindy_helper', tool: 'send_to_session' };
    const permission = { permissionMode: 'auto', planModeEnabled: false, isCurrent: () => true };
    expect(guest.zone).toBe('external');
    expect(evaluateCapabilityPolicy(guest, 'taskActions').allowed).toBe(false);
    expect(evaluateCapabilityPolicy(guest, 'outboundIm').allowed).toBe(false);
    expect(evaluateTaskActionPolicy(guest, { action, permission }).verdict).toBe('allow-runtime-permissions');
    expect(evaluateTaskActionPolicy(guest, {
      action, permission: { ...permission, planModeEnabled: true },
      ownerDirectInput: true, isReceiptReply: true, isActiveOrcaTeam: true, isScheduledOrigin: true,
    }).verdict).toBe('deny');
    for (const other of [undefined, { ...action, server: 'cindy_orca' }, { ...action, tool: 'steer_session' }]) {
      expect(evaluateTaskActionPolicy(guest, { action: other, permission }).verdict).toBe('deny');
    }
    for (const override of [
      { sharedTaskGuestDelegation: false }, { sharedTaskGuest: false }, { channelNonOwner: true },
      { peerInboxGuest: true }, { providerShareGuest: true }, { cloudGroupMode: 'tools' as const },
      { botLinkRole: 'group', botRouteKey: 'group:unknown:guest' },
    ]) {
      const restricted = resolveHostExecutionSubject({ ...facts, ...override });
      expect(evaluateTaskActionPolicy(restricted, { action, permission }).verdict).toBe('deny');
    }
  });

  it('denies task actions in the shared-task context without attributing the refusal to automatic turns', () => {
    const permission = {
      permissionMode: 'bypassPermissions',
      planModeEnabled: false,
      isCurrent: () => true,
    };
    const sharedGuest = adaptSharedTaskToExecutionSubject({ isSharedGuestTurn: true });
    const sharedVerdict = evaluateTaskActionPolicy(sharedGuest, { permission });
    expect(sharedVerdict.verdict).toBe('deny');
    if (sharedVerdict.verdict !== 'deny') throw new Error('expected shared-task denial');
    expect(sharedVerdict.reason).not.toMatch(/automatic/i);
    expect(sharedVerdict.reason).toMatch(/shared-task context/);
    expect(sharedVerdict.reason).toMatch(/owner/);
    expect(sharedVerdict.reason).toMatch(/personal task/);

    const otherGuest = adaptPeerInboxToExecutionSubject({});
    expect(evaluateTaskActionPolicy(otherGuest, { permission })).toEqual({
      verdict: 'deny',
      reason: 'External surface "peer-inbox" is not allowed to perform task actions.',
    });
  });

  it('enforces fail-closed botLinkRole and botRouteKey attestation in resolveHostExecutionSubject', () => {
    const pluginHash = 'b'.repeat(64);
    expect(
      resolveHostExecutionSubject({
        accountScopeActive: true,
        outlet: 'companion',
        botId: 'bot-1',
        botLinkRole: 'group',
        botRouteKey: 'group:g1:access:owner:2:thread:t1',
      }),
    ).toMatchObject({ zone: 'self', outlet: 'companion' });

    for (const guestRouteKey of [
      'group:g1:access:chat:1',
      'group:g1:access:tools:1:policy:ro',
      'group:g1:access:tools:1:mask:u1:policy:ro',
      'group:g1:access:tools:2:mask:u1:policy:auto:talk:m1',
      'group:g1:access:tools:2:policy:full:plan:p1',
      'group:g1:unknown',
      '',
    ]) {
      const subject = resolveHostExecutionSubject({
        accountScopeActive: true,
        outlet: 'companion',
        botId: 'bot-1',
        botLinkRole: 'group',
        botRouteKey: guestRouteKey,
      });
      expect(subject.zone).toBe('external');
      expect(evaluateCapabilityPolicy(subject, 'outboundIm').allowed).toBe(false);
      expect(evaluateCapabilityPolicy(subject, 'discordPersonal').allowed).toBe(false);
      expect(evaluateCapabilityPolicy(subject, 'taskActions').allowed).toBe(false);
    }

    expect(
      resolveHostExecutionSubject({
        accountScopeActive: true,
        outlet: 'companion',
        botId: 'bot-1',
        botLinkRole: 'group',
        botRouteKey: null,
      }),
    ).toMatchObject({ zone: 'self', outlet: 'companion' });

    expect(
      resolveHostExecutionSubject({
        accountScopeActive: true,
        outlet: 'companion',
        botId: 'bot-1',
        botLinkRole: 'channel',
        botRouteKey: `im:plugin:abcdef123456:owner:${pluginHash}`,
      }),
    ).toMatchObject({ zone: 'self', outlet: 'companion' });

    for (const guestPluginRouteKey of [
      `im:plugin:abcdef123456:guest:${pluginHash}`,
      `im:plugin:abcdef123456:guest:${pluginHash}:ask`,
      'im:plugin:malformed',
    ]) {
      const subject = resolveHostExecutionSubject({
        accountScopeActive: true,
        outlet: 'companion',
        botId: 'bot-1',
        botLinkRole: 'channel',
        botRouteKey: guestPluginRouteKey,
      });
      expect(subject.zone).toBe('external');
      expect(evaluateCapabilityPolicy(subject, 'outboundIm').allowed).toBe(false);
      expect(evaluateCapabilityPolicy(subject, 'discordPersonal').allowed).toBe(false);
      expect(evaluateCapabilityPolicy(subject, 'taskActions').allowed).toBe(false);
    }
  });

  it('parses combined mask and policy Cloud Group route keys and preserves Plugin IM owner lane caps', () => {
    expect(
      effectiveBotLanePermissionModeFromPolicy(
        'bypassPermissions',
        'group',
        'group:g1:access:tools:1:mask:owner1:policy:ro',
      ),
    ).toBe('ask');
    expect(
      effectiveBotLanePermissionModeFromPolicy(
        undefined,
        'group',
        'group:g1:access:tools:1:policy:ro:thread:t1',
      ),
    ).toBe('ask');
    expect(
      effectiveBotLanePermissionModeFromPolicy(
        'plan',
        'group',
        'group:g1:access:tools:1:policy:ro',
      ),
    ).toBe('plan');
    expect(
      effectiveBotLanePermissionModeFromPolicy(
        'bypassPermissions',
        'group',
        'group:g1:access:tools:3:mask:owner1:policy:auto:talk:m9',
      ),
    ).toBe('auto');
    expect(
      effectiveBotLanePermissionModeFromPolicy(
        'bypassPermissions',
        'group',
        'group:g1:access:tools:3:mask:owner1:policy:full:personal-digest',
      ),
    ).toBe('bypassPermissions');

    const pluginHash = 'c'.repeat(64);
    const ownerAutoLane = adaptPluginImToExecutionSubject({
      routeKey: `im:plugin:abcdef123456:owner:${pluginHash}:auto`,
      ownerPaired: true,
      senderIsOwner: true,
    });
    expect(ownerAutoLane.zone).toBe('self');
    expect(
      evaluateTurnExecutionPolicy(ownerAutoLane, { taskPermissionMode: 'bypassPermissions' }),
    ).toMatchObject({
      zone: 'self',
      effectivePermissionMode: 'auto',
      attachTurnPolicy: false,
      hardDenyDestructive: false,
    });

    const ownerAskLane = adaptPluginImToExecutionSubject({
      routeKey: `im:plugin:abcdef123456:owner:${pluginHash}:ask`,
      ownerPaired: true,
      senderIsOwner: true,
    });
    expect(
      evaluateTurnExecutionPolicy(ownerAskLane, { taskPermissionMode: 'auto' }),
    ).toMatchObject({
      zone: 'self',
      effectivePermissionMode: 'ask',
      attachTurnPolicy: false,
      hardDenyDestructive: false,
    });
  });

  it('recomputes fresh policy verdicts cleanly across settings transitions with zero stale leakage', () => {
    const pluginHash = 'd'.repeat(64);
    const ownerKey = `im:plugin:abcdef123456:owner:${pluginHash}`;
    expect(
      adaptPluginImToExecutionSubject({ routeKey: ownerKey, ownerPaired: true, senderIsOwner: true }).zone,
    ).toBe('self');
    expect(
      adaptPluginImToExecutionSubject({ routeKey: ownerKey, ownerPaired: false, senderIsOwner: true }).zone,
    ).toBe('external');
    expect(
      adaptPluginImToExecutionSubject({ routeKey: ownerKey, ownerPaired: true, senderIsOwner: false }).zone,
    ).toBe('external');

    const groupGuestDenied = adaptPluginImToExecutionSubject({
      routeKey: `im:plugin:abcdef123456:guest:${pluginHash}`,
      ownerPaired: true,
      senderIsOwner: false,
      allowGroupPluginTools: false,
    });
    const groupGuestAllowed = adaptPluginImToExecutionSubject({
      routeKey: `im:plugin:abcdef123456:guest:${pluginHash}`,
      ownerPaired: true,
      senderIsOwner: false,
      allowGroupPluginTools: true,
    });
    expect(evaluateCapabilityPolicy(groupGuestDenied, 'plugins').allowed).toBe(false);
    expect(evaluateCapabilityPolicy(groupGuestAllowed, 'plugins').allowed).toBe(true);

    const groupOwner = adaptCloudGroupToExecutionSubject({ mode: 'owner' });
    const groupToolsAuto = adaptCloudGroupToExecutionSubject({ mode: 'tools', guestPolicy: 'auto' });
    const groupToolsRo = adaptCloudGroupToExecutionSubject({ mode: 'tools', guestPolicy: 'ro' });
    const groupChat = adaptCloudGroupToExecutionSubject({ mode: 'chat' });
    expect(groupOwner.zone).toBe('self');
    expect(evaluateTurnExecutionPolicy(groupToolsAuto, { taskPermissionMode: 'bypassPermissions' }).effectivePermissionMode).toBe('auto');
    expect(evaluateTurnExecutionPolicy(groupToolsRo, { taskPermissionMode: 'bypassPermissions' }).effectivePermissionMode).toBe('ask');
    expect(evaluateCapabilityPolicy(groupChat, 'workspaceWrite').allowed).toBe(false);

    const peerNow = adaptPeerInboxToExecutionSubject({ arrival: 'now' });
    const peerAsk = adaptPeerInboxToExecutionSubject({ arrival: 'ask' });
    const peerScheduled = adaptPeerInboxToExecutionSubject({ arrival: 'scheduled' });
    expect(peerNow.zone === 'external' && peerNow.policy.admission).toBe('now');
    expect(peerAsk.zone === 'external' && peerAsk.policy.admission).toBe('ask');
    expect(peerScheduled.zone === 'external' && peerScheduled.policy.admission).toBe('scheduled');
  });

  it('preserves Self Zone for local-only group routes while failing closed on unknown group routes', () => {
    for (const localRoute of ['group:g1', 'group:g1:plan:p1']) {
      const ownerLocal = resolveHostExecutionSubject({
        accountScopeActive: true,
        outlet: 'companion',
        botId: 'bot-1',
        botLinkRole: 'group',
        botRouteKey: localRoute,
      });
      expect(ownerLocal.zone).toBe('self');

      const unscopedLocal = resolveHostExecutionSubject({
        accountScopeActive: false,
        outlet: 'companion',
        botId: 'bot-1',
        botLinkRole: 'group',
        botRouteKey: localRoute,
      });
      expect(unscopedLocal.zone).toBe('external');
    }

    for (const unknownRoute of ['group:g1:access:bogus:1', 'group:g1:unknown', 'group:g1:plan:', 'group:', '']) {
      const subject = resolveHostExecutionSubject({
        accountScopeActive: true,
        outlet: 'companion',
        botId: 'bot-1',
        botLinkRole: 'group',
        botRouteKey: unknownRoute,
      });
      expect(subject.zone, unknownRoute).toBe('external');
    }
  });

  it('keeps createBotLanePermissionEvaluator self-contained for isolated worker evaluation', () => {
    const source = createBotLanePermissionEvaluator.toString();
    expect(source).not.toMatch(/__vite_ssr_import_|import_/);

    const instantiate = new Function(
      'const __name = (fn, name) => Object.defineProperty(fn, "name", { configurable: true, value: name });\n'
      + `return (${source})();`,
    ) as () => ReturnType<typeof createBotLanePermissionEvaluator>;
    const isolated = instantiate();

    const pluginHash = 'd'.repeat(64);
    const cases: Array<[string | undefined, string, string | null | undefined]> = [
      ['bypassPermissions', 'group', 'group:g1:access:tools:1:policy:ro'],
      ['plan', 'group', 'group:g1:access:tools:1:policy:ro'],
      [undefined, 'group', 'group:g1:access:tools:1:policy:ro:thread:t1'],
      ['bypassPermissions', 'group', 'group:g1:access:tools:1:mask:owner1:policy:ro'],
      ['bypassPermissions', 'group', 'group:g1:access:tools:2:mask:owner1:policy:auto:talk:m1'],
      ['acceptEdits', 'group', 'group:g1:access:tools:2:policy:auto'],
      ['default', 'group', 'group:g1:access:tools:2:policy:auto'],
      ['bypassPermissions', 'group', 'group:g1:access:tools:2:mask:owner1:policy:full:personal-digest'],
      ['bypassPermissions', 'channel', `im:plugin:abcdef123456:guest:${pluginHash}`],
      ['bypassPermissions', 'channel', `im:plugin:abcdef123456:owner:${pluginHash}:ask`],
      ['bypassPermissions', 'channel', `im:plugin:abcdef123456:owner:${pluginHash}:auto`],
      ['ask', 'channel', `im:plugin:abcdef123456:owner:${pluginHash}:auto`],
      ['bypassPermissions', 'channel', `im:plugin:abcdef123456:owner:${pluginHash}`],
      ['bypassPermissions', 'channel', 'im:plugin:malformed'],
    ];

    for (const [baseMode, role, routeKey] of cases) {
      expect(isolated.effectiveBotLanePermissionModeFromPolicy(baseMode, role, routeKey)).toBe(
        effectiveBotLanePermissionModeFromPolicy(baseMode, role, routeKey),
      );
    }
  });
});
