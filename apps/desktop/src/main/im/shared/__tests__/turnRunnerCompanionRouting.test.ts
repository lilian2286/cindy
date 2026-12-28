import { noteFeishuGroupRuntimeStarted, readChannelGroupPolicy } from '../../feishu/groupRuntime.js';
import { MAIN_OWNED_SEND_CONTEXT } from '@cindy/maker-core';
import { DEFAULT_FEISHU_GROUP_BOT_POLICY, type FeishuGroupBotPolicy } from '../../../../shared/botImConnection.js';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { setMainLocale } from '../../../i18n.desktop';
import { acceptSessionRuntimeMutation, captureSessionRuntimeControlOwnerEpoch, clearSessionRuntimeControlState,
  getSessionRuntimeControlSnapshot, remapSessionRuntimeProvider } from '../../../maker-ipc/sessionRuntimeControl';
import { createBotModelRouteReconciler } from '../../../maker-ipc/botModelRouteReconciler';
import { createChannelModelGroupOverloadFallback } from '../../../maker-ipc/channelModelGroupFallback';
afterEach(() => clearSessionRuntimeControlState('mimi-main'));

import type { AgentEvent, MakerEvent, Session, SessionSendResult, TurnPermissionPolicy } from '@cindy/maker-core';
import { formatSubscriptionResetTime } from '@cindy/maker-shared/error-redaction';
import { createHash } from 'node:crypto';
import { mkdir, mkdtemp, realpath, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import * as ownerStorage from '../../../appSessionState.js';
import { isIMessageSteeringEnabled } from '../../imessage/steering';
import { findImQuestionReply } from '../questionPresentation';
import { getActiveInteractionRoute } from '../../../maker-ipc/interactionRouter';
import { awaitBotPermissionDispatch, withBotPermissionChangeForBot } from '../../../maker-ipc/botPermissionDispatch';
import { readChannelToolScope, type IMessageToolScope } from '../channelToolScope';
import { createGroupDispatch, type ChannelIM, type IMMessageEvent } from '@cindy/im';
import { createMessageHandler } from '../messageHandler';

const mocks = vi.hoisted(() => ({
  noteSharedChannelSession: vi.fn(),
  permissionOwner: null as { client: { query(sql: string, params: unknown[]): Promise<object[]> } } | null,
  logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
  im: {
    reactToMessage: vi.fn(),
    allowsAutomaticReactions: vi.fn(() => true),
    removeMessageReaction: vi.fn(),
    sendText: vi.fn(),
    sendMarkdownText: vi.fn(),
    sendFile: vi.fn(async () => ({ ok: true, messageId: 'file' })),
    startStreamingText: vi.fn(),
    patchMarkdownCard: vi.fn(),
    sendInteractiveCard: vi.fn(),
    updateInteractiveCard: vi.fn(),
  },
  getMaker: vi.fn(),
  listProviders: vi.fn(),
  readXdGatewayApiKey: vi.fn(),
  bindingGet: vi.fn(),
  bindingDetach: vi.fn(),
  touchUserSent: vi.fn(),
  persistUserMessage: vi.fn(),
  wireSessionToIpcExternal: vi.fn(),
  takePendingInteractionsForSession: vi.fn(() => []),
  noteSilentStopUserSend: vi.fn(),
  stopSessionTurnExplicitly: vi.fn(async (sessionId: string): Promise<void> => {
    await (mocks.getMaker() as { getSession(id: string): { abort(): Promise<void> } | undefined })
      .getSession(sessionId)
      ?.abort();
  }),
  onSilentStopSettled: vi.fn(() => vi.fn()),
  rejectAllPending: vi.fn(() => []),
  dbSelect: vi.fn(),
  readRemotePluginEngines: vi.fn(),
  listPluginEngineViews: vi.fn(),
  listPluginEngineViewsForAdmission: vi.fn(),
}));

vi.mock('../../../remote-agent/controller/deviceCatalog.desktop.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../../remote-agent/controller/deviceCatalog.desktop.js')>()),
  readRemotePluginEngines: mocks.readRemotePluginEngines,
}));
vi.mock('../../../maker-ipc/pluginEnginesIpc', () => ({
  listPluginEngineViews: mocks.listPluginEngineViews,
  listPluginEngineViewsForAdmission: mocks.listPluginEngineViewsForAdmission,
}));
vi.mock('../../../logger', () => ({ createLogger: () => mocks.logger }));
vi.mock('../../../maker-host', () => ({ getMaker: mocks.getMaker }));
vi.mock('../../../maker-host/createDesktopProviderService', () => ({
  getDesktopProviderService: () => ({ listProviders: mocks.listProviders }),
}));
vi.mock('../../../localDb/client/current', () => ({
  getCurrentDbClientSnapshot: () => mocks.permissionOwner,
  getDbClient: vi.fn(() => ({ drizzle: { select: mocks.dbSelect, update: vi.fn() } })),
}));
vi.mock('../../../localDb/schema', () => ({ sessions: {} }));
vi.mock('../sessionRepo', () => ({
  touchUserSent: mocks.touchUserSent,
  toCoreEngineKind: (kind: string) => (kind === 'acp' ? 'acp' : kind === 'codex' ? 'codex' : 'claude-code'),
}));
vi.mock('../../messagePersistence', () => ({ persistUserMessage: mocks.persistUserMessage }));
vi.mock('../../binding', () => ({
  bindingStore: { get: mocks.bindingGet, detach: mocks.bindingDetach },
}));
vi.mock('../../../maker-ipc/register', () => ({
  wireSessionToIpcExternal: mocks.wireSessionToIpcExternal,
  takePendingInteractionsForSession: mocks.takePendingInteractionsForSession,
  noteSilentStopUserSend: mocks.noteSilentStopUserSend,
  stopSessionTurnExplicitly: mocks.stopSessionTurnExplicitly,
  onSilentStopSettled: mocks.onSilentStopSettled,
  beginTurnChangeSetAtDispatch: vi.fn(async () => undefined),
}));
vi.mock('../pendingInteractions', () => ({
  registerPending: vi.fn(),
  registerPendingExternal: vi.fn(),
  rejectAllPending: mocks.rejectAllPending,
}));
vi.mock('../apiKey', () => ({ readXdGatewayApiKey: mocks.readXdGatewayApiKey }));
vi.mock('../channelSessionLanes', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../channelSessionLanes')>()),
  noteSharedChannelSession: mocks.noteSharedChannelSession,
}));

import * as control from '../../../maker-ipc/register';
import { getMaker } from '../../../maker-host';
import { readXdGatewayApiKey } from '../apiKey';
import { persistUserMessage } from '../../messagePersistence';
import { bindImRuntimeFixture } from '../../__tests__/bindImRuntimeFixture';

bindImRuntimeFixture({
  maker: getMaker,
  createSession: options => getMaker().createSession(options),
  sessionControl: control,
  listProviders: mocks.listProviders,
  persistUserMessage,
  readGatewayKey: readXdGatewayApiKey,
  pendingHandoff: { peek: async () => null, consume: () => undefined },
  listPluginEngineViews: mocks.listPluginEngineViews as never,
  listPluginEngineViewsForAdmission: mocks.listPluginEngineViewsForAdmission as never,
  readRemotePluginEngines: mocks.readRemotePluginEngines,
});

import { createTurnRunner, type ImTurnRunner } from '../turnRunner';
import type { ImCardBuilders } from '../cardBuilders';
import type { ImSessionRepo, ImSessionRow } from '../sessionRepo';
import type { ImChannelAdapter } from '../types';
import type { ImCompanionRouteDeps } from '../imBotBindingRoute';
import { ui as telegramUi } from '../../telegram/uiText';

interface SessionHarness {
  session: Session;
  send: ReturnType<typeof vi.fn>;
  emit(event: AgentEvent): void;
}

function makeSessionHarness(sessionId: string): SessionHarness {
  const listeners: Array<(event: AgentEvent) => void> = [];
  const send = vi.fn(
    async (
      _message: Parameters<Session['send']>[0],
      opts?: Parameters<Session['send']>[1],
    ): Promise<SessionSendResult> => {
      await opts?.onAccepted?.();
      return { accepted: true } as SessionSendResult;
    },
  );
  const session = {
    id: sessionId,
    workDir: '/tmp/wd',
    agentKind: 'claude-code',
    instanceId: `${sessionId}-instance`,
    abort: vi.fn(async () => undefined),
    send,
    isTurnRunning: vi.fn(() => false),
    getStatus: vi.fn(() => 'active'),
    hasStartedClosing: vi.fn(() => false),
    onEvent(listener: (event: AgentEvent) => void) {
      listeners.push(listener);
      return () => {
        const index = listeners.indexOf(listener);
        if (index >= 0) listeners.splice(index, 1);
      };
    },
    setInteractionListener: vi.fn(),
    acquireTurnLease: vi.fn(() => () => undefined),
    close: vi.fn(async () => undefined),
  } as unknown as Session;
  return {
    session,
    send,
    emit(event: AgentEvent) {
      for (const l of [...listeners]) l(event);
    },
  };
}

const harnesses = new Map<string, SessionHarness>();
const createSessionArgs: Array<Record<string, unknown>> = [];

function rowFor(id: string, overrides: Partial<ImSessionRow> = {}): ImSessionRow {
  return {
    id,
    agentKind: 'claude-code',
    workingDir: '/tmp/wd',
    model: 'claude-opus-4-7',
    effort: 'xhigh',
    permissionMode: 'auto',
    fastMode: false,
    sdkSessionId: null,
    providerId: null,
    ...overrides,
  };
}

const legacyRows = new Map<string, ImSessionRow>();
const botRows = new Map<string, ImSessionRow>();
const legacyIdFor = (bot: string, user: string) => `telegram_${bot}_${user.replace(/\//g, '-')}`;

const fakeRepo: ImSessionRepo = {
  sessionIdFor: legacyIdFor,
  peekSession: async () => null,
  peekSessionById: vi.fn(async (id: string) => botRows.get(id) ?? legacyRows.get(id) ?? null),
  findActiveSession: vi.fn(async (bot: string, user: string) => legacyRows.get(legacyIdFor(bot, user)) ?? null),
  prepareNewSession: vi.fn(async (bot: string, user: string) => rowFor(legacyIdFor(bot, user))),
  createSession: vi.fn(async (bot: string, user: string) => {
    const row = rowFor(legacyIdFor(bot, user));
    legacyRows.set(row.id, row);
    return row;
  }),
  getDefaultEffortFor: () => 'high',
};

const fakeCards = {} as unknown as ImCardBuilders;

const fakeAdapter: ImChannelAdapter = {
  channel: 'telegram',
  im: mocks.im as unknown as ChannelIM,
  output: { kind: 'rich-card', im: mocks.im as unknown as ChannelIM },
  config: { agentKind: 'claude-code', defaultModel: 'claude-opus-4-7', defaultPermissionMode: 'auto' },
  ui: telegramUi,
  sessions: {
    source: 'telegram',
    sessionIdFor: legacyIdFor,
    createTaskOnNew: true,
    defaultTitle: (userId) => (userId.startsWith('g/') ? `[TG·群] ${userId.slice(-6)}` : `[TG·DM] ${userId.slice(-6)}`),
    workspaceKind: 'dialogue',
    ensureWorkingDir: () => '/tmp/wd',
    extraInsertColumns: () => ({}),
  },
  processingEmoji: '👀',
  buildVendorOptions: (userId) => ({ telegramChatId: userId, source: 'telegram' }),
  companionLane: (userId) => {
    if (!userId.startsWith('g/')) return { kind: 'owner-dm' };
    const [chatId, threadId = ''] = userId.slice(2).split('/');
    return { kind: 'group', chatId: chatId!, threadId };
  },
};

const BOT_CONTEXT = '777';
const OWNER = '4242';

let binding: string | null;
let companion: {
  readBinding: ReturnType<typeof vi.fn>;
  resolveSession: ReturnType<typeof vi.fn>;
  archiveLane: ReturnType<typeof vi.fn>;
  prepareSend: ReturnType<typeof vi.fn>;
};
let acquirePendingAgentSwitch: ReturnType<typeof vi.fn>;
let previewSwitchTarget: ReturnType<typeof vi.fn>;
let runner: ImTurnRunner;

function streamingHandleStub() {
  return {
    messageId: 'm-1',
    append: vi.fn(),
    replace: vi.fn(),
    finalize: vi.fn(async (): Promise<void> => undefined),
    addExtraImageAbsPath: vi.fn(),
    close: vi.fn(),
  };
}

beforeEach(() => {
  mocks.permissionOwner = null;
  vi.clearAllMocks();
  harnesses.clear();
  legacyRows.clear();
  botRows.clear();
  createSessionArgs.length = 0;
  binding = 'bot-mimi';
  botRows.set('mimi-main', rowFor('mimi-main', { model: 'bot-model', permissionMode: 'ask' }));
  mocks.readXdGatewayApiKey.mockReturnValue('sk-test');
  mocks.listProviders.mockResolvedValue([
    {
      id: 'xd',
      name: 'XD',
      source: 'builtin',
      connected: true,
      agents: ['claude-code'],
      models: { 'claude-code': [{ id: 'claude-opus-4-7' }, { id: 'bot-model' }] },
      routing: { 'claude-code': { upstream: 'https://gateway.example', authStrategy: 'gateway-key' } },
    },
  ]);
  mocks.bindingGet.mockReturnValue(null);
  mocks.im.reactToMessage.mockResolvedValue('👀');
  mocks.im.removeMessageReaction.mockResolvedValue(undefined);
  mocks.im.sendText.mockResolvedValue({ messageId: 'm' });
  mocks.im.sendMarkdownText.mockResolvedValue({ messageId: 'm' });
  mocks.im.startStreamingText.mockResolvedValue(streamingHandleStub());
  mocks.persistUserMessage.mockResolvedValue({ clientId: 'client-1' });
  mocks.dbSelect.mockImplementation(() => ({
    from: () => ({
      where: () => ({
        limit: async () => [],
      }),
    }),
  }));
  mocks.getMaker.mockReturnValue({
    getSession: vi.fn((id: string) => harnesses.get(id)?.session),
    on: vi.fn(() => () => undefined),
    recyclePiRuntimeIfResourcesDrifted: vi.fn(async () => false),
    createSession: vi.fn(async (args: { id?: string }) => {
      createSessionArgs.push(args as Record<string, unknown>);
      const id = args.id ?? 'anon';
      let h = harnesses.get(id);
      if (!h) {
        h = makeSessionHarness(id);
        harnesses.set(id, h);
      }
      return h.session;
    }),
  });
  companion = {
    readBinding: vi.fn((botContextId: string) => (botContextId === BOT_CONTEXT ? binding : null)),
    resolveSession: vi.fn(async ({ target }: Parameters<ImCompanionRouteDeps['resolveSession']>[0]) => {
      if (target.kind === 'canonical') return { ok: true, sessionId: 'mimi-main', created: false };
      const id = `lane:${target.routeKey}`;
      const created = !botRows.has(id);
      botRows.set(id, rowFor(id, { model: 'bot-model', permissionMode: 'ask' }));
      return { ok: true, sessionId: id, created };
    }),
    archiveLane: vi.fn(async (routeKey: string) => {
      const id = `lane:${routeKey}`;
      if (!botRows.has(id)) return [];
      botRows.delete(id);
      return [id];
    }),
    prepareSend: vi.fn(async () => null),
  };
  acquirePendingAgentSwitch = vi.fn(async () => () => undefined);
  previewSwitchTarget = vi.fn(async () => null);
  runner = createTurnRunner(fakeAdapter, fakeRepo, fakeCards, {
    companion: companion as unknown as ImCompanionRouteDeps,
    channelDefaultRoute: { previewSwitchTarget, syncBeforeWiring: vi.fn(async () => undefined) },
  });
});

async function runTurn(userId: string, text = 'hello'): Promise<void> {
  await runner.runAgentTurn({
    botContextId: BOT_CONTEXT,
    userId,
    userMessageId: `${userId}|${text}`,
    text,
    attachments: [],
    ...(userId === OWNER ? { requesterIsOwner: true } : {}),
  });
}


beforeEach(() => setMainLocale('zh-CN'));
afterEach(() => setMainLocale('en'));

describe('turnRunner: plugin engine permission modes', () => {
  it.each([true, false])('uses the execution computer for a cold task (reachable: %s)', async (reachable) => {
    const providerId = 'acp-plugin:test:engine';
    const remoteMode = { id: 'plan', displayName: 'Plan' };
    mocks.listPluginEngineViewsForAdmission.mockResolvedValue([{ providerId, permissionModes: [{ id: 'ask', displayName: 'Local ask' }] }]);
    if (reachable) {
      mocks.readRemotePluginEngines.mockResolvedValueOnce([{ providerId, permissionModes: [remoteMode] }]);
    } else {
      mocks.readRemotePluginEngines.mockRejectedValueOnce(new Error('offline'));
    }

    const modes = await runner.getPermissionModes('acp', { sessionId: 'cold', providerId, agentDeviceId: 'other-computer' });

    expect(modes).toEqual(reachable ? [remoteMode] : []);
    expect(mocks.readRemotePluginEngines).toHaveBeenCalledExactlyOnceWith('other-computer', true);
    expect(mocks.listPluginEngineViewsForAdmission).not.toHaveBeenCalled();
  });
});

describe('turnRunner: connection handed to a companion bot', () => {
  it.each(['success', 'stop', 'dispose', 'failed-write'] as const)(
    'settles an IM input waiting for permission admission after %s', async boundary => {
      vi.useFakeTimers();
      const runtime = makeSessionHarness('mimi-main');
      harnesses.set('mimi-main', runtime);
      let release!: () => void;
      const gate = new Promise<void>(resolve => { release = resolve; });
      let queried!: () => void;
      const entered = new Promise<void>(resolve => { queried = resolve; });
      mocks.permissionOwner = { client: { query: async sql => {
        queried();
        return sql.includes('AS botId') ? [{ botId: 'bot-mimi' }] : [{}];
      } } };
      companion.prepareSend.mockImplementation(async (id: string, signal?: AbortSignal) => {
        if (signal) await awaitBotPermissionDispatch(id, signal);
        return null;
      });
      const writer = withBotPermissionChangeForBot('bot-mimi', async () => {
        await gate;
        if (boundary === 'failed-write') throw new Error('permission save failed');
      }).catch(() => undefined);
      const turn = runTurn(OWNER, 'original input');
      try {
        await entered;
        await vi.advanceTimersByTimeAsync(0);
        expect(runtime.send).not.toHaveBeenCalled();
        if (boundary === 'stop') {
          await runner.stopActiveTurn({ botContextId: BOT_CONTEXT, userId: OWNER });
          await turn;
          expect(runtime.send).not.toHaveBeenCalled();
        }
        if (boundary === 'dispose') await runner.disposeOneSession('mimi-main');
        release(); await writer; await turn;
        if (boundary === 'success') {
          expect(runtime.send).toHaveBeenCalledOnce();
          expect(runtime.send.mock.calls[0]?.[0]).toMatchObject({ content: expect.stringContaining('original input') });
          runtime.emit({ type: 'done', data: {} });
          await vi.advanceTimersByTimeAsync(0);
        } else expect(runtime.send).not.toHaveBeenCalled();
      } finally {
        release(); await writer; await turn; await runner.disposeAllSessions();
        mocks.permissionOwner = null; vi.useRealTimers();
      }
    },
  );
  it('steers exactly the configured iMessage chats into their own live inbound turns', async () => {
    const directory = await mkdtemp(path.join(tmpdir(), 'imessage-steering-'));
    const file = path.join(directory, 'steering.json');
    const location = vi.spyOn(ownerStorage, 'ownerScopedUserDataPath').mockReturnValue(file);
    const chats = [OWNER, 'g/group', 'dm-a', 'dm-b'];
    const connection = 'test-connection';
    try {
      await writeFile(file, JSON.stringify({ routes: chats.map(chat => ({
        botId: binding, connectionId: connection,
        chatSha256: createHash('sha256').update(chat).digest('hex'),
      })) }));
      runner = createTurnRunner({
        ...fakeAdapter, channel: 'imessage',
        output: { kind: 'chunked-text', im: fakeAdapter.im, commitFinal: vi.fn() },
        companionLane: chat => chat === OWNER ? { kind: 'owner-dm' }
          : chat.startsWith('g/') ? { kind: 'group', chatId: chat, threadId: '' }
          : { kind: 'guest-dm', userId: chat },
        steerWhileBusy: (bot, chat) => isIMessageSteeringEnabled(connection, bot, chat),
      }, fakeRepo, fakeCards, { companion: companion as unknown as ImCompanionRouteDeps });
      mocks.persistUserMessage.mockImplementation(async ({ text }) => ({ clientId: 'receipt-' + text }));
      const receive = (chat: string, text: string, owner = chat === OWNER, respondent = chat,
        beforeProviderStart = async () => {}, isInputCurrent?: () => boolean) => runner.dispatchAgentTurn({
        queueMode: 'external', beforeProviderStart, isInputCurrent, botContextId: BOT_CONTEXT,
        userId: chat, text, attachments: [], userMessageId: chat + text, requesterIsOwner: owner, questionRespondentId: respondent,
        channelToolScope: { channel: 'imessage', botId: BOT_CONTEXT, laneUserId: chat, chatId: chat,
          im: mocks.im as unknown as IMessageToolScope['im'], requesterIsOwner: owner,
          companion: true, chatKind: chat.startsWith('g/') ? 'group' : 'direct' },
      });
      const create = mocks.getMaker().createSession;
      const original = create.getMockImplementation();
      create.mockImplementation(async (args: { id: string }) => {
        const session: Session = await original(args);
        const h = harnesses.get(args.id)!;
        if (!session.steer) {
          Object.assign(session, { getTurnGeneration: () => 1, capabilities: { sameTurnSteer: { supported: true } },
            steer: vi.fn(async (_msg, opts) => { await opts.beforeProviderStart(); }) });
          h.send.mockImplementation(async (_msg, opts) => {
            await opts.beforeProviderStart();
            await opts.onAccepted();
            vi.mocked(session.isTurnRunning).mockReturnValue(true);
            return { accepted: true };
          });
        }
        return session;
      });
      for (const chat of [...chats, 'dm-other']) {
        const first = await receive(chat, 'first');
        expect(first.kind).toBe('accepted');
        if (first.kind !== 'accepted') throw new Error(first.reason);
        const h = harnesses.get(first.sessionId)!;
        const follow = await receive(chat, 'follow ' + chat, chat === OWNER, chat === 'g/group' ? 'second-member' : chat);
        if (chats.includes(chat)) {
          expect(follow).toMatchObject({ kind: 'accepted', sessionId: first.sessionId, terminal: first.terminal });
          expect(readChannelToolScope({ sessionId: first.sessionId, sessionInstanceId: h.session.instanceId })?.inputClientId)
            .toBe('receipt-follow ' + chat);
          if (chat === 'g/group') {
            const route = getActiveInteractionRoute(h.session)!;
            await route.presentQuestion!({ kind: 'ask_user_question', requestId: 'q', delivery: 'async',
              questions: [{ id: 'a', question: 'Which?' }] }, { answer: vi.fn(), settled: new Promise(() => {}) });
            const code = String(mocks.im.sendText.mock.calls.at(-1)?.[1]).match(/Q[0-9a-f]{8}/)![0];
            const reply = (id: string) => findImQuestionReply(fakeAdapter.im, {
              senderId: chat, text: code + ' OK', speaker: { id, name: id, isOwner: false },
            })!();
            expect(await reply(chat)).toBe(false);
            expect(await reply('second-member')).toBe(true);
          }
          expect(h.session.steer).toHaveBeenCalledTimes(1);
          expect(JSON.stringify(vi.mocked(h.session.steer).mock.calls[0]![0])).toContain('follow ' + chat);
        } else {
          expect(follow.kind).toBe('busy');
          expect(h.session.steer).not.toHaveBeenCalled();
        }
        if (chat === OWNER) expect((await receive(chat, 'changed authority', false)).kind).toBe('busy');
        expect(h.send).toHaveBeenCalledOnce();
        if (chat === OWNER) {
          let inputCurrent = true;
          const cancelled = await receive(chat, 'cancelled follow-up', true, chat, async () => {
            inputCurrent = false;
          }, () => inputCurrent);
          expect(cancelled).toMatchObject({ kind: 'rejected', reason: 'aborted' });
          expect(readChannelToolScope({ sessionId: first.sessionId, sessionInstanceId: h.session.instanceId })?.inputClientId)
            .toBe('receipt-follow ' + chat);
          h.emit({ type: 'done', data: {} } as AgentEvent);
          await first.terminal;
          expect((await receive(chat, 'during desktop turn')).kind).toBe('busy');
          vi.mocked(h.session.isTurnRunning).mockReturnValue(false);
          expect((await receive(chat, 'idle again')).kind).toBe('accepted');
          expect(h.send).toHaveBeenCalledTimes(2);
        }
      }
    } finally {
      location.mockRestore();
      await rm(directory, { recursive: true, force: true });
    }
  });

  it.each([false, true])('prepares a cold legacy task before wiring its first channel message (temporary settings: %s)', async temporary => {
    const id = 'mimi-main';
    botRows.set(id, rowFor(id, { providerId: 'openai-old', model: temporary ? 'saved-model' : 'bot-model', sdkSessionId: 'old-native' }));
    if (temporary) acceptSessionRuntimeMutation({ sessionId: id, source: 'agent', deferred: false,
      profile: { agentKind: 'claude-code', model: 'bot-model', providerId: 'openai-old', effort: 'max', fastMode: true } });
    const providers = await mocks.listProviders();
    mocks.listProviders.mockResolvedValue([
      ...providers,
      { ...providers[0], id: 'openai-old' },
      { ...providers[0], id: 'openai' },
    ]);
    const maker = mocks.getMaker();
    const create = maker.createSession.getMockImplementation();
    maker.createSession.mockImplementation(async (args: { id: string; providerId: string; resumeSessionId?: string }) => {
      expect(args.providerId).toBe('openai');
      expect(args.resumeSessionId).toBeUndefined();
      if (temporary) expect(args).toMatchObject({ model: 'bot-model', effort: 'max', fastMode: true });
      return create(args);
    });
    const release = vi.fn();
    acquirePendingAgentSwitch.mockImplementation(async () => {
      botRows.set(id, rowFor(id, { providerId: 'openai', model: temporary ? 'saved-model' : 'bot-model', sdkSessionId: null }));
      remapSessionRuntimeProvider({ sessionId: id, fromProviderId: 'openai-old', toProviderId: 'openai',
        expectedOwnerEpoch: captureSessionRuntimeControlOwnerEpoch(), expectedGeneration: getSessionRuntimeControlSnapshot(id).generation });
      return release;
    });
    mocks.dbSelect.mockImplementation(() => ({ from: () => ({ where: () => ({
      limit: async () => [{ ...botRows.get(id), status: 'active' }],
    }) }) }));
    runner = createTurnRunner(fakeAdapter, fakeRepo, fakeCards, {
      companion: companion as unknown as ImCompanionRouteDeps, acquirePendingAgentSwitch,
      prepareUnhealthySession: vi.fn(async () => undefined),
    });
    await runTurn(OWNER);
    expect(harnesses.get(id)?.send).toHaveBeenCalledOnce();
    expect(acquirePendingAgentSwitch.mock.invocationCallOrder[0]!).toBeLessThan(maker.createSession.mock.invocationCallOrder[0]!);
    expect(release.mock.invocationCallOrder[0]!).toBeGreaterThan(maker.createSession.mock.invocationCallOrder[0]!);
    clearSessionRuntimeControlState(id);
  });

  it.each([{ failure: 'acquire', external: false }, { failure: 'read', external: true }])(
    'settles cold account preparation failure without leaving a processing reaction: %j', async ({ failure, external }) => {
      const release = vi.fn();
      acquirePendingAgentSwitch.mockImplementation(async () => {
        if (failure === 'acquire') throw new Error('ACCOUNT_UNAVAILABLE');
        vi.mocked(fakeRepo.peekSessionById).mockRejectedValueOnce(new Error('DB_READ_FAILED'));
        return release;
      });
      runner = createTurnRunner(fakeAdapter, fakeRepo, fakeCards, {
        companion: companion as unknown as ImCompanionRouteDeps, acquirePendingAgentSwitch,
        prepareUnhealthySession: vi.fn(async () => undefined),
      });
      const onEarlyReject = vi.fn(() => true);
      const args = { botContextId: BOT_CONTEXT, userId: OWNER, requesterIsOwner: true,
        text: 'continue', attachments: [], userMessageId: 'cold-account-error',
        ackReactionIdPromise: Promise.resolve('ack'), onEarlyReject };
      if (external) {
        await expect(runner.dispatchAgentTurn({ ...args, queueMode: 'external', beforeProviderStart: vi.fn() }))
          .resolves.toMatchObject({ kind: 'rejected' });
        expect(onEarlyReject).not.toHaveBeenCalled();
      } else {
        await expect(runner.runAgentTurn(args)).resolves.toBeUndefined();
        expect(onEarlyReject).toHaveBeenCalledOnce();
      }
      expect(mocks.im.removeMessageReaction).toHaveBeenCalled();
      expect(release).toHaveBeenCalledTimes(failure === 'read' ? 1 : 0);
      expect(createSessionArgs).toHaveLength(0);
    });

  it.each([
    { failure: 'prepare', external: false },
    { failure: 'read', external: false },
    { failure: 'missing', external: false },
    { failure: 'prepare', external: true },
    { failure: 'read', external: true },
    { failure: 'missing', external: true },
  ])('settles cold preparation failure and clears the handed-over ack: %j', async ({ failure, external }) => {
    companion.prepareSend.mockImplementation(async () => {
      if (failure === 'prepare') throw new Error('MODEL_ROUTE_FAILED');
      if (failure === 'read') vi.mocked(fakeRepo.peekSessionById).mockRejectedValueOnce(new Error('DB_READ_FAILED'));
      else vi.mocked(fakeRepo.peekSessionById).mockResolvedValueOnce(null);
      return null;
    });
    const beforeProviderStart = vi.fn(async () => undefined);
    const onEarlyReject = vi.fn(() => true);
    const args = {
      botContextId: BOT_CONTEXT, userId: OWNER, requesterIsOwner: true,
      userMessageId: 'cold-failure', text: 'hello', attachments: [],
      ackReactionIdPromise: Promise.resolve('ack'), onEarlyReject,
    };

    if (external) {
      await expect(runner.dispatchAgentTurn({ ...args, queueMode: 'external', beforeProviderStart }))
        .resolves.toMatchObject({ kind: 'rejected', reason: expect.any(String) });
      expect(onEarlyReject).not.toHaveBeenCalled();
      expect(mocks.im.sendText).not.toHaveBeenCalled();
    } else {
      await expect(runner.runAgentTurn(args)).resolves.toBeUndefined();
      expect(onEarlyReject).toHaveBeenCalledOnce();
    }
    expect(mocks.im.removeMessageReaction).toHaveBeenCalledWith('cold-failure', 'ack');
    expect(beforeProviderStart).not.toHaveBeenCalled();
    expect(createSessionArgs).toHaveLength(0);
    expect(mocks.persistUserMessage).not.toHaveBeenCalled();
  });

  it('does not reserve a chunked reply for rejected auth or consume it on the next turn', async () => {
    const id = 'mimi-main';
    const h = makeSessionHarness(id);
    harnesses.set(id, h);
    const beginReply = vi.fn(async () => undefined);
    const commitFinal = vi.fn(async () => undefined);
    runner = createTurnRunner({
      ...fakeAdapter,
      channel: 'wecom',
      output: { kind: 'chunked-text', im: fakeAdapter.im, beginReply, commitFinal },
    }, fakeRepo, fakeCards, { companion: companion as unknown as ImCompanionRouteDeps });
    companion.prepareSend.mockImplementation(async () => {
      botRows.set(id, rowFor(id, { model: 'unavailable', providerId: 'disconnected' }));
      return null;
    });

    await runTurn(OWNER, 'rejected');
    expect(h.send).not.toHaveBeenCalled();
    expect(beginReply).not.toHaveBeenCalled();
    expect(commitFinal).not.toHaveBeenCalled();
    expect(mocks.im.sendText).toHaveBeenCalledWith(OWNER, expect.stringContaining('unavailable'), expect.anything());

    companion.prepareSend.mockImplementation(async () => {
      botRows.set(id, rowFor(id, { model: 'bot-model', providerId: 'xd' }));
      return null;
    });
    await runTurn(OWNER, 'accepted');
    expect(mocks.persistUserMessage).toHaveBeenCalledWith(expect.objectContaining({
      sessionId: id, source: expect.objectContaining({ im: 'wecom',
        wecomDirectReply: { botContextId: BOT_CONTEXT, companionId: 'bot-mimi', userId: OWNER } }),
    }));
    expect(h.send).toHaveBeenCalledOnce();
    expect(beginReply).toHaveBeenCalledOnce();
    expect(beginReply.mock.invocationCallOrder[0]!).toBeLessThan(h.send.mock.invocationCallOrder[0]!);
    h.emit({ type: 'text', data: { text: 'answer', isFinal: true } } as AgentEvent);
    h.emit({ type: 'done', data: {} } as AgentEvent);
    await vi.waitFor(() => expect(commitFinal).toHaveBeenCalledOnce());
    expect(commitFinal).toHaveBeenCalledWith(expect.objectContaining({ userId: OWNER, text: 'answer', terminal: 'done' }));
  });

  it('stamps telegramDirectReply only on canonical owner-dm turns (including early persist) and delivers bound callbacks', async () => {
    const id = 'mimi-main';
    const h = makeSessionHarness(id);
    harnesses.set(id, h);
    const stream = streamingHandleStub();
    mocks.im.startStreamingText.mockResolvedValue(stream);

    const early = await runner.persistInboundUserMessageEarly!({
      botContextId: BOT_CONTEXT,
      userId: OWNER,
      text: 'delegate task',
      requesterIsOwner: true,
    });
    expect(early).toEqual({ sessionId: id, clientId: 'client-1' });
    expect(mocks.persistUserMessage).toHaveBeenCalledWith(expect.objectContaining({
      sessionId: id,
      source: expect.objectContaining({
        im: 'telegram',
        telegramDirectReply: { botContextId: BOT_CONTEXT, companionId: 'bot-mimi', userId: OWNER },
      }),
    }));

    mocks.persistUserMessage.mockClear();
    await runner.runAgentTurn({
      botContextId: BOT_CONTEXT,
      userId: OWNER,
      userMessageId: 'tg-owner-dm-1',
      text: 'delegate task',
      attachments: [],
      requesterIsOwner: true,
      prePersistedUserMessage: early!,
    });
    expect(mocks.persistUserMessage).toHaveBeenCalledWith(expect.objectContaining({
      sessionId: id,
      existingClientId: 'client-1',
      source: expect.objectContaining({
        im: 'telegram',
        telegramDirectReply: { botContextId: BOT_CONTEXT, companionId: 'bot-mimi', userId: OWNER },
      }),
    }));
    h.emit({ type: 'text', data: { text: 'dispatched', isFinal: true } } as AgentEvent);
    h.emit({ type: 'done', data: {} } as AgentEvent);
    await vi.waitFor(() => expect(stream.finalize).toHaveBeenCalledTimes(1));

    mocks.persistUserMessage.mockClear();
    await runTurn('g/-100123', 'group message');
    expect(mocks.persistUserMessage).toHaveBeenCalledTimes(1);
    expect(mocks.persistUserMessage.mock.calls[0]?.[0]?.source?.telegramDirectReply).toBeUndefined();

    mocks.persistUserMessage.mockClear();
    await runner.runAgentTurn({
      botContextId: BOT_CONTEXT,
      userId: OWNER,
      userMessageId: 'tg-guest-1',
      text: 'non-owner turn',
      attachments: [],
      requesterIsOwner: false,
    });
    expect(mocks.persistUserMessage).toHaveBeenCalledTimes(1);
    expect(mocks.persistUserMessage.mock.calls[0]?.[0]?.source?.telegramDirectReply).toBeUndefined();
    h.emit({ type: 'text', data: { text: 'ok', isFinal: true } } as AgentEvent);
    h.emit({ type: 'done', data: {} } as AgentEvent);
    await vi.waitFor(() => expect(stream.finalize).toHaveBeenCalledTimes(2));

    mocks.im.startStreamingText.mockClear();
    stream.finalize.mockClear();
    const request = { sessionId: id, clientId: 'client-1' };
    let routeValid = true;
    const finalRouteCurrent = vi.fn(async () => routeValid);
    runner.attachSessionOutput(h.session, OWNER, {
      attached: false,
      finalRouteCurrent,
      replyInputBound: true,
      replyRequest: request,
    }, 'other-task');
    h.emit({ type: 'text', data: { text: 'worker finished', isFinal: true } } as AgentEvent);
    h.emit({ type: 'done', data: {} } as AgentEvent);
    await vi.waitFor(() => expect(stream.finalize).toHaveBeenCalledTimes(1));
    expect(finalRouteCurrent).toHaveBeenCalledTimes(1);
    expect(mocks.im.startStreamingText).toHaveBeenCalledWith(OWNER, undefined, {
      threadTs: undefined,
      activeOnly: true,
    });
    expect(stream.finalize).toHaveBeenCalledWith('worker finished');

    mocks.im.startStreamingText.mockClear();
    stream.finalize.mockClear();
    routeValid = false;
    runner.attachSessionOutput(h.session, OWNER, {
      attached: false,
      finalRouteCurrent,
      replyInputBound: true,
      replyRequest: request,
    }, 'other-task');
    h.emit({ type: 'text', data: { text: 'stale callback', isFinal: true } } as AgentEvent);
    h.emit({ type: 'done', data: {} } as AgentEvent);
    await vi.waitFor(() => expect(finalRouteCurrent).toHaveBeenCalledTimes(2));
    expect(mocks.im.startStreamingText).not.toHaveBeenCalled();
    expect(stream.finalize).not.toHaveBeenCalled();

    runner.noteChannelTurnSource(h.session, 'other-task');
    h.emit({ type: 'text', data: { text: 'desktop initiated callback', isFinal: true } } as AgentEvent);
    h.emit({ type: 'done', data: {} } as AgentEvent);
    await Promise.resolve();
    expect(mocks.im.startStreamingText).not.toHaveBeenCalled();
  });

  it('stamps imessageDirectReply only for canonical iMessage owner DMs in accepted and early persistence', async () => {
    const id = 'mimi-main';
    const h = makeSessionHarness(id);
    harnesses.set(id, h);
    const commitFinal = vi.fn(async () => undefined);
    const imessageIm = {
      ...mocks.im,
      connectedOrigin: 'http://127.0.0.1:1234',
    } as unknown as ChannelIM;
    runner = createTurnRunner(
      {
        ...fakeAdapter,
        channel: 'imessage',
        im: imessageIm,
        output: { kind: 'chunked-text', im: imessageIm, commitFinal },
        companionLane: (userId) => {
          if (userId.startsWith('g/')) return { kind: 'group', chatId: userId, threadId: '' };
          return userId === OWNER ? { kind: 'owner-dm' } : { kind: 'guest-dm', userId };
        },
      },
      fakeRepo,
      fakeCards,
      { companion: companion as unknown as ImCompanionRouteDeps },
    );

    await runTurn(OWNER, 'owner-task');
    expect(mocks.persistUserMessage).toHaveBeenLastCalledWith(
      expect.objectContaining({
        sessionId: id,
        source: expect.objectContaining({
          im: 'imessage',
          imessageDirectReply: {
            botContextId: BOT_CONTEXT,
            companionId: 'bot-mimi',
            userId: OWNER,
            origin: 'http://127.0.0.1:1234',
          },
        }),
      }),
    );
    h.emit({ type: 'done', data: {} } as AgentEvent);
    await vi.waitFor(() => expect(commitFinal).toHaveBeenCalledTimes(1));

    mocks.persistUserMessage.mockClear();
    await runner.runAgentTurn({
      botContextId: BOT_CONTEXT,
      userId: OWNER,
      userMessageId: 'non-owner-canonical',
      text: 'spoofed',
      attachments: [],
      requesterIsOwner: false,
    });
    expect(mocks.persistUserMessage).toHaveBeenCalledOnce();
    expect(mocks.persistUserMessage.mock.calls[0]![0].source.imessageDirectReply).toBeUndefined();
    h.emit({ type: 'done', data: {} } as AgentEvent);
    await vi.waitFor(() => expect(commitFinal).toHaveBeenCalledTimes(2));

    mocks.persistUserMessage.mockClear();
    await runner.runAgentTurn({
      botContextId: BOT_CONTEXT,
      userId: 'g/-100123',
      userMessageId: 'group-msg',
      text: 'group task',
      attachments: [],
      requesterIsOwner: true,
    });
    expect(mocks.persistUserMessage).toHaveBeenCalledOnce();
    expect(mocks.persistUserMessage.mock.calls[0]![0].source.imessageDirectReply).toBeUndefined();
    const groupSessionId = mocks.persistUserMessage.mock.calls[0]![0].sessionId as string;
    harnesses.get(groupSessionId)!.emit({ type: 'done', data: {} } as AgentEvent);
    await vi.waitFor(() => expect(commitFinal).toHaveBeenCalledTimes(3));

    mocks.persistUserMessage.mockClear();
    await runner.persistInboundUserMessageEarly!({
      botContextId: BOT_CONTEXT,
      userId: OWNER,
      text: 'early owner task',
      requesterIsOwner: true,
    });
    expect(mocks.persistUserMessage).toHaveBeenLastCalledWith(
      expect.objectContaining({
        sessionId: id,
        source: expect.objectContaining({
          im: 'imessage',
          imessageDirectReply: {
            botContextId: BOT_CONTEXT,
            companionId: 'bot-mimi',
            userId: OWNER,
            origin: 'http://127.0.0.1:1234',
          },
        }),
      }),
    );

    mocks.persistUserMessage.mockClear();
    await runner.persistInboundUserMessageEarly!({
      botContextId: BOT_CONTEXT,
      userId: OWNER,
      text: 'early non-owner',
      requesterIsOwner: false,
    });
    expect(mocks.persistUserMessage).toHaveBeenCalledOnce();
    expect(mocks.persistUserMessage.mock.calls[0]![0].source.imessageDirectReply).toBeUndefined();

    mocks.persistUserMessage.mockClear();
    await runner.persistInboundUserMessageEarly!({
      botContextId: BOT_CONTEXT,
      userId: 'g/-100123',
      text: 'early group',
      requesterIsOwner: true,
    });
    expect(mocks.persistUserMessage).toHaveBeenCalledOnce();
    expect(mocks.persistUserMessage.mock.calls[0]![0].source.imessageDirectReply).toBeUndefined();
  });

  it.each([
    { userId: OWNER, warm: false },
    { userId: 'g/-100123', warm: false },
    { userId: OWNER, warm: true },
    { userId: 'g/-100123', warm: true },
  ])('uses the newly selected companion route after the old provider disconnects: %j', async ({ userId, warm }) => {
    const id = userId === OWNER ? 'mimi-main' : 'lane:im:telegram:777:g:-100123';
    const originalResolve = companion.resolveSession.getMockImplementation()!;
    companion.resolveSession.mockImplementation(async (input) => {
      const result = await originalResolve(input);
      botRows.set(id, rowFor(id, { model: 'old-model', providerId: 'disconnected' }));
      return result;
    });
    const oldSession = warm ? makeSessionHarness(id) : null;
    if (oldSession) harnesses.set(id, oldSession);
    const selected = rowFor(id, { model: 'bot-model', providerId: 'xd', sdkSessionId: null });
    companion.prepareSend.mockImplementation(async () => {
      botRows.set(id, selected);
      return null;
    });
    const maker = mocks.getMaker();
    const create = maker.createSession.getMockImplementation();
    maker.createSession.mockImplementation(async (args: { id: string; model: string }) => {
      if (!warm) expect(args.model).toBe('bot-model');
      return create(args);
    });
    mocks.dbSelect.mockImplementation(() => ({ from: () => ({ where: () => ({
      limit: async () => [{ ...botRows.get(id), status: 'active' }],
    }) }) }));
    runner = createTurnRunner(fakeAdapter, fakeRepo, fakeCards, {
      companion: companion as unknown as ImCompanionRouteDeps,
      acquirePendingAgentSwitch,
    });

    await runTurn(userId);

    expect(companion.prepareSend).toHaveBeenCalledWith(id, expect.any(AbortSignal));
    expect(harnesses.get(id)!.send).toHaveBeenCalledTimes(1);
    expect(mocks.persistUserMessage).toHaveBeenCalledTimes(1);
    expect(mocks.im.sendText).not.toHaveBeenCalledWith(
      userId, expect.stringContaining('old-model'), expect.anything(),
    );
    expect(acquirePendingAgentSwitch).toHaveBeenCalledWith(id, { channelOwned: false });
  });

  it('checks the landed companion route even if it changed again under the send lock', async () => {
    const id = 'mimi-main';
    harnesses.set(id, makeSessionHarness(id));
    acquirePendingAgentSwitch.mockImplementation(async () => {
      botRows.set(id, rowFor(id, { model: 'latest-unavailable', providerId: 'disconnected' }));
      return () => undefined;
    });
    mocks.dbSelect.mockImplementation(() => ({ from: () => ({ where: () => ({
      limit: async () => [{ ...botRows.get(id), status: 'active' }],
    }) }) }));
    runner = createTurnRunner(fakeAdapter, fakeRepo, fakeCards, {
      companion: companion as unknown as ImCompanionRouteDeps,
      acquirePendingAgentSwitch,
    });

    await runTurn(OWNER);

    expect(harnesses.get(id)!.send).not.toHaveBeenCalled();
    expect(mocks.persistUserMessage).not.toHaveBeenCalled();
    expect(mocks.im.sendText).toHaveBeenCalledWith(
      OWNER, expect.stringContaining('latest-unavailable'), expect.anything(),
    );
  });

  it('queues input while the old companion turn runs and authenticates the new route only at dispatch', async () => {
    const id = 'mimi-main';
    const h = makeSessionHarness(id);
    harnesses.set(id, h);
    botRows.set(id, rowFor(id, { model: 'old-model', providerId: 'disconnected' }));
    vi.mocked(h.session.isTurnRunning).mockReturnValue(true);
    companion.prepareSend.mockImplementation(async () => {
      botRows.set(id, rowFor(id, { model: 'bot-model', providerId: 'xd' }));
      return null;
    });
    mocks.dbSelect.mockImplementation(() => ({ from: () => ({ where: () => ({
      limit: async () => [{ ...botRows.get(id), status: 'active' }],
    }) }) }));
    runner = createTurnRunner(fakeAdapter, fakeRepo, fakeCards, {
      companion: companion as unknown as ImCompanionRouteDeps,
      acquirePendingAgentSwitch,
    });

    await runTurn(OWNER);
    expect(h.send).not.toHaveBeenCalled();
    expect(companion.prepareSend).not.toHaveBeenCalled();
    expect(mocks.im.sendText).not.toHaveBeenCalled();

    vi.mocked(h.session.isTurnRunning).mockReturnValue(false);
    h.emit({ type: 'done', data: {} } as AgentEvent);

    await vi.waitFor(() => expect(h.send).toHaveBeenCalledTimes(1));
    expect(companion.prepareSend).toHaveBeenCalledWith(id, expect.any(AbortSignal));
    expect(mocks.persistUserMessage).toHaveBeenCalledTimes(1);
  });

  it('keeps the channel’s own routing for an unbound connection', async () => {
    binding = null;
    await runTurn(OWNER, 'first');
    harnesses.get(legacyIdFor(BOT_CONTEXT, OWNER))!.emit({ type: 'done', data: {} } as AgentEvent);
    await runTurn(OWNER, 'second');
    expect(companion.resolveSession).not.toHaveBeenCalled();
    expect(fakeRepo.createSession).toHaveBeenCalledTimes(1);
    expect(harnesses.get(legacyIdFor(BOT_CONTEXT, OWNER))!.send).toHaveBeenCalledTimes(2);
    expect(previewSwitchTarget).toHaveBeenCalledTimes(1);
    expect(createSessionArgs[0]!.vendorOptions).toEqual({ telegramChatId: OWNER, source: 'telegram' });
  });

  it('routes the owner DM into the bot’s canonical session without channel vendor options', async () => {
    await runTurn(OWNER);
    expect(companion.resolveSession).toHaveBeenCalledWith({
      botId: 'bot-mimi',
      target: { kind: 'canonical' },
      create: true,
    });
    expect(fakeRepo.findActiveSession).not.toHaveBeenCalled();
    expect(fakeRepo.createSession).not.toHaveBeenCalled();
    expect(previewSwitchTarget).not.toHaveBeenCalled();
    expect(createSessionArgs).toHaveLength(1);
    expect(createSessionArgs[0]).toMatchObject({ id: 'mimi-main', model: 'bot-model', permissionMode: 'ask' });
    expect(createSessionArgs[0]!.vendorOptions).toBeUndefined();
    expect(createSessionArgs[0]!.title).toBeUndefined();
    const h = harnesses.get('mimi-main')!;
    expect(h.send).toHaveBeenCalledTimes(1);
    expect(h.send).toHaveBeenCalledWith(
      expect.objectContaining({ content: expect.stringContaining('<cindy_delivery_context>') }),
      expect.anything(),
    );
    expect(companion.prepareSend).toHaveBeenCalledWith('mimi-main', expect.any(AbortSignal));
  });

  it.each([false, true])('ends a Feishu companion turn on the inline media budget error without recovery (Smart Routing: %s)', async modelGroupAutoSwitch => {
    const canSwitchAccount = vi.fn(async () => false);
    const tryModelGroupOverloadFallback = vi.fn(async () => ({ outcome: 'unchanged' as const }));
    runner = createTurnRunner({ ...fakeAdapter, channel: 'feishu' }, fakeRepo, fakeCards, {
      companion: companion as unknown as ImCompanionRouteDeps,
      canSwitchAccount,
      canUseModelGroupOverloadFallback: async () => modelGroupAutoSwitch,
      canUseBotRuntimeFallback: async () => true,
      tryModelGroupOverloadFallback,
    });
    await runTurn(OWNER);
    const session = harnesses.get('mimi-main')!;
    const message = 'ACP session/prompt failed (-32603): request inline media budget exceeded: request media exceeds limit 25165824';
    session.emit({ type: 'error', data: {
      isTerminal: true, message, reason: 'acp-request-failed', sdkError: 'invalid_request', usageLimit: false,
    } } as AgentEvent);

    await vi.waitFor(() => expect(mocks.im.sendText).toHaveBeenCalledOnce());
    expect(mocks.im.sendText).toHaveBeenCalledWith(OWNER, expect.stringContaining(message), expect.anything());
    expect(session.send).toHaveBeenCalledOnce();
    expect(canSwitchAccount).not.toHaveBeenCalled();
    expect(tryModelGroupOverloadFallback).not.toHaveBeenCalled();
    expect(mocks.im.startStreamingText).not.toHaveBeenCalled();
  });

  it('keeps the verified Feishu owner tool scope when the group default is read-only', async () => {
    runner = createTurnRunner({ ...fakeAdapter, channel: 'feishu' }, fakeRepo, fakeCards, {
      companion: companion as unknown as ImCompanionRouteDeps,
    });
    const userId = 'g/oc_team';
    const readGroupPolicy = vi.fn(() => ({ ...DEFAULT_FEISHU_GROUP_BOT_POLICY, guestPermission: 'read-only-project' as const }));
    await runner.runAgentTurn({
      botContextId: BOT_CONTEXT, userId, userMessageId: 'om_owner', text: '请列出可用的知识库',
      attachments: [], requesterIsOwner: true,
      channelNoteSource: { chatKind: 'group', senderIsOwner: true, toolsHint: 'cindy_feishu_bot' },
      channelToolScope: {
        channel: 'feishu', chatKind: 'group', chatId: 'oc_team', threadId: '',
        botId: BOT_CONTEXT, laneUserId: userId, requesterIsOwner: true, triggerMessageId: 'om_owner',
        companion: true, im: {} as never, respondent: 'owner', readGroupPolicy,
      },
    });
    const h = harnesses.get('lane:im:feishu:777:g:oc_team')!;
    expect(h.send).toHaveBeenCalledOnce();
    const [message, options] = h.send.mock.calls[0]!;
    expect(message.content).toContain('cindy_feishu_bot');
    expect(message.content).not.toContain('私人长期记忆');
    expect(options?.toolsDisabled).not.toBe(true);
    expect(readGroupPolicy).not.toHaveBeenCalled();
    h.emit({ type: 'done', data: null } as AgentEvent);
  });

  it('binds each queued Feishu group effort to its sender and dispatch-time model', async () => {
    const create = vi.mocked(getMaker().createSession);
    const original = create.getMockImplementation()!;
    create.mockImplementation(async options => {
      const session = await original(options);
      Object.assign(session, {
        agentKind: 'codex', model: 'bot-model', readOnlyTools: true,
        capabilities: { effort: { supported: true }, effortLevels: [{ id: 'low' }, { id: 'xhigh' }] },
      });
      noteFeishuGroupRuntimeStarted(session.id);
      return session;
    });
    const [provider] = await mocks.listProviders();
    provider.agents.push('codex');
    provider.routing.codex = provider.routing['claude-code'];
    provider.models.codex = [{ id: 'bot-model', efforts: ['xhigh', 'low', 'ultra'] }];
    const appId = 'cli_demo';
    companion.readBinding.mockImplementation((id: string) => id === appId ? binding : null);
    runner = createTurnRunner({ ...fakeAdapter, channel: 'feishu' }, fakeRepo, fakeCards, {
      companion: companion as unknown as ImCompanionRouteDeps,
    });
    const userId = 'g/oc_team';
    const submit = (respondent: string, id: string, messageEffort?: 'max' | 'low' | 'high') => runner.runAgentTurn({
      botContextId: appId, userId, userMessageId: id, text: '问题 ' + id, attachments: [], messageEffort,
      channelToolScope: {
        channel: 'feishu', chatKind: 'group', chatId: 'oc_team', threadId: '', respondent,
        botId: appId, laneUserId: userId, requesterIsOwner: false, triggerMessageId: id,
        companion: true, assertCurrent: vi.fn(), readGroupPolicy: () => DEFAULT_FEISHU_GROUP_BOT_POLICY,
        im: { getOwnerOpenId: () => 'ou_owner', getService: () => 'feishu', getBotAppId: () => appId } as never,
      },
    });
    await submit('ou_a', 'om_a', 'max');
    const h = harnesses.get('lane:im:feishu:cli_demo:g:oc_team')!;
    expect(h.send).toHaveBeenCalledOnce();
    await submit('ou_b', 'om_b', 'low');
    await submit('ou_c', 'om_c');
    for (const [i, effort] of ['xhigh', 'low', undefined].entries()) {
      await vi.waitFor(() => expect(h.send).toHaveBeenCalledTimes(i + 1));
      const options = h.send.mock.calls[i]![1];
      expect(options[MAIN_OWNED_SEND_CONTEXT].messageEffort).toEqual(effort ? { effort, model: 'bot-model' } : undefined);
      expect(options.toolsDisabled).toBe(true);
      h.emit({ type: 'done', data: null } as AgentEvent);
    }
    await submit('ou_b', 'om_d', 'high');
    await vi.waitFor(() => expect(JSON.stringify(mocks.im.sendText.mock.calls)).toContain('推理档位'));
    expect(h.send).toHaveBeenCalledTimes(3);
  });

  it.each([
    '给我介绍目前的项目中哪些系统有红点规则',
    '策划案中带有调优字样的文档优先级都更高，是对原有系统做出的调整。你能根据调优&优化需求文档的日期排序理清楚最新规则吗？',
  ])('lets a live Codex guest decide when to search for %s', async text => {
    const create = vi.mocked(getMaker().createSession);
    const original = create.getMockImplementation()!;
    create.mockImplementationOnce(async options => {
      const session = await original(options);
      Object.assign(session, { agentKind: 'codex', readOnlyTools: true });
      harnesses.get(session.id)!.send.mockImplementation(async (_message, opts) => {
        await opts.beforeProviderStart();
        await opts.onAccepted();
        return { accepted: true };
      });
      noteFeishuGroupRuntimeStarted(session.id);
      return session;
    });
    const appId = 'cli_demo';
    companion.readBinding.mockImplementation((id: string) => id === appId ? binding : null);
    runner = createTurnRunner({ ...fakeAdapter, channel: 'feishu' }, fakeRepo, fakeCards, {
      companion: companion as unknown as ImCompanionRouteDeps,
    });
    const userId = 'g/oc_team';
    const callApi = vi.fn(async () => ({ data: { items: [
      { space_id: '123', name: 'Group Wiki' }, { space_id: '456', name: 'Private Wiki' },
    ] } }));
    const policy = { ...DEFAULT_FEISHU_GROUP_BOT_POLICY,
      guestWiki: { chatId: 'oc_team', appId, companionId: 'bot-mimi', spaces: ['123'] } };
    await runner.runAgentTurn({
      botContextId: appId, userId, userMessageId: 'om_actual', text, attachments: [],
      channelToolScope: {
        channel: 'feishu', chatKind: 'group', chatId: 'oc_team', threadId: '', respondent: 'ou_reader',
        botId: appId, laneUserId: userId, requesterIsOwner: false, triggerMessageId: 'om_actual',
        companion: true, assertCurrent: vi.fn(), readGroupPolicy: () => policy,
        im: { callApi, getOwnerOpenId: () => 'ou_owner', getService: () => 'feishu', getBotAppId: () => appId } as never,
      },
    });
    const h = harnesses.get('lane:im:feishu:cli_demo:g:oc_team')!;
    const [message, options] = h.send.mock.calls[0]!;
    expect(message.content).toContain('cindy_group_read');
    expect(message.content).not.toContain('纯聊天');
    expect(options.toolsDisabled).toBe(true);
    expect(callApi).not.toHaveBeenCalled();
    const read = options[MAIN_OWNED_SEND_CONTEXT].guestRead;
    for (const args of [{ source: 'project', action: 'list' }, { source: 'wiki', action: 'write' },
      { source: 'wiki', action: 'list', path: '/admin' }]) await expect(read(args)).rejects.toThrow();
    expect(callApi).not.toHaveBeenCalled();
    const result = await read({ source: 'wiki', action: 'list' });
    expect(result).toContain('Group Wiki');
    expect(result).not.toContain('Private Wiki');
    policy.guestWiki.spaces = ['456'];
    await expect(read({ source: 'wiki', action: 'list' })).rejects.toThrow();
    expect(callApi).toHaveBeenCalledOnce();
    h.emit({ type: 'done', data: null } as AgentEvent);
  });

  function groupReaderFixture(roots: string[]) {
    const appId = 'cli_demo';
    const userId = 'g/oc_team';
    const routeKey = 'im:feishu:cli_demo:g:oc_team';
    const id = 'lane:' + routeKey;
    const scope = { appId, chatId: 'oc_team', companionId: 'bot-mimi' };
    const policy: FeishuGroupBotPolicy = { ...DEFAULT_FEISHU_GROUP_BOT_POLICY,
      guestProjects: { ...scope, roots }, guestWiki: { ...scope, spaces: 'all' } };
    const pages = Array.from({ length: 5 }, (_, index) => ({
      space_id: '123', node_token: 'WikiPage' + index, node_type: 'origin', obj_type: 'docx', obj_token: 'Object' + index,
      title: index === 0 ? '调优' : '优化', obj_edit_time: String(1735689600 + index),
    }));
    const callApi = vi.fn(async (request: { method: string; path: string; params?: { token?: string } }) => {
      if (request.method !== 'GET') throw new Error('unsupported');
      if (request.path.endsWith('/spaces')) return { data: { items: [{ space_id: '123', name: 'Team' }] } };
      if (request.path.endsWith('/nodes')) return { data: { items: pages } };
      if (request.path.endsWith('/get_node')) return { data: { node: pages.find(p => p.node_token === request.params?.token) } };
      if (request.path.endsWith('/raw_content')) return { data: { content: '红点规则'.repeat(1500) } };
      throw new Error('unsupported');
    });
    const maker = getMaker();
    const create = vi.mocked(maker.createSession);
    const original = create.getMockImplementation()!;
    const close = vi.fn(async (current: Session) => {
      if (harnesses.get(current.id)?.session === current) harnesses.delete(current.id);
      return 'closed';
    });
    Object.assign(maker, { closeSessionIfCurrent: close });
    mocks.dbSelect.mockImplementation(() => ({ from: () => ({ where: () => ({
      limit: async () => [{ ...botRows.get(id), status: 'active', agentKind: 'codex', workingDir: '/tmp/wd' }],
    }) }) }));
    create.mockImplementation(async options => {
      const id = options.id!;
      const routeKey = id.slice('lane:'.length);
      const existing = harnesses.get(id)?.session;
      const session = await original(options);
      if (session === existing) return session;
      const access = readChannelGroupPolicy(scope.companionId, id, routeKey);
      Object.assign(session, { agentKind: 'codex', readOnlyTools: !!access?.feishuGuestRead });
      harnesses.get(id)!.send.mockImplementation(async (_message, opts) => {
        await opts.beforeProviderStart();
        await opts.onAccepted();
        return { accepted: true };
      });
      noteFeishuGroupRuntimeStarted(id);
      return session;
    });
    companion.readBinding.mockImplementation((bot: string) => bot === appId ? binding : null);
    runner = createTurnRunner({ ...fakeAdapter, channel: 'feishu' }, fakeRepo, fakeCards, {
      companion: companion as unknown as ImCompanionRouteDeps,
    });
    let message = 0;
    const bound = { id: 'ou_owner' };
    function inputFor(respondent: string, text: string): Parameters<typeof runner.runAgentTurn>[0] {
      const owner = respondent === 'ou_owner';
      const userMessageId = 'om_group_' + ++message;
      return {
        botContextId: appId, userId, userMessageId, text, attachments: [],
        requesterIsOwner: owner, questionRespondentId: respondent,
        channelToolScope: {
          channel: 'feishu', chatKind: 'group', chatId: scope.chatId, threadId: '', respondent,
          botId: appId, laneUserId: userId, requesterIsOwner: owner, triggerMessageId: userMessageId,
          companion: true, assertCurrent: vi.fn(), readGroupPolicy: () => policy,
          im: { callApi, getOwnerOpenId: () => bound.id, getService: () => 'feishu', getBotAppId: () => appId } as never,
        },
      };
    }
    async function send(respondent: string, text: string) {
      const result = await runner.dispatchAgentTurn({
        ...inputFor(respondent, text), queueMode: 'external', beforeProviderStart: async () => {},
      });
      if (result.kind !== 'accepted') throw new Error(result.reason);
      const h = harnesses.get(id)!;
      const [input, options] = h.send.mock.calls.at(-1)!;
      const read = options[MAIN_OWNED_SEND_CONTEXT].guestRead;
      const query = async (args: object) => JSON.parse(await read(args));
      const finish = async () => {
        h.emit({ type: 'done', data: null } as AgentEvent);
        await result.terminal;
      };
      return { h, input, options, read, query, finish, terminal: result.terminal };
    }
    return { send, inputFor, bound, id, close, policy, callApi };
  }

  function managedGroup(withCards = false) {
    const cards: { id: string; kind: string; json: string; source: string }[] = [];
    const { inputFor, policy } = groupReaderFixture(['/work/client']);
    const log: string[] = [];
    const deliveries: string[] = [];
    const active = new Map<string, SessionHarness>();
    const access = new Map<string, string | undefined>();
    const sessions = new Map<string, string>();
    let failMember = '';
    let mainPeak = 0;
    let workerPeak = 0;
    let generation = 0;
    const busy = vi.fn(() => false);
    const prepare = vi.fn(async (event: IMMessageEvent) => ({ agentText: event.text }));
    const adapter: ImChannelAdapter = {
      ...fakeAdapter, channel: 'feishu', prepareAgentTurnText: prepare,
      channelToolScopeFor(event) {
        const scope = inputFor(event.speaker!.id, event.text).channelToolScope!;
        return { ...scope, triggerMessageId: event.messageId, laneUserId: event.senderId,
          chatId: event.chatId, threadId: event.senderId.split('/')[2] ?? '',
          assertCurrent: event.assertCurrent } as typeof scope;
      },
    };
    runner = createTurnRunner(adapter, fakeRepo, fakeCards, { companion: companion as unknown as ImCompanionRouteDeps });
    const maker = getMaker();
    const create = vi.mocked(maker.createSession);
    const original = create.getMockImplementation()!;
    create.mockImplementation(async opts => {
      const id = opts.id!;
      const settings = readChannelGroupPolicy('bot-mimi', id, id.slice(5));
      if (settings?.senderId === failMember) {
        log.push('failed');
        throw new Error('private startup details');
      }
      const session = await original(opts);
      const h = harnesses.get(id)!;
      vi.mocked(session.isTurnRunning).mockImplementation(busy);
      h.send.mockImplementation(async (message, opts) => {
        opts!.onTurnReserved?.(++generation);
        await opts!.beforeProviderStart!();
        await opts!.onAccepted!();
        const label = String(message.content).trim().slice(-1);
        log.push('start ' + label);
        active.set(label, h);
        access.set(label, settings?.senderId);
        sessions.set(label, id);
        const workers = [...active.values()].filter(v => v.session.id.includes('feishu-job:')).length;
        workerPeak = Math.max(workerPeak, workers);
        mainPeak = Math.max(mainPeak, active.size - workers);
        return { accepted: true };
      });
      return session;
    });
    let receive!: (event: IMMessageEvent) => void;
    createMessageHandler(adapter, {} as never, runner)({
      ...adapter.im, onMessage(fn) { receive = fn; return () => {}; },
    });
    const stored = new Map<string, string>();
    const queue = createGroupDispatch<string>({
      prefix: 'test', current: () => true, identity: () => binding, authority: () => JSON.stringify(policy),
      secrets: {
        isAvailable: () => true,
        write: (key, data) => !!stored.set(key, data), remove: key => stored.delete(key),
        read: key => stored.get(key) ?? null,
        readResult: key => stored.has(key) ? { kind: 'value', value: stored.get(key)! } : { kind: 'missing' },
      },
      warn: vi.fn(),
      cards: withCards ? {
        resultOnly: () => false,
        async create(o, card, _uuid, check) {
          check();
          const id = 'card-' + o.message;
          cards.push({ id, kind: 'create', json: JSON.stringify(card), source: [o.chat, o.thread, o.message].join('/') });
          return id;
        },
        async patch(o, id, card, check) {
          check();
          cards.push({ id, kind: 'patch', json: JSON.stringify(card), source: [o.chat, o.thread, o.message].join('/') });
          return true;
        },
      } : undefined,
      async prepare(origin, text, request) {
        receive({ channelName: 'feishu', senderId: 'g/' + origin.chat + '/' + origin.thread,
          contextId: origin.app, invoked: true, text, attachments: [], unsupported: [], chatId: origin.chat,
          messageId: origin.message, speaker: { id: origin.sender, isOwner: origin.sender === 'ou_owner', name: '' },
          raw: { message: { message_type: 'text', content: JSON.stringify({ text }) } },
          feishuRequest: request, assertCurrent: request.check });
        return true;
      },
      async reply(origin, text, uuid, check) {
        check();
        deliveries.push([origin.chat, origin.thread, origin.message, text].join('/'));
        return uuid;
      },
    });
    const submit = (label: string, text: string, sender = 'ou_member', chat = 'oc_team', thread = 'omt_topic') =>
      queue.submit({ app: 'cli_demo', service: 'feishu', sender, chat, thread, message: 'om_' + label }, text);
    const done = (label: string) => {
      const h = active.get(label)!;
      active.delete(label);
      log.push('done ' + label);
      h.emit({ type: 'text', data: { text: 'answer ' + label, isFinal: true } } as AgentEvent);
      h.emit({ type: 'done', data: {} } as AgentEvent);
    };
    return { queue, submit, done, active, deliveries, access, sessions, log, policy, busy, prepare, cards,
      fail: (sender: string) => { failMember = sender; }, peaks: () => [workerPeak, mainPeak] };
  }

  it('defers 54 busy attempts without toggling the processing reaction and clears it once after admission', async () => {
    vi.useFakeTimers();
    const f = managedGroup();
    try {
      f.busy.mockReturnValue(true);
      const id = f.submit('X', '短问 X');
      expect(f.submit('X', '短问 X')).toBe(id);
      await vi.advanceTimersByTimeAsync(26_750);
      expect(f.prepare).toHaveBeenCalledTimes(54);
      expect(f.active.size).toBe(0);
      expect(mocks.im.reactToMessage).not.toHaveBeenCalled();
      expect(mocks.im.removeMessageReaction).not.toHaveBeenCalled();
      f.busy.mockReturnValue(false);
      await vi.advanceTimersByTimeAsync(500);
      expect(f.log).toEqual(['start X']);
      expect(mocks.im.reactToMessage).toHaveBeenCalledExactlyOnceWith('om_X', '👀');
      f.done('X');
      await vi.advanceTimersByTimeAsync(500);
      expect(f.deliveries).toEqual(['oc_team/omt_topic/om_X/answer X']);
      expect(mocks.im.removeMessageReaction).toHaveBeenCalledExactlyOnceWith('om_X', '👀');
      expect(f.submit('X', '短问 X')).toBe(id);
      expect(mocks.im.reactToMessage).toHaveBeenCalledOnce();
    } finally {
      f.queue.close();
      vi.useRealTimers();
    }
  });

  it('routes two independent worker cards through real turns, keeping public openers and filtering private events', async () => {
    vi.useFakeTimers();
    const f = managedGroup(true);
    try {
      f.submit('A', '写代码实现功能 A');
      f.submit('B', '深入排查故障 B', 'ou_second');
      f.submit('C', '普通群友的问题 C');
      f.submit('D', '下一条 D', 'ou_second');
      await vi.advanceTimersByTimeAsync(1);
      expect(f.log).toEqual(['start A', 'start B', 'start C']);
      for (const label of ['A', 'B']) {
        const session = f.active.get(label)!;
        session.emit({ type: 'thinking', data: { text: 'private reasoning' } } as AgentEvent);
        session.emit({ type: 'text', data: { text: '我先核对 ' + label, isFinal: true } } as AgentEvent);
        session.emit({ type: 'tool_use', data: {
          toolName: 'private_tool', toolUseId: label, input: { file: 'private_path' },
        } } as AgentEvent);
      }
      await vi.advanceTimersByTimeAsync(5);
      expect(f.deliveries).toEqual(['oc_team/omt_topic/om_A/我先核对 A', 'oc_team/omt_topic/om_B/我先核对 B']);
      expect(f.cards.map(c => c.id)).toEqual(['card-om_A', 'card-om_B']);
      f.done('C');
      await vi.advanceTimersByTimeAsync(10);
      expect(f.peaks()).toEqual([2, 1]);
      expect(f.active.has('D')).toBe(true);
      const a = f.active.get('A')!;
      a.emit({ type: 'text', data: { text: 'private generation' }, sessionTurnGeneration: -1 } as AgentEvent);
      a.emit({ type: 'text', data: { text: 'private wake' }, turnOrigin: { kind: 'scheduler' } } as AgentEvent);
      a.emit({ type: 'tool_use', data: { toolName: 'private_next', toolUseId: 'step-2', input: {} } } as AgentEvent);
      await vi.advanceTimersByTimeAsync(1600);
      expect(f.cards.filter(c => c.kind === 'patch').map(c => c.id)).toEqual(['card-om_A']);
      for (const label of ['B', 'A', 'D']) {
        f.done(label);
        await vi.advanceTimersByTimeAsync(1);
      }
      await vi.advanceTimersByTimeAsync(7000);
      expect(f.cards.filter(c => c.json.includes('answer ')).map(c => [c.kind, c.id, c.source])).toEqual([
        ['create', 'card-om_C', 'oc_team/omt_topic/om_C'],
        ['patch', 'card-om_B', 'oc_team/omt_topic/om_B'],
        ['patch', 'card-om_A', 'oc_team/omt_topic/om_A'],
        ['create', 'card-om_D', 'oc_team/omt_topic/om_D'],
      ]);
      for (const c of f.cards.filter(c => c.json.includes('answer '))) {
        expect(c.json).toContain('answer ' + c.id.slice(-1));
      }
      expect(f.cards).toHaveLength(7);
      expect(JSON.stringify(f.cards)).not.toMatch(/private|我先核对/);
      expect(f.deliveries).toHaveLength(2);
      expect(mocks.im.reactToMessage).toHaveBeenCalledTimes(4);
      expect(mocks.im.removeMessageReaction).toHaveBeenCalledTimes(4);
      expect(mocks.im.startStreamingText).not.toHaveBeenCalled();
      expect(mocks.im.sendText).not.toHaveBeenCalled();
    } finally {
      f.queue.close();
      vi.useRealTimers();
    }
  });

  it('cleans up a slow acknowledgement once after cancel without toggling it on late events', async () => {
    let release!: (id: string) => void;
    mocks.im.reactToMessage.mockImplementationOnce(() => new Promise(resolve => { release = resolve; }));
    const f = managedGroup();
    try {
      f.submit('X', '短问 X');
      await vi.waitFor(() => expect(f.active.has('X')).toBe(true));
      expect(mocks.im.reactToMessage).toHaveBeenCalledOnce();
      f.queue.close();
      release('own-reaction');
      await vi.waitFor(() => expect(mocks.im.removeMessageReaction).toHaveBeenCalledExactlyOnceWith('om_X', 'own-reaction'));
      f.done('X');
      expect(mocks.im.reactToMessage).toHaveBeenCalledOnce();
      expect(mocks.im.removeMessageReaction).toHaveBeenCalledOnce();
    } finally { f.queue.close(); }
  });

  it('honors disabled automatic reactions and does not react on a rejected admission', async () => {
    mocks.im.allowsAutomaticReactions.mockReturnValueOnce(false);
    const f = managedGroup();
    try {
      f.fail('ou_other');
      f.submit('A', '短问 A', 'ou_other');
      f.submit('B', '短问 B');
      await vi.waitFor(() => expect(f.active.has('B')).toBe(true));
      f.done('B');
      await vi.waitFor(() => expect(f.deliveries).toHaveLength(2));
      expect(mocks.im.reactToMessage).not.toHaveBeenCalled();
      expect(mocks.im.removeMessageReaction).not.toHaveBeenCalled();
    } finally { f.queue.close(); }
  });

  it('overlaps two real worker lanes, answers short input first and serializes the main lane', async () => {
    const f = managedGroup();
    try {
      const first = f.submit('A', '写代码实现功能 A');
      expect(f.submit('A', '写代码实现功能 A')).toBe(first);
      expect(f.submit('B', '深入排查故障 B', 'ou_second')).not.toBe(first);
      f.submit('C', '进度如何 C');
      f.submit('D', '如何写代码 D');
      await vi.waitFor(() => expect(f.log).toEqual(['start A', 'start B', 'start C']));
      expect(f.access).toEqual(new Map([['A', 'ou_member'], ['B', 'ou_second'], ['C', 'ou_member']]));
      expect(new Set(f.sessions.values()).size).toBe(3);
      f.done('C');
      await vi.waitFor(() => expect(f.active.has('D')).toBe(true));
      expect(f.deliveries).toEqual(['oc_team/omt_topic/om_C/answer C']);
      expect(f.peaks()).toEqual([2, 1]);
      f.active.get('D')!.emit({ type: 'done', data: {}, sessionTurnGeneration: 3 });
      f.active.get('D')!.emit({ type: 'text', data: { text: 'unrelated' }, turnOrigin: { kind: 'scheduler' } });
      f.done('B');
      f.done('A');
      f.done('D');
      await vi.waitFor(() => expect(f.deliveries).toEqual(['C', 'B', 'A', 'D'].map(x => 'oc_team/omt_topic/om_' + x + '/answer ' + x)));
      expect(f.sessions.get('C')).toBe(f.sessions.get('D'));
      expect(f.submit('A', '写代码实现功能 A')).toBe(first);
      expect(mocks.im.startStreamingText).not.toHaveBeenCalled();
      expect(mocks.im.sendText).not.toHaveBeenCalled();
    } finally { f.queue.close(); }
  });

  it('isolates other groups, topics and revoked queued inputs', async () => {
    const f = managedGroup();
    try {
      f.submit('A', '短问 A');
      f.submit('B', '短问 B', 'ou_second');
      f.submit('C', '短问 C', 'ou_other', 'oc_other');
      f.submit('D', '短问 D', 'ou_second', 'oc_team', 'omt_other');
      await vi.waitFor(() => expect([...f.active.keys()].sort()).toEqual(['A', 'C', 'D']));
      f.done('C');
      f.done('D');
      await vi.waitFor(() => expect(f.deliveries).toHaveLength(2));
      expect(f.deliveries).toContain('oc_other/omt_topic/om_C/answer C');
      expect(f.deliveries).toContain('oc_team/omt_other/om_D/answer D');
      f.policy.guestProjects = undefined;
      f.done('A');
      await vi.waitFor(() => expect(f.deliveries).toHaveLength(4));
      expect(f.deliveries.slice(-2).every(value => value.includes('群设置已变更'))).toBe(true);
      expect(f.log).not.toContain('start B');
    } finally { f.queue.close(); }
  });

  it('pins an intervening task receipt and a failed member switch to their own parents and continues', async () => {
    const f = managedGroup();
    try {
      f.fail('ou_other');
      f.submit('W', '运行测试 W', 'ou_owner');
      f.submit('1', '第一个问题 1', 'ou_owner');
      f.submit('2', '第二个问题 2', 'ou_other');
      f.submit('3', '第三个问题 3', 'ou_third');
      await vi.waitFor(() => expect(f.log).toEqual(['start W', 'start 1']));
      runner.attachSessionOutput(f.active.get('1')!.session, 'g/oc_team/omt_topic', {
        attached: false, companionChannel: true,
      }, 'other-task');
      f.done('W');
      await vi.waitFor(() => expect(f.deliveries).toEqual(['oc_team/omt_topic/om_W/answer W']));
      f.done('1');
      await vi.waitFor(() => expect(f.active.has('3'), JSON.stringify(f.deliveries)).toBe(true));
      expect(f.log).toEqual(['start W', 'start 1', 'done W', 'done 1', 'failed', 'start 3']);
      expect(f.access.get('3')).toBe('ou_third');
      f.done('3');
      await vi.waitFor(() => expect(f.deliveries).toEqual([
        'oc_team/omt_topic/om_W/answer W', 'oc_team/omt_topic/om_1/answer 1',
        'oc_team/omt_topic/om_2/本次请求未派发，会话准备失败。请重新 @ 机器人发送这条消息。',
        'oc_team/omt_topic/om_3/answer 3',
      ]));
      expect(mocks.im.sendText).not.toHaveBeenCalled();
    } finally { f.queue.close(); }
  });

  it('rechecks a queued member request before preparing a runtime and dispatches the following valid request', async () => {
    const { id, inputFor, policy, callApi } = groupReaderFixture(['/work/client']);
    await runner.runAgentTurn(inputFor('ou_one', 'first'));
    const first = harnesses.get(id)!;
    await runner.runAgentTurn(inputFor('ou_two', 'stale'));
    delete policy.guestProjects;
    await runner.runAgentTurn(inputFor('ou_two', 'current'));
    expect(first.send).toHaveBeenCalledOnce();
    first.emit({ type: 'done', data: null } as AgentEvent);
    await vi.waitFor(() => expect(JSON.stringify(mocks.im.sendText.mock.calls)).toContain('本群设置已更新'));
    await vi.waitFor(() => expect(harnesses.get(id)).not.toBe(first));
    const latest = harnesses.get(id)!;
    await vi.waitFor(() => expect(latest.send).toHaveBeenCalledOnce());
    const [input, options] = latest.send.mock.calls[0]!;
    expect(input.content).toContain('current');
    expect(input.content).not.toContain('stale');
    expect(input.content).toContain('本群未共享本地仓库');
    const read = options[MAIN_OWNED_SEND_CONTEXT].guestRead;
    await expect(read({ source: 'project', action: 'list' })).rejects.toThrow();
    expect(await read({ source: 'wiki', action: 'list' })).toContain('Team');
    expect(callApi).toHaveBeenCalledOnce();
    latest.emit({ type: 'done', data: null } as AgentEvent);
  });

  it('keeps valid explicit folders independent of a foreign Wiki grant and invalidates both on identity change', async () => {
    const root = await realpath(await mkdtemp(path.join(tmpdir(), 'im-reads-')));
    try {
      const { send, policy, callApi, bound } = groupReaderFixture([root]);
      delete policy.guestProjects;
      policy.projectDir = root;
      policy.guestWiki = { ...policy.guestWiki!, chatId: 'oc_other' };
      const guest = await send('ou_one', '查项目');
      expect((await guest.query({ source: 'project', action: 'list' })).repos).toHaveLength(1);
      await expect(guest.read({ source: 'wiki', action: 'list' })).rejects.toThrow();
      expect(callApi).not.toHaveBeenCalled();
      bound.id = 'ou_changed';
      await expect(guest.read({ source: 'project', action: 'list' })).rejects.toThrow();
      await guest.finish();
      policy.projectDir = null;
      const none = await send('ou_two', '有共享项目吗');
      expect(none.read).toBeUndefined();
      expect(none.input.content).not.toContain('cindy_group_read');
      expect(none.options.toolsDisabled).toBe(true);
      await none.finish();
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it('rebuilds an old group lane, reads both repositories and Wiki, isolates senders and honors queued revocation', async () => {
    const scratch = await realpath(await mkdtemp(path.join(tmpdir(), 'im-reads-')));
    try {
      const roots = ['client', 'server'].map(name => path.join(scratch, name));
      const files = ['Badge.cs', 'badge.go'];
      for (const [index, root] of roots.entries()) {
        await mkdir(root);
        await writeFile(path.join(root, files[index]!), '红点规则\n'.repeat(1700));
      }
      const { id, send, policy, close, callApi } = groupReaderFixture(roots);
      const old = makeSessionHarness(id);
      harnesses.set(id, old);
      const first = await send('ou_one', '按日期梳理调优和优化需求文档，哪些红点规则被后来的需求改了？请附原文链接。最后告诉我现在的红点规则。');
      expect(old.send).not.toHaveBeenCalled();
      expect(close).toHaveBeenCalledOnce();
      expect(first.options.toolsDisabled).toBe(true);
      expect(first.input.content).toContain('cindy_group_read');
      expect(first.input.content).toContain('项目仓库');
      expect(first.input.content).toContain('云文档');
      const list = { action: 'list', source: 'project' };
      const wiki = { action: 'list', source: 'wiki' };
      const [projects, spaces, hits] = await Promise.all([first.query(list), first.query(wiki),
        first.query({ ...list, action: 'search', query: '红点' })]);
      expect(projects.repos).toEqual([{ repo: 1, name: 'client' }, { repo: 2, name: 'server' }]);
      expect(spaces.spaces).toEqual([{ space: '123', name: 'Team' }]);
      expect(hits.matches).toMatchObject([{ repo: 1, path: files[0] }, { repo: 2, path: files[1] }]);
      for (const hit of hits.matches) {
        const request = { source: 'project', action: 'read', repo: hit.repo, path: hit.path };
        const start = await first.query(request);
        expect(start.nextOffset).toBeGreaterThan(0);
        expect((await first.query({ ...request, offset: start.nextOffset })).text).toContain('红点');
        for (const file of ['../other.cs', '.env', 'credentials.json']) {
          expect((await first.query({ ...request, path: file })).error).toBeTruthy();
        }
      }
      await expect(first.read({ ...list, action: 'write' })).rejects.toThrow();
      const search = { ...wiki, action: 'search', space: '123', query: '调优' };
      expect((await first.query(search)).pages).toMatchObject([{ title: '调优' }]);
      const body = { ...search, body: true, query: '红点' };
      const matches = await first.query(body);
      expect(matches.pages).toHaveLength(4);
      expect((await first.query({ ...body, offset: matches.nextOffset })).pages).toHaveLength(1);
      const page = { ...wiki, action: 'read', url: matches.pages[0].url };
      expect(page.url).toBe('https://www.feishu.cn/wiki/WikiPage3');
      const beginning = await first.query(page);
      expect((await first.query({ ...page, offset: beginning.nextOffset })).text).toContain('红点');
      await first.finish();
      const follow = await send('ou_one', '后来又改了什么？');
      expect(follow.h).toBe(first.h);
      await expect(first.read(list)).rejects.toThrow();
      expect((await follow.query(list)).repos).toHaveLength(2);
      await follow.finish();
      const other = await send('ou_two', '还有吗？');
      expect(other.h).not.toBe(first.h);
      expect((await other.query(list)).repos).toHaveLength(2);
      await other.finish();
      const owner = await send('ou_owner', '核查');
      expect(owner.h).not.toBe(other.h);
      expect(owner.read).toBeUndefined();
      expect(owner.options.toolsDisabled).not.toBe(true);
      await owner.finish();
      const guest = await send('ou_one', '继续');
      expect(guest.h).not.toBe(owner.h);
      expect(guest.options.toolsDisabled).toBe(true);
      callApi.mockClear();
      const pending = [guest.query(wiki), guest.query(wiki)];
      delete policy.guestProjects;
      expect(await Promise.allSettled(pending)).toMatchObject([{ status: 'rejected' }, { status: 'rejected' }]);
      expect(callApi).toHaveBeenCalledOnce();
      await guest.finish();
      const remaining = await send('ou_one', '还有哪些文档？');
      expect(remaining.h).not.toBe(guest.h);
      expect(remaining.input.content).toContain('本群未共享本地仓库');
      await expect(remaining.query(list)).rejects.toThrow();
      expect((await remaining.query(wiki)).spaces).toHaveLength(1);
      await remaining.finish();
    } finally {
      await rm(scratch, { recursive: true, force: true });
    }
  });

  it.each([{ httpStatus: 429 }, { httpStatus: 400, code: 99991400 }])(
    'stops queued Wiki calls on rate limit %j and retains project reads', async failure => {
      const root = await realpath(await mkdtemp(path.join(tmpdir(), 'im-reads-')));
      try {
        const { send, callApi } = groupReaderFixture([root]);
        callApi.mockRejectedValueOnce(failure);
        const guest = await send('ou_one', '红点规则');
        const wiki = { source: 'wiki', action: 'list' };
        const limited = await Promise.all([guest.query(wiki), guest.query(wiki)]);
        expect(limited).toEqual([{ error: 'WIKI_RATE_LIMITED' }, { error: 'WIKI_RATE_LIMITED' }]);
        expect(callApi).toHaveBeenCalledOnce();
        expect((await guest.query({ source: 'project', action: 'list' })).repos).toHaveLength(1);
        await guest.finish();
        callApi.mockRejectedValueOnce({ httpStatus: 403, code: 99991672 });
        const next = await send('ou_one', '重试');
        expect(await next.query(wiki)).toEqual({ error: 'FEISHU_READ_PERMISSION_REQUIRED' });
        await next.finish();
      } finally {
        await rm(root, { recursive: true, force: true });
      }
    },
  );

  it('preserves Wiki lookup when a shared folder goes offline and rejects inaccessible direct targets', async () => {
    const { send, callApi } = groupReaderFixture([path.join(tmpdir(), 'absent-folder', 'project')]);
    const guest = await send('ou_one', '项目和文档');
    expect(await guest.query({ source: 'project', action: 'list' })).toEqual({ error: 'PROJECT_READ_UNAVAILABLE' });
    for (const httpStatus of [403, 404, 410]) {
      callApi.mockRejectedValueOnce({ httpStatus });
      await expect(guest.query({ source: 'wiki', action: 'read', token: 'WikiPage0' })).rejects.toThrow('FEISHU_GUEST_DENIED');
    }
    expect((await guest.query({ source: 'wiki', action: 'list' })).spaces).toHaveLength(1);
    await guest.finish();
  });

  it('reports an interrupted Codex guest query to the group and caller without replaying the request', async () => {
    const { send, callApi, policy } = groupReaderFixture(['/work/client']);
    delete policy.guestWiki;
    const guest = await send('ou_one', '红点规则');
    expect(guest.input.content).toContain('本群未共享知识库');
    expect(guest.read).toBeTypeOf('function');
    guest.h.emit({ type: 'error', data: {
      isTerminal: true, reason: 'codex_reasoning_stalled', message: 'Please retry.',
    } } as AgentEvent);
    await expect(guest.terminal).resolves.toMatchObject({
      kind: 'error', errorCode: 'codex_reasoning_stalled', text: expect.stringContaining('重新 @ 机器人'),
    });
    expect(mocks.im.sendText).toHaveBeenCalledOnce();
    expect(mocks.im.sendText.mock.calls[0]![1]).toContain('模型推理停滞');
    expect(guest.h.send).toHaveBeenCalledOnce();
    expect(callApi).not.toHaveBeenCalled();
    await expect(guest.read({ source: 'project', action: 'list' })).rejects.toThrow();
  });

  it('passes only read-only Wiki references to a verified group member while leaving all agent tools disabled', async () => {
    const create = vi.mocked(getMaker().createSession);
    const original = create.getMockImplementation()!;
    create.mockImplementationOnce(async options => {
      const session = await original(options);
      noteFeishuGroupRuntimeStarted(session.id);
      return session;
    });
    const appId = 'cli_demo';
    companion.readBinding.mockImplementation((id: string) => id === appId ? binding : null);
    runner = createTurnRunner({ ...fakeAdapter, channel: 'feishu' }, fakeRepo, fakeCards, {
      companion: companion as unknown as ImCompanionRouteDeps,
    });
    const userId = 'g/oc_team';
    const callApi = vi.fn(async () => ({ data: { items: [
      { space_id: '123', name: 'Group Wiki' }, { space_id: '456', name: 'Private Wiki' },
    ] } }));
    await runner.runAgentTurn({
      botContextId: appId, userId, userMessageId: 'om_member', text: '列出知识库', attachments: [],
      channelNoteSource: { chatKind: 'group', toolsHint: 'cindy_feishu_bot' },
      agentText: 'Earlier context: https://team.feishu.cn/wiki/PrivatePage\n列出知识库',
      channelToolScope: {
        channel: 'feishu', chatKind: 'group', chatId: 'oc_team', threadId: '',
        botId: appId, laneUserId: userId, requesterIsOwner: false, triggerMessageId: 'om_member',
        companion: true, respondent: 'ou_member', assertCurrent: vi.fn(),
        im: { callApi, getOwnerOpenId: () => 'ou_owner', getService: () => 'feishu', getBotAppId: () => appId } as never,
        readGroupPolicy: () => ({
          ...DEFAULT_FEISHU_GROUP_BOT_POLICY,
          guestWiki: { chatId: 'oc_team', appId, companionId: 'bot-mimi', spaces: ['123'] },
        }),
      },
    });
    const h = harnesses.get('lane:im:feishu:cli_demo:g:oc_team')!;
    expect(callApi.mock.calls).toEqual([[{ method: 'GET', path: '/open-apis/wiki/v2/spaces', params: { page_size: 50 } }]]);
    expect(h.send).toHaveBeenCalledOnce();
    const [message, options] = h.send.mock.calls[0]!;
    expect(message.content).toContain('Group Wiki');
    expect(message.content).not.toContain('Private Wiki');
    expect(message.content).not.toContain('cindy_feishu_bot');
    expect(options?.toolsDisabled).toBe(true);
    h.emit({ type: 'done', data: null } as AgentEvent);
  });

  it('limits the channel hint and reports a stalled guest turn without retrying the wiki request', async () => {
    const create = vi.mocked(getMaker().createSession);
    const original = create.getMockImplementation()!;
    create.mockImplementationOnce(async options => {
      const session = await original(options);
      noteFeishuGroupRuntimeStarted(session.id);
      return session;
    });
    runner = createTurnRunner({ ...fakeAdapter, channel: 'feishu' }, fakeRepo, fakeCards, {
      companion: companion as unknown as ImCompanionRouteDeps,
    });
    const userId = 'g/oc_team';
    await runner.runAgentTurn({
      botContextId: BOT_CONTEXT, userId, userMessageId: 'om_wiki', text: '请从知识库挑选内容加入记忆',
      attachments: [], requesterIsOwner: false,
      channelNoteSource: { chatKind: 'group', toolsHint: 'cindy_feishu_bot' },
      channelToolScope: {
        channel: 'feishu', chatKind: 'group', chatId: 'oc_team', threadId: '',
        botId: BOT_CONTEXT, laneUserId: userId, requesterIsOwner: false, triggerMessageId: 'om_wiki',
        companion: true, im: {} as never, respondent: 'member',
        readGroupPolicy: () => ({ ...DEFAULT_FEISHU_GROUP_BOT_POLICY, guestPermission: 'auto' }),
      },
    });
    const h = harnesses.get('lane:im:feishu:777:g:oc_team')!;
    expect(h.send).toHaveBeenCalledOnce();
    const content = h.send.mock.calls[0]![0].content;
    expect(content).toContain('私人长期记忆');
    expect(content).not.toContain('cindy_feishu_bot');
    h.emit({ type: 'error', data: {
      isTerminal: true, reason: 'codex_reasoning_stalled', message: 'Please retry.',
    } } as AgentEvent);
    await vi.waitFor(() => expect(mocks.im.sendText).toHaveBeenCalledOnce());
    expect(mocks.im.sendText.mock.calls[0]![1]).toContain('模型推理停滞');
    expect(mocks.im.sendText.mock.calls[0]![1]).toContain('重新 @ 机器人');
    expect(mocks.im.sendText.mock.calls[0]![1]).not.toMatch(/权限|私人记忆/);
    expect(h.send).toHaveBeenCalledOnce();
  });

  it('routes private topic scopes to independent durable companion lanes', async () => {
    runner = createTurnRunner({ ...fakeAdapter, channel: 'feishu',
      companionLane: (userId, scopeKey) => scopeKey
        ? { kind: 'direct-topic', userId, scopeKey } : { kind: 'owner-dm' },
    }, fakeRepo, fakeCards, { companion: companion as unknown as ImCompanionRouteDeps });
    for (const topic of ['a', 'b']) {
      const scopeKey = 'feishu-topic:om_' + topic + ':omt_' + topic + ':oc_private';
      await runner.runAgentTurn({ botContextId: BOT_CONTEXT, userId: OWNER, scopeKey,
        userMessageId: 'om_input_' + topic, text: 'verification', attachments: [], requesterIsOwner: true });
      expect(companion.resolveSession).toHaveBeenCalledWith(expect.objectContaining({
        target: expect.objectContaining({ kind: 'channel', routeKey: 'im:feishu:777:p:' + OWNER + ':' + scopeKey }),
      }));
    }
    expect(harnesses.has('mimi-main')).toBe(false);
  });

  it.each(['other-task', 'scheduler'] as const)('relays a cold private-topic %s result to its exact scope', async source => {
    const topic = 'feishu-topic:om_root:omt_topic:oc_private';
    const h = makeSessionHarness('cold-topic');
    runner.attachSessionOutput(h.session, topic, { attached: false, companionChannel: true },
      source === 'other-task' ? 'other-task' : undefined);
    const origin = source === 'scheduler' ? { kind: 'scheduler' as const, scheduleId: 'schedule', scheduleName: 'verification' } : undefined;
    h.emit({ type: 'text', data: { text: 'verification result' }, ...(origin ? { turnOrigin: origin } : {}) });
    h.emit({ type: 'done', data: {}, ...(origin ? { turnOrigin: origin } : {}) });
    await vi.waitFor(() => expect(mocks.im.startStreamingText).toHaveBeenCalledWith(topic, undefined, { threadTs: undefined }));
    expect(mocks.im.startStreamingText.mock.calls.every(call => call[0] === topic)).toBe(true);
    await runner.disposeOneSession('cold-topic');
  });

  it('routes a group and a topic into their own channel lanes with channel tools mounted', async () => {
    await runTurn('g/-100123');
    await runTurn('g/-100123/9');
    expect(companion.resolveSession).toHaveBeenNthCalledWith(1, {
      botId: 'bot-mimi',
      target: { kind: 'channel', routeKey: 'im:telegram:777:g:-100123', title: '[TG·群] 100123' },
      create: true,
    });
    expect(companion.resolveSession).toHaveBeenNthCalledWith(2, {
      botId: 'bot-mimi',
      target: { kind: 'channel', routeKey: 'im:telegram:777:g:-100123:t:9', title: '[TG·群] 0123/9' },
      create: true,
    });
    expect(fakeRepo.createSession).not.toHaveBeenCalled();
    expect(createSessionArgs.map((args) => args.id)).toEqual([
      'lane:im:telegram:777:g:-100123',
      'lane:im:telegram:777:g:-100123:t:9',
    ]);
    expect(createSessionArgs[0]!.vendorOptions).toEqual({ telegramChatId: 'g/-100123', source: 'telegram' });
    expect(createSessionArgs[0]!.title).toBeUndefined();
    const laneSend = harnesses.get('lane:im:telegram:777:g:-100123')!.send;
    expect(laneSend).toHaveBeenCalledWith(
      expect.objectContaining({ content: expect.not.stringContaining('<cindy_delivery_context>') }),
      expect.anything(),
    );
    expect(previewSwitchTarget).not.toHaveBeenCalled();
  });

  it('does not align bot sessions with the channel default route under the send lock', async () => {
    runner = createTurnRunner(fakeAdapter, fakeRepo, fakeCards, {
      companion: companion as unknown as ImCompanionRouteDeps,
      acquirePendingAgentSwitch,
    });
    mocks.dbSelect.mockImplementation(() => ({
      from: () => ({
        where: () => ({
          limit: async () => [{ ...botRows.get('mimi-main'), status: 'active' }],
        }),
      }),
    }));
    await runTurn(OWNER);
    expect(acquirePendingAgentSwitch).toHaveBeenCalledWith('mimi-main', { channelOwned: false });
    expect(companion.prepareSend.mock.invocationCallOrder[0]!)
      .toBeLessThan(acquirePendingAgentSwitch.mock.invocationCallOrder[0]!);
  });

  it('keeps the turn alive when the bot guard applies the pending agent switch and closes the live session', async () => {
    const listeners: Array<(event: MakerEvent) => void> = [];
    const switched = makeSessionHarness('mimi-main');
    harnesses.set('mimi-main', makeSessionHarness('mimi-main'));
    let live: Session | undefined;
    const base = mocks.getMaker() as {
      createSession: (args: { id?: string }) => Promise<Session>;
    };
    mocks.getMaker.mockReturnValue({
      createSession: base.createSession,
      recyclePiRuntimeIfResourcesDrifted: vi.fn(async () => false),
      getSession: vi.fn((id: string) => live ?? harnesses.get(id)?.session),
      on: vi.fn((listener: (event: MakerEvent) => void) => {
        listeners.push(listener);
        return () => undefined;
      }),
    });
    companion.prepareSend.mockImplementation(async () => {
      const old = harnesses.get('mimi-main')!.session;
      live = switched.session;
      for (const listener of [...listeners]) {
        listener({ type: 'session:closed', sessionId: 'mimi-main', session: old, reason: 'agent-switch' });
      }
      return null;
    });
    mocks.dbSelect.mockImplementation(() => ({
      from: () => ({
        where: () => ({
          limit: async () => [{ ...botRows.get('mimi-main'), status: 'active' }],
        }),
      }),
    }));
    const commitFinal = vi.fn(async () => undefined);
    runner = createTurnRunner({
      ...fakeAdapter, channel: 'imessage',
      output: { kind: 'chunked-text', im: fakeAdapter.im, commitFinal },
    }, fakeRepo, fakeCards, {
      companion: companion as unknown as ImCompanionRouteDeps,
      acquirePendingAgentSwitch,
    });

    await runTurn(OWNER);

    expect(harnesses.get('mimi-main')!.send).not.toHaveBeenCalled();
    expect(switched.send).toHaveBeenCalledTimes(1);
    for (const [, text] of mocks.im.sendText.mock.calls) expect(String(text)).not.toContain('❌');
    switched.emit({ type: 'text', data: { text: 'sample reply', isFinal: true } } as AgentEvent);
    switched.emit({ type: 'done', data: {} } as AgentEvent);
    await vi.waitFor(() => expect(commitFinal).toHaveBeenCalledOnce());
    expect(commitFinal).toHaveBeenCalledWith(expect.objectContaining({ userId: OWNER, text: 'sample reply', terminal: 'done' }));
    expect(runner.getMakerSessionById('mimi-main')).toBe(switched.session);
  });

  it('runs the shared pre-send context check between the bot guard and the send lock, and rebinds the refreshed session', async () => {
    harnesses.set('mimi-main', makeSessionHarness('mimi-main'));
    const listeners: Array<(event: MakerEvent) => void> = [];
    const rebuilt = makeSessionHarness('mimi-main');
    let live: Session | undefined;
    const base = mocks.getMaker() as {
      createSession: (args: { id?: string }) => Promise<Session>;
    };
    mocks.getMaker.mockReturnValue({
      recyclePiRuntimeIfResourcesDrifted: vi.fn(async () => false),
      createSession: vi.fn(async (args: { id?: string }) => {
        if (args.id === 'mimi-main' && live === null) {
          live = rebuilt.session;
          return rebuilt.session;
        }
        return base.createSession(args);
      }),
      getSession: vi.fn((id: string) => (live === null ? undefined : live ?? harnesses.get(id)?.session)),
      on: vi.fn((listener: (event: MakerEvent) => void) => {
        listeners.push(listener);
        return () => undefined;
      }),
    });
    const prepareUnhealthySession = vi.fn(async (sessionId: string) => {
      const old = harnesses.get('mimi-main')!.session;
      live = null as unknown as Session | undefined;
      for (const listener of [...listeners]) {
        listener({ type: 'session:closed', sessionId, session: old, reason: 'runtime-refresh' });
      }
    });
    mocks.dbSelect.mockImplementation(() => ({
      from: () => ({
        where: () => ({
          limit: async () => [{ ...botRows.get('mimi-main'), status: 'active', sdkSessionId: null }],
        }),
      }),
    }));
    runner = createTurnRunner(fakeAdapter, fakeRepo, fakeCards, {
      companion: companion as unknown as ImCompanionRouteDeps,
      acquirePendingAgentSwitch,
      prepareUnhealthySession,
    });

    await runTurn(OWNER);

    expect(prepareUnhealthySession).toHaveBeenCalledWith('mimi-main');
    expect(companion.prepareSend.mock.invocationCallOrder[0]!)
      .toBeLessThan(prepareUnhealthySession.mock.invocationCallOrder[0]!);
    expect(prepareUnhealthySession.mock.invocationCallOrder[0]!)
      .toBeLessThan(acquirePendingAgentSwitch.mock.invocationCallOrder[0]!);
    expect(harnesses.get('mimi-main')!.send).not.toHaveBeenCalled();
    expect(rebuilt.send).toHaveBeenCalledTimes(1);
    for (const [, text] of mocks.im.sendText.mock.calls) expect(String(text)).not.toContain('❌');
    expect(runner.getMakerSessionById('mimi-main')).toBe(rebuilt.session);
  });

  it.each([
    { route: 'companion', owner: true, optIn: true, forced: false },
    { route: 'companion', owner: false, optIn: true, forced: true },
    { route: 'companion', owner: undefined, optIn: true, forced: true },
    { route: 'companion', owner: true, optIn: false, forced: false },
    { route: 'unbound', owner: true, optIn: true, forced: false },
  ])('keeps the resolved-route permission boundary: %j', async ({ route, owner, optIn, forced }) => {
    if (route === 'unbound') binding = null;
    const policy: TurnPermissionPolicy = {
      origin: { kind: 'im', channel: 'wechat' },
      confirmationSurface: 'channel',
      forceConfirmToolCall: () => true,
    };
    await runner.runAgentTurn({
      botContextId: BOT_CONTEXT, userId: OWNER, userMessageId: 'permission-route',
      text: 'hello', attachments: [], requesterIsOwner: owner,
      turnPermissionPolicy: policy, inheritCompanionOwnerPermissions: optIn,
    });
    const id = route === 'companion' ? 'mimi-main' : legacyIdFor(BOT_CONTEXT, OWNER);
    const send = harnesses.get(id)!.send;
    expect(send).toHaveBeenCalledOnce();
    expect(send.mock.calls[0]![1]?.turnPermissionPolicy).toBe(forced ? policy : undefined);
  });

  it.each([
    { route: 'companion' },
    { route: 'channel' },
  ])('asks the owner before a guest reads Cindy memory, on a teammate task too: %j', async ({ route }) => {
    if (route === 'channel') binding = null;
    const policy: TurnPermissionPolicy = {
      origin: { kind: 'im', channel: 'telegram' },
      autoReviewContext: { requesterAuthority: 'guest', source: 'group' },
      confirmationSurface: 'channel',
      forceConfirmToolCall: () => false,
    };
    await runner.runAgentTurn({
      botContextId: BOT_CONTEXT, userId: OWNER, userMessageId: 'guest-memory',
      text: 'what do you know about the owner?', attachments: [], requesterIsOwner: false,
      turnPermissionPolicy: policy, inheritCompanionOwnerPermissions: true,
    });
    const id = route === 'companion' ? 'mimi-main' : legacyIdFor(BOT_CONTEXT, OWNER);
    const sent = harnesses.get(id)!.send.mock.calls[0]![1]?.turnPermissionPolicy;
    expect(sent?.forceConfirmToolCall('mcp__cindy_memory__call_tool', { name: 'memory_read', args: {} }))
      .toBe(true);
    expect(sent?.forceConfirmToolCall('Read', {})).toBe(false);
    expect(sent?.origin).toEqual(policy.origin);
  });

  it.each([
    { label: 'a group turn on the channel\'s own task', route: 'channel', chatKind: 'group', noted: true },
    { label: 'the owner\'s private chat', route: 'channel', chatKind: 'direct', noted: false },
    { label: 'a group turn on a teammate task', route: 'companion', chatKind: 'group', noted: true },
  ] as const)('marks the conversation as shared before the task starts: $label', async ({ route, chatKind, noted }) => {
    mocks.noteSharedChannelSession.mockClear();
    if (route === 'channel') binding = null;
    await runner.runAgentTurn({
      botContextId: BOT_CONTEXT, userId: OWNER, userMessageId: `lane-${route}-${chatKind}`,
      text: 'hello', attachments: [], requesterIsOwner: true,
      channelNoteSource: { chatKind },
    });
    if (noted) {
      expect(mocks.noteSharedChannelSession)
        .toHaveBeenCalledWith(route === 'companion' ? 'mimi-main' : legacyIdFor(BOT_CONTEXT, OWNER));
    } else {
      expect(mocks.noteSharedChannelSession).not.toHaveBeenCalled();
    }
  });

  it.each([
    { name: 'paused owner DM', userId: OWNER, owner: true, errorCode: 'TARGET_BOT_INACTIVE',
      says: 'Bot 当前未启用', hides: null },
    { name: 'no model, member in a new group', userId: 'g/-100123', owner: false, errorCode: 'NO_MODEL',
      says: '请稍后再试', hides: '模型' },
    { name: 'no model, owner in a new group', userId: 'g/-100123', owner: true, errorCode: 'NO_MODEL',
      says: '请稍后再试', hides: '模型' },
    { name: 'paused, member in a group', userId: 'g/-100123', owner: false, errorCode: 'BOT_UNAVAILABLE',
      says: 'Bot 当前未启用', hides: null },
    { name: 'resolver threw', userId: 'g/-100123', owner: false, errorCode: 'THROW',
      says: '请稍后再试', hides: 'db exploded' },
  ])('rejects instead of using the channel’s own routing: $name', async ({ userId, owner, errorCode, says, hides }) => {
    if (errorCode === 'THROW') companion.resolveSession.mockRejectedValue(new Error('db exploded'));
    else companion.resolveSession.mockResolvedValue({ ok: false, errorCode, message: '伙伴还没有可用模型' });
    for (const text of ['first', 'second']) {
      await runner.runAgentTurn({
        botContextId: BOT_CONTEXT, userId, userMessageId: `${userId}|${text}`, text, attachments: [],
        ...(owner ? { requesterIsOwner: true } : {}),
      });
    }
    expect(fakeRepo.createSession).not.toHaveBeenCalled();
    expect(createSessionArgs).toHaveLength(0);
    expect(mocks.persistUserMessage).not.toHaveBeenCalled();
    const notices = mocks.im.sendText.mock.calls.map(([, text]) => String(text));
    expect(notices).toHaveLength(2);
    for (const notice of notices) {
      expect(notice).toContain('伙伴现在接不了消息');
      expect(notice).toContain(says);
      if (hides) expect(notice).not.toContain(hides);
    }
    const warnings = mocks.logger.warn.mock.calls.filter(([msg]) =>
      String(msg).includes('rejecting instead of using the channel'));
    expect(warnings).toHaveLength(1);
  });

  it('keeps the delegated-group failure from #12116 instead of the unavailable notice', async () => {
    runner = createTurnRunner({ ...fakeAdapter, requiresCompanionLane: (userId) => userId === 'g/-100777' },
      fakeRepo, fakeCards, { companion: companion as unknown as ImCompanionRouteDeps });
    companion.resolveSession.mockResolvedValue({ ok: false, errorCode: 'TARGET_CANONICAL_UNAVAILABLE', message: 'changing' });
    await expect(runner.runAgentTurn({
      botContextId: BOT_CONTEXT, userId: 'g/-100777', userMessageId: 'delegated', text: 'hello', attachments: [],
    })).rejects.toThrow('GROUP_RECIPIENT_UNAVAILABLE');
    expect(companion.resolveSession).toHaveBeenCalledOnce();
    expect(mocks.im.sendText).not.toHaveBeenCalled();
    expect(fakeRepo.createSession).not.toHaveBeenCalled();

    companion.resolveSession.mockResolvedValue({ ok: false, errorCode: 'TARGET_BOT_INACTIVE', message: 'paused' });
    await runTurn('g/-100123');
    expect(mocks.im.sendText).toHaveBeenCalledWith('g/-100123', expect.stringContaining('Bot 当前未启用'), expect.anything());
    expect(fakeRepo.createSession).not.toHaveBeenCalled();
  });

  it('settles a companion-unavailable rejection even when the ack reaction never resolves', async () => {
    companion.resolveSession.mockResolvedValue({ ok: false, errorCode: 'TARGET_BOT_INACTIVE', message: 'paused' });
    vi.useFakeTimers({ toFake: ['setTimeout'] });
    try {
      let settled = false;
      const turn = runner.runAgentTurn({
        botContextId: BOT_CONTEXT, userId: OWNER, userMessageId: 'stalled-ack', text: 'hello', attachments: [],
        requesterIsOwner: true, ackReactionIdPromise: new Promise<string | null>(() => undefined),
      }).then(() => { settled = true; });
      await vi.advanceTimersByTimeAsync(2_000);
      expect(settled).toBe(true);
      await turn;
    } finally {
      vi.useRealTimers();
    }
    expect(mocks.im.sendText).toHaveBeenCalledWith(OWNER, expect.stringContaining('Bot 当前未启用'), expect.anything());
  });

  it.each([
    { name: 'recovers once the canonical task settles', recovers: true },
    { name: 'rejects when it stays unavailable', recovers: false },
  ])('retries a changing canonical task briefly: $name', async ({ recovers }) => {
    vi.useFakeTimers({ toFake: ['setTimeout'] });
    try {
      const changing = { ok: false, errorCode: 'TARGET_CANONICAL_UNAVAILABLE', message: '目标伙伴的主任务正在变化' };
      companion.resolveSession.mockResolvedValueOnce(changing).mockResolvedValueOnce(changing);
      if (!recovers) companion.resolveSession.mockResolvedValue(changing);
      const turn = runTurn(OWNER);
      await vi.advanceTimersByTimeAsync(1_000);
      await turn;
    } finally {
      vi.useRealTimers();
    }
    expect(companion.resolveSession).toHaveBeenCalledTimes(3);
    expect(fakeRepo.createSession).not.toHaveBeenCalled();
    if (recovers) {
      expect(harnesses.get('mimi-main')!.send).toHaveBeenCalledOnce();
    } else {
      expect(harnesses.has('mimi-main')).toBe(false);
      expect(mocks.im.sendText).toHaveBeenCalledWith(OWNER, expect.stringContaining('请稍后再试'), expect.anything());
    }
  });

  it('replies with a notice and does not send when the bot guard blocks the turn', async () => {
    companion.prepareSend.mockResolvedValue('Bot 当前未启用，请先恢复 Bot 后再发送消息');
    await runTurn(OWNER);
    expect(harnesses.has('mimi-main')).toBe(false);
    expect(createSessionArgs).toHaveLength(0);
    expect(mocks.im.sendText).toHaveBeenCalledWith(
      OWNER,
      expect.stringContaining('伙伴现在接不了消息'),
      expect.anything(),
    );
    expect(mocks.persistUserMessage).not.toHaveBeenCalled();
  });

  it('stops only an existing bot task and never creates one or touches the legacy row', async () => {
    companion.resolveSession.mockImplementation(async ({ create }: { create: boolean }) =>
      (create ? { ok: true, sessionId: 'mimi-main', created: false } : null));
    await expect(runner.stopActiveTurn({ botContextId: BOT_CONTEXT, userId: OWNER }))
      .resolves.toEqual({ stopped: false, droppedQueued: 0 });
    expect(companion.resolveSession).toHaveBeenCalledWith(expect.objectContaining({ create: false }));
    expect(fakeRepo.findActiveSession).not.toHaveBeenCalled();
  });

  it('`/new` rotates a group lane but never the owner’s canonical session', async () => {
    await runTurn('g/-100123');
    const before = 'lane:im:telegram:777:g:-100123';
    expect(harnesses.has(before)).toBe(true);

    await expect(runner.rotateCompanionLane!(BOT_CONTEXT, 'g/-100123')).resolves.toBe('rotated');
    expect(companion.archiveLane).toHaveBeenCalledWith('im:telegram:777:g:-100123');
    expect(harnesses.get(before)!.session.close).toHaveBeenCalled();
    expect(companion.resolveSession).toHaveBeenLastCalledWith(expect.objectContaining({ create: true }));

    await expect(runner.rotateCompanionLane!(BOT_CONTEXT, OWNER)).resolves.toBe('owner-dm');
    expect(companion.archiveLane).toHaveBeenCalledTimes(1);

    companion.resolveSession.mockResolvedValue({ ok: false, errorCode: 'TARGET_BOT_INACTIVE', message: 'paused' });
    await expect(runner.rotateCompanionLane!(BOT_CONTEXT, OWNER)).resolves.toEqual({
      unavailable: expect.stringContaining('Bot 当前未启用'),
    });

    binding = null;
    await expect(runner.rotateCompanionLane!(BOT_CONTEXT, 'g/-100123')).resolves.toBe('unbound');
  });

  it('exposes the bound bot only for connections that are handed over', () => {
    expect(runner.companionBotIdFor!(BOT_CONTEXT)).toBe('bot-mimi');
    expect(runner.companionBotIdFor!('other-bot')).toBeNull();
  });

  it('keeps `/ctr` takeover precedence above the companion route', async () => {
    mocks.bindingGet.mockReturnValue('desktop-sess-1');
    mocks.dbSelect.mockImplementation(() => ({
      from: () => ({
        where: () => ({
          limit: async () => [{
            id: 'desktop-sess-1', agentKind: 'cc', workingDir: '/tmp/desktop', model: 'claude-opus-4-7',
            effort: 'xhigh', permissionMode: 'auto', fastMode: false, sdkSessionId: 'sdk-1', status: 'active',
          }],
        }),
      }),
    }));
    await runTurn(OWNER);
    expect(companion.resolveSession).not.toHaveBeenCalled();
    expect(harnesses.get('desktop-sess-1')!.send).toHaveBeenCalledTimes(1);
  });

  describe('cold companion pre-dispatch subscription quota handling (#16251)', () => {
    const FUTURE_RESET_MS = Date.now() + 3_600_000;
    const quotaError = () =>
      new Error(
        `[SUBSCRIPTION_ACCOUNT_LIMITED] The task subscription account is waiting for its usage window to reset\nresetAtMs=${FUTURE_RESET_MS}\nsecret=sk-ant-do-not-leak`,
      );

    beforeEach(() => setMainLocale('zh-CN'));
    afterEach(() => setMainLocale('en'));

    it('surfaces sanitized localized quota copy with reset time and does not switch without authorization', async () => {
      const canUseModelGroupOverloadFallback = vi.fn(async () => false);
      const canUseBotRuntimeFallback = vi.fn(async () => false);
      const canSwitchAccount = vi.fn(async () => false);
      const prepareUnhealthySession = vi.fn(async () => false);
      const tryModelGroupOverloadFallback = vi.fn(async () => ({ outcome: 'unchanged' as const }));
      const onEarlyReject = vi.fn(async () => false);
      runner = createTurnRunner(fakeAdapter, fakeRepo, fakeCards, {
        companion: companion as unknown as ImCompanionRouteDeps,
        canUseModelGroupOverloadFallback,
        canUseBotRuntimeFallback,
        canSwitchAccount,
        prepareUnhealthySession,
        tryModelGroupOverloadFallback,
      });
      companion.prepareSend.mockRejectedValueOnce(quotaError());

      await runner.runAgentTurn({
        botContextId: BOT_CONTEXT,
        userId: OWNER,
        userMessageId: 'msg-16251-unauth',
        text: 'hello',
        attachments: [],
        requesterIsOwner: true,
        onEarlyReject,
      });

      expect(onEarlyReject).toHaveBeenCalledWith('SUBSCRIPTION_ACCOUNT_LIMITED', expect.any(String));
      expect(tryModelGroupOverloadFallback).not.toHaveBeenCalled();
      expect(prepareUnhealthySession).not.toHaveBeenCalled();
      expect(harnesses.has('mimi-main')).toBe(false);
      expect(mocks.im.sendText).toHaveBeenCalledTimes(1);
      const sentText = String(mocks.im.sendText.mock.calls[0]?.[1] ?? '');
      expect(sentText).not.toContain('内部出 bug 了');
      expect(sentText).not.toContain('SUBSCRIPTION_ACCOUNT_LIMITED');
      expect(sentText).not.toContain('sk-ant-do-not-leak');
      expect(sentText).not.toContain('resetAtMs=');
      expect(sentText).toContain('此任务使用的订阅账号用量已达上限');
      expect(sentText).toContain(formatSubscriptionResetTime(FUTURE_RESET_MS, 'zh-CN'));
    });

    it('switches once through authorized Smart Routing when a candidate exists and delivers only once', async () => {
      const canUseModelGroupOverloadFallback = vi.fn(async () => true);
      const canUseBotRuntimeFallback = vi.fn(async () => false);
      const canSwitchAccount = vi.fn(async () => true);
      const prepareUnhealthySession = vi.fn(async () => true);
      const tryModelGroupOverloadFallback = vi.fn(async () => {
        botRows.set('mimi-main', rowFor('mimi-main', { model: 'bot-model', permissionMode: 'ask' }));
        return { outcome: 'switched' as const, sourceSwitch: { from: 'Claude · A', to: 'Claude · B' } };
      });
      runner = createTurnRunner(fakeAdapter, fakeRepo, fakeCards, {
        companion: companion as unknown as ImCompanionRouteDeps,
        canUseModelGroupOverloadFallback,
        canUseBotRuntimeFallback,
        canSwitchAccount,
        prepareUnhealthySession,
        tryModelGroupOverloadFallback,
      });
      companion.prepareSend.mockRejectedValueOnce(quotaError()).mockResolvedValue(null);

      await runner.runAgentTurn({
        botContextId: BOT_CONTEXT,
        userId: OWNER,
        userMessageId: 'msg-16251-mg-ok',
        text: 'continue work',
        attachments: [],
        requesterIsOwner: true,
      });

      expect(tryModelGroupOverloadFallback).toHaveBeenCalledTimes(1);
      expect(tryModelGroupOverloadFallback).toHaveBeenCalledWith(
        'mimi-main',
        expect.objectContaining({
          hasImages: false,
          accountUnavailable: true,
          providerGroupExhausted: false,
          fallbackReason: 'usage-limit',
          allowBotFallback: false,
        }),
      );
      expect(tryModelGroupOverloadFallback.mock.invocationCallOrder[0]!)
        .toBeLessThan(prepareUnhealthySession.mock.invocationCallOrder[0]!);
      expect(harnesses.get('mimi-main')!.send).toHaveBeenCalledTimes(1);
      expect(mocks.im.sendText).not.toHaveBeenCalled();
    });

    it('stops with localized quota notice and does not loop when authorized Smart Routing has no candidates left', async () => {
      const tryModelGroupOverloadFallback = vi.fn(async () => ({ outcome: 'exhausted' as const }));
      const onEarlyReject = vi.fn(async () => false);
      runner = createTurnRunner(fakeAdapter, fakeRepo, fakeCards, {
        companion: companion as unknown as ImCompanionRouteDeps,
        canUseModelGroupOverloadFallback: vi.fn(async () => true),
        canUseBotRuntimeFallback: vi.fn(async () => false),
        tryModelGroupOverloadFallback,
      });
      companion.prepareSend.mockRejectedValueOnce(quotaError());

      await runner.runAgentTurn({
        botContextId: BOT_CONTEXT,
        userId: OWNER,
        userMessageId: 'msg-16251-mg-exhausted',
        text: 'hello',
        attachments: [],
        requesterIsOwner: true,
        onEarlyReject,
      });

      expect(onEarlyReject).toHaveBeenCalledWith('SUBSCRIPTION_ACCOUNT_LIMITED', expect.any(String));
      expect(tryModelGroupOverloadFallback).toHaveBeenCalledTimes(1);
      expect(harnesses.has('mimi-main')).toBe(false);
      expect(mocks.im.sendText).toHaveBeenCalledTimes(1);
      const sentText = String(mocks.im.sendText.mock.calls[0]?.[1] ?? '');
      expect(sentText).not.toContain('内部出 bug 了');
      expect(sentText).toContain('此任务使用的订阅账号用量已达上限');
      expect(sentText).toContain(formatSubscriptionResetTime(FUTURE_RESET_MS, 'zh-CN'));
    });

    it('fails over through authorized same-pool subscription account switch and delivers once', async () => {
      const prepareUnhealthySession = vi.fn(async () => true);
      const tryModelGroupOverloadFallback = vi.fn(async () => ({ outcome: 'unchanged' as const }));
      runner = createTurnRunner(fakeAdapter, fakeRepo, fakeCards, {
        companion: companion as unknown as ImCompanionRouteDeps,
        canUseModelGroupOverloadFallback: vi.fn(async () => false),
        canUseBotRuntimeFallback: vi.fn(async () => false),
        canSwitchAccount: vi.fn(async () => true),
        prepareUnhealthySession,
        tryModelGroupOverloadFallback,
      });
      companion.prepareSend.mockRejectedValueOnce(quotaError()).mockResolvedValue(null);

      await runner.runAgentTurn({
        botContextId: BOT_CONTEXT,
        userId: OWNER,
        userMessageId: 'msg-16251-pool-ok',
        text: 'hello pool',
        attachments: [],
        requesterIsOwner: true,
      });

      expect(prepareUnhealthySession).toHaveBeenCalled();
      expect(prepareUnhealthySession.mock.invocationCallOrder[0]!)
        .toBeLessThan(companion.prepareSend.mock.invocationCallOrder[1]!);
      expect(tryModelGroupOverloadFallback).not.toHaveBeenCalled();
      expect(harnesses.get('mimi-main')!.send).toHaveBeenCalledTimes(1);
      expect(mocks.im.sendText).not.toHaveBeenCalled();
    });

    it('switches once via authorized companion static fallback when not owned by a model group', async () => {
      const tryModelGroupOverloadFallback = vi.fn(async () => ({
        outcome: 'switched' as const,
        sourceSwitch: { from: 'Claude', to: 'Codex' },
      }));
      runner = createTurnRunner(fakeAdapter, fakeRepo, fakeCards, {
        companion: companion as unknown as ImCompanionRouteDeps,
        canUseModelGroupOverloadFallback: vi.fn(async () => false),
        canUseBotRuntimeFallback: vi.fn(async () => true),
        canSwitchAccount: vi.fn(async () => false),
        tryModelGroupOverloadFallback,
      });
      companion.prepareSend.mockRejectedValueOnce(quotaError()).mockResolvedValue(null);

      await runner.runAgentTurn({
        botContextId: BOT_CONTEXT,
        userId: OWNER,
        userMessageId: 'msg-16251-bot-fallback',
        text: 'hello backup',
        attachments: [],
        requesterIsOwner: true,
      });

      expect(tryModelGroupOverloadFallback).toHaveBeenCalledTimes(1);
      expect(tryModelGroupOverloadFallback).toHaveBeenCalledWith(
        'mimi-main',
        expect.objectContaining({
          fallbackReason: 'usage-limit',
          allowBotFallback: true,
        }),
      );
      expect(harnesses.get('mimi-main')!.send).toHaveBeenCalledTimes(1);
      expect(mocks.im.sendText).not.toHaveBeenCalled();
    });

    it('keeps generic sendInternalError and never switches on local/IPC/unknown errors even when fallback gates are enabled', async () => {
      const canUseModelGroupOverloadFallback = vi.fn(async () => true);
      const canUseBotRuntimeFallback = vi.fn(async () => true);
      const canSwitchAccount = vi.fn(async () => true);
      const prepareUnhealthySession = vi.fn(async () => true);
      const tryModelGroupOverloadFallback = vi.fn(async () => ({ outcome: 'switched' as const }));
      runner = createTurnRunner(fakeAdapter, fakeRepo, fakeCards, {
        companion: companion as unknown as ImCompanionRouteDeps,
        canUseModelGroupOverloadFallback,
        canUseBotRuntimeFallback,
        canSwitchAccount,
        prepareUnhealthySession,
        tryModelGroupOverloadFallback,
      });

      const localErrors = [
        new Error('raw internal failure /Users/secret token=xyz'),
        Object.assign(new Error('请先选择已开启的伙伴模型'), { code: 'PRECONDITION_FAILED' }),
        Object.assign(new Error('session closed while preparing'), { code: 'SESSION_CLOSED' }),
        Object.assign(new Error('waiting for idle'), { name: 'BotRouteWaitingForIdleError' }),
      ];
      for (const [idx, localErr] of localErrors.entries()) {
        mocks.im.sendText.mockClear();
        const onEarlyReject = vi.fn(async () => false);
        companion.prepareSend.mockRejectedValueOnce(localErr);
        await runner.runAgentTurn({
          botContextId: BOT_CONTEXT,
          userId: OWNER,
          userMessageId: `msg-16251-local-${idx}`,
          text: 'hello',
          attachments: [],
          requesterIsOwner: true,
          onEarlyReject,
        });
        expect(onEarlyReject).toHaveBeenCalledTimes(1);
        expect(mocks.im.sendText).toHaveBeenCalledTimes(1);
        const sentText = String(mocks.im.sendText.mock.calls[0]?.[1] ?? '');
        expect(sentText).not.toContain('/Users/secret');
        expect(sentText).not.toContain('token=xyz');
      }
      expect(tryModelGroupOverloadFallback).not.toHaveBeenCalled();
      expect(prepareUnhealthySession).not.toHaveBeenCalled();
      expect(harnesses.has('mimi-main')).toBe(false);
    });

    it('preserves a cold Smart Routing fallback across real reconcileBotModelRoute re-entry after a profile edit', async () => {
      mocks.dbSelect.mockImplementation(() => ({
        from: () => ({
          where: () => ({
            limit: async () => {
              const row = botRows.get('mimi-main');
              return row ? [{ ...row, status: 'active' }] : [];
            },
          }),
        }),
      }));
      let currentRoute = {
        agentKind: 'claude-code' as const,
        model: 'claude-opus-4-7',
        providerId: 'xd' as string | null,
        effort: null as 'low' | 'medium' | 'high' | 'xhigh' | 'max' | null,
        fastMode: false as boolean | 'ultrafast',
      };
      const configuredChain = [{
        harness: 'claude' as const,
        model: 'bot-model',
        providerId: 'xd',
        effort: '',
        fastMode: false,
      }];
      const apply = vi.fn(async (_id: string, route: { agentKind: string; model: string; providerId: string | null; effort: string | null; fastMode: boolean | 'ultrafast' }) => {
        if (route.model === 'bot-model') {
          throw quotaError();
        }
        currentRoute = {
          agentKind: 'claude-code',
          model: route.model,
          providerId: route.providerId,
          effort: null,
          fastMode: route.fastMode,
        };
      });
      const reconcile = createBotModelRouteReconciler({
        ownerEpoch: () => captureSessionRuntimeControlOwnerEpoch(),
        read: async () => {
          const control = getSessionRuntimeControlSnapshot('mimi-main');
          return {
            chain: configuredChain,
            current: currentRoute,
            hasRuntimeOverride: control.effectiveOverride !== null || control.pending !== null,
          };
        },
        apply,
      });
      reconcile.invalidate('mimi-main');

      const runFallback = createChannelModelGroupOverloadFallback({
        canUseModelGroupOverloadFallback: async () => true,
        canUseBotFallback: async () => false,
        isSessionBusy: () => false,
        maybeApplySessionRuntimeFallback: async () => {
          const replacement = {
            agentKind: 'claude-code' as const,
            model: 'claude-opus-4-7',
            providerId: 'xd',
            effort: null,
            fastMode: false,
          };
          acceptSessionRuntimeMutation({
            sessionId: 'mimi-main',
            source: 'fallback',
            profile: replacement,
            previousProfile: currentRoute,
            deferred: false,
          });
          currentRoute = replacement;
          botRows.set('mimi-main', rowFor('mimi-main', { model: 'claude-opus-4-7', permissionMode: 'ask' }));
          return { session: null, outcome: 'switched', sourceSwitch: { from: 'bot-model', to: 'claude-opus-4-7' } };
        },
        pendingSessionRuntimeFallbackRebuilds: new Map(),
        readPreSwitchToken: async () => null,
        onSwitched: async (sid) => {
          await reconcile.acceptTaskChoice(sid);
        },
        log: { warn: vi.fn() },
      });

      companion.prepareSend.mockImplementation(async (sid: string) => {
        await reconcile(sid);
        return null;
      });
      acquirePendingAgentSwitch.mockImplementation(async (sid: string) => {
        await reconcile(sid, true);
        return () => undefined;
      });
      runner = createTurnRunner(fakeAdapter, fakeRepo, fakeCards, {
        companion: companion as unknown as ImCompanionRouteDeps,
        acquirePendingAgentSwitch: (...args: unknown[]) => acquirePendingAgentSwitch(...args),
        prepareUnhealthySession: vi.fn(async () => false),
        canUseModelGroupOverloadFallback: vi.fn(async () => true),
        canUseBotRuntimeFallback: vi.fn(async () => false),
        tryModelGroupOverloadFallback: (sid, opts) => runFallback(sid, opts),
      });

      await runner.runAgentTurn({
        botContextId: BOT_CONTEXT,
        userId: OWNER,
        userMessageId: 'msg-16251-real-reconcile',
        text: 'keep fallback alive',
        attachments: [],
        requesterIsOwner: true,
      });

      expect(apply).toHaveBeenCalledTimes(1);
      expect(currentRoute.model).toBe('claude-opus-4-7');
      expect(harnesses.get('mimi-main')!.send).toHaveBeenCalledTimes(1);
      expect(mocks.im.sendText).not.toHaveBeenCalled();
    });

    it('CAS-clears pendingBotProfileVersion on fallback switch so follow-up reconcile does not bounce back, while preserving a newer concurrent profile save', async () => {
      mocks.dbSelect.mockImplementation(() => ({
        from: () => ({
          where: () => ({
            limit: async () => {
              const row = botRows.get('mimi-main');
              return row ? [{ ...row, status: 'active' }] : [];
            },
          }),
        }),
      }));
      let currentRoute = {
        agentKind: 'claude-code' as const,
        model: 'claude-opus-4-7',
        providerId: 'xd' as string | null,
        effort: null as 'low' | 'medium' | 'high' | 'xhigh' | 'max' | null,
        fastMode: false as boolean | 'ultrafast',
      };
      const configuredChain = [{
        harness: 'claude' as const,
        model: 'bot-model',
        providerId: 'xd',
        effort: '',
        fastMode: false,
      }];
      const savedV2 = JSON.stringify({
        scopeId: 'mimi-main:profile:2',
        pendingBotProfileVersion: 2,
        agentKind: 'claude-code',
        model: 'claude-opus-4-7',
        providerId: 'xd',
        effort: null,
        fastMode: false,
      });
      let persistedBaseline: string | null = savedV2;
      const updateScheduledPreference = vi.fn(async (_sid: string, patch: null, expected?: string | null) => {
        if (expected !== undefined && persistedBaseline !== expected) return false;
        persistedBaseline = patch;
        return true;
      });
      const apply = vi.fn(async (_id: string, route: { agentKind: string; model: string; providerId: string | null; effort: string | null; fastMode: boolean | 'ultrafast' }) => {
        if (route.model === 'bot-model') throw quotaError();
        currentRoute = {
          agentKind: 'claude-code',
          model: route.model,
          providerId: route.providerId,
          effort: null,
          fastMode: route.fastMode,
        };
      });
      const reconcile = createBotModelRouteReconciler({
        ownerEpoch: () => captureSessionRuntimeControlOwnerEpoch(),
        read: async () => {
          const control = getSessionRuntimeControlSnapshot('mimi-main');
          return {
            chain: configuredChain,
            current: currentRoute,
            hasRuntimeOverride: control.effectiveOverride !== null || control.pending !== null,
            scheduledModelBaseline: persistedBaseline,
          };
        },
        apply,
      });

      const runFallback = createChannelModelGroupOverloadFallback({
        canUseModelGroupOverloadFallback: async () => true,
        canUseBotFallback: async () => false,
        isSessionBusy: () => false,
        readPreSwitchToken: async () => {
          if (!persistedBaseline) return null;
          return JSON.parse(persistedBaseline).pendingBotProfileVersion ? persistedBaseline : null;
        },
        maybeApplySessionRuntimeFallback: async () => {
          const replacement = {
            agentKind: 'claude-code' as const,
            model: 'claude-opus-4-7',
            providerId: 'xd',
            effort: null,
            fastMode: false,
          };
          acceptSessionRuntimeMutation({
            sessionId: 'mimi-main',
            source: 'fallback',
            profile: replacement,
            previousProfile: currentRoute,
            deferred: false,
          });
          currentRoute = replacement;
          botRows.set('mimi-main', rowFor('mimi-main', { model: 'claude-opus-4-7', permissionMode: 'ask' }));
          return { session: null, outcome: 'switched', sourceSwitch: { from: 'bot-model', to: 'claude-opus-4-7' } };
        },
        pendingSessionRuntimeFallbackRebuilds: new Map(),
        onSwitched: async (sid, expectedPendingBaseline) => {
          if (expectedPendingBaseline) {
            const cleared = await updateScheduledPreference(sid, null, expectedPendingBaseline);
            if (cleared === false) return;
          }
          await reconcile.acceptTaskChoice(sid);
        },
        log: { warn: vi.fn() },
      });

      companion.prepareSend.mockImplementation(async (sid: string) => {
        await reconcile(sid);
        return null;
      });
      acquirePendingAgentSwitch.mockImplementation(async (sid: string) => {
        await reconcile(sid, true);
        return () => undefined;
      });
      runner = createTurnRunner(fakeAdapter, fakeRepo, fakeCards, {
        companion: companion as unknown as ImCompanionRouteDeps,
        acquirePendingAgentSwitch: (...args: unknown[]) => acquirePendingAgentSwitch(...args),
        prepareUnhealthySession: vi.fn(async () => false),
        canUseModelGroupOverloadFallback: vi.fn(async () => true),
        canUseBotRuntimeFallback: vi.fn(async () => false),
        tryModelGroupOverloadFallback: (sid, opts) => runFallback(sid, opts),
      });

      await runner.runAgentTurn({
        botContextId: BOT_CONTEXT,
        userId: OWNER,
        userMessageId: 'msg-16251-pending-profile-cas',
        text: 'keep fallback after profile save',
        attachments: [],
        requesterIsOwner: true,
      });

      expect(updateScheduledPreference).toHaveBeenCalledExactlyOnceWith('mimi-main', null, savedV2);
      expect(persistedBaseline).toBeNull();
      expect(apply).toHaveBeenCalledTimes(1);
      expect(harnesses.get('mimi-main')!.send).toHaveBeenCalledTimes(1);

      const savedV3 = JSON.stringify({
        scopeId: 'mimi-main:profile:3',
        pendingBotProfileVersion: 3,
        agentKind: 'claude-code',
        model: 'claude-opus-4-7',
        providerId: 'xd',
        effort: null,
        fastMode: false,
      });
      persistedBaseline = savedV2;
      const acceptSpy = vi.spyOn(reconcile, 'acceptTaskChoice');
      const runConcurrentFallback = createChannelModelGroupOverloadFallback({
        canUseModelGroupOverloadFallback: async () => true,
        canUseBotFallback: async () => false,
        isSessionBusy: () => false,
        readPreSwitchToken: async () => persistedBaseline,
        maybeApplySessionRuntimeFallback: async () => {
          persistedBaseline = savedV3;
          return { session: null, outcome: 'switched', sourceSwitch: { from: 'bot-model', to: 'claude-opus-4-7' } };
        },
        pendingSessionRuntimeFallbackRebuilds: new Map(),
        onSwitched: async (sid, expectedPendingBaseline) => {
          if (expectedPendingBaseline) {
            const cleared = await updateScheduledPreference(sid, null, expectedPendingBaseline);
            if (cleared === false) return;
          }
          await reconcile.acceptTaskChoice(sid);
        },
        log: { warn: vi.fn() },
      });
      await expect(runConcurrentFallback('mimi-main', { hasImages: false })).resolves.toMatchObject({ outcome: 'switched' });
      expect(persistedBaseline).toBe(savedV3);
      expect(acceptSpy).not.toHaveBeenCalled();
    });

    it('fails over once on warm companion prepareSend subscription quota error via authorized same-pool switch', async () => {
      mocks.dbSelect.mockImplementation(() => ({
        from: () => ({
          where: () => ({
            limit: async () => {
              const row = botRows.get('mimi-main');
              return row ? [{ ...row, status: 'active' }] : [];
            },
          }),
        }),
      }));
      const prepareUnhealthySession = vi.fn(async () => true);
      const canSwitchAccount = vi.fn(async () => true);
      const tryModelGroupOverloadFallback = vi.fn(async () => ({ outcome: 'unchanged' as const }));
      runner = createTurnRunner(fakeAdapter, fakeRepo, fakeCards, {
        companion: companion as unknown as ImCompanionRouteDeps,
        acquirePendingAgentSwitch: (...args: unknown[]) => acquirePendingAgentSwitch(...args),
        canUseModelGroupOverloadFallback: vi.fn(async () => false),
        canUseBotRuntimeFallback: vi.fn(async () => false),
        canSwitchAccount,
        prepareUnhealthySession,
        tryModelGroupOverloadFallback,
      });
      await runTurn(OWNER, 'warm up');
      harnesses.get('mimi-main')!.emit({ type: 'done', data: {} });
      await vi.waitFor(() => expect(harnesses.get('mimi-main')!.send).toHaveBeenCalledTimes(1));

      prepareUnhealthySession.mockClear();
      companion.prepareSend.mockRejectedValueOnce(quotaError()).mockResolvedValue(null);
      await runTurn(OWNER, 'second warm turn');

      expect(canSwitchAccount).toHaveBeenCalledWith('mimi-main');
      expect(prepareUnhealthySession).toHaveBeenCalled();
      expect(tryModelGroupOverloadFallback).not.toHaveBeenCalled();
      expect(harnesses.get('mimi-main')!.send).toHaveBeenCalledTimes(2);
      expect(mocks.im.sendText).not.toHaveBeenCalled();
    });

    it('localizes cold acquirePendingAgentSwitch subscription quota errors without leaking raw text', async () => {
      const onEarlyReject = vi.fn(async () => false);
      acquirePendingAgentSwitch.mockRejectedValueOnce(quotaError());
      runner = createTurnRunner(fakeAdapter, fakeRepo, fakeCards, {
        companion: companion as unknown as ImCompanionRouteDeps,
        acquirePendingAgentSwitch: (...args: unknown[]) => acquirePendingAgentSwitch(...args),
        prepareUnhealthySession: vi.fn(async () => false),
        canUseModelGroupOverloadFallback: vi.fn(async () => false),
        canUseBotRuntimeFallback: vi.fn(async () => false),
        canSwitchAccount: vi.fn(async () => false),
      });

      await runner.runAgentTurn({
        botContextId: BOT_CONTEXT,
        userId: OWNER,
        userMessageId: 'msg-16251-cold-switch',
        text: 'hello',
        attachments: [],
        requesterIsOwner: true,
        onEarlyReject,
      });

      expect(onEarlyReject).toHaveBeenCalledWith('SUBSCRIPTION_ACCOUNT_LIMITED', expect.any(String));
      expect(mocks.im.sendText).toHaveBeenCalledTimes(1);
      const sentText = String(mocks.im.sendText.mock.calls[0]?.[1] ?? '');
      expect(sentText).not.toContain('内部出 bug 了');
      expect(sentText).not.toContain('sk-ant-do-not-leak');
      expect(sentText).toContain('此任务使用的订阅账号用量已达上限');
      expect(sentText).toContain(formatSubscriptionResetTime(FUTURE_RESET_MS, 'zh-CN'));
    });
  });
});
