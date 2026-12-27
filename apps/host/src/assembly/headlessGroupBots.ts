import { and, eq, inArray, isNull, like } from 'drizzle-orm';
import type { Maker } from '@cindy/maker-core';
import { createBotChannelLanes, findBotChannelLaneSession } from '../../../desktop/src/main/localDb/ipc/botChannelLaneCore.js';
import type { CurrentDbClientSnapshot } from '../../../desktop/src/main/localDb/client/current.js';
import { botProfiles, botSessionLinks, sessions } from '../../../desktop/src/main/localDb/schema.js';
import { createBotPermissionSync } from '../../../desktop/src/main/maker-ipc/botPermissionSyncCore.js';
import { pluginImStorageRoute } from '../../../desktop/src/main/maker-ipc/pluginImTaskAdmissionCore.js';
import { PluginTaskError } from '../../../desktop/src/main/maker-ipc/pluginTaskError.js';
import {
  readPluginImBindings, updatePluginImBinding, type PluginImBinding, type PluginImStoredLane,
} from '../../../desktop/src/main/im/shared/pluginImConnectionStoreCore.js';
import type { PluginImLaneRef, PluginImLaneRequestOf } from '../../../desktop/src/shared/pluginTasks.js';
import type { FeishuCompanionPorts } from '../feishu-companion-routes.js';

type LaneActivity = { activeLaneCount: number; lastCursor: string | number | null; lastActivityAt: number | null };
type Channel = LaneActivity & { channel: 'cloud' | 'feishu' | 'plugin'; connected: boolean; pluginId?: string };
type GroupSession = { sessionId: string; botId: string; routeKey: string | null; lastActivityAt: number | null };
interface Sources {
  current(): boolean;
  cloud(): (LaneActivity & { connected: boolean }) | undefined;
  imConnected(): boolean;
  pluginRunning(id: string): boolean;
  companion: Pick<FeishuCompanionPorts, 'canRun' | 'captureHome' | 'primaryRoute'>;
  sessions(): Promise<GroupSession[]>;
  bindings(): PluginImBinding[];
  names(ids: string[]): Promise<Map<string, string>>;
  ensure: ReturnType<typeof createBotChannelLanes>['ensure'];
  find: typeof findBotChannelLaneSession;
  update: typeof updatePluginImBinding;
}

const isGroup = (lane: PluginImStoredLane) => lane.chatType === 'group' && lane.target === 'channel' && !lane.isOwnerLane;
const denied = (): never => { throw new PluginTaskError('PERMISSION_DENIED', 'IM group binding is unavailable'); };
const empty = { activeLaneCount: 0, lastCursor: null, lastActivityAt: null };

export function createHeadlessGroupBots(sources: Sources) {
  const activity = new Map<string, Omit<LaneActivity, 'activeLaneCount'> & { generation: string; connected: boolean }>();
  const current = () => { if (!sources.current()) denied(); };
  function binding(pluginId: string, botId: string, generation?: string) {
    current();
    const entry = sources.bindings().find(row => row.active && row.pluginId === pluginId && row.botId === botId);
    if (!entry || (generation !== undefined && entry.generation !== generation) || !sources.companion.canRun(botId)) return denied();
    return entry;
  }

  async function listBindings(pluginId: string, check: () => void) {
    check();
    current();
    const eligible = () => sources.bindings().filter(row => row.active && row.pluginId === pluginId && sources.companion.canRun(row.botId));
    const ids = eligible().map(row => row.botId);
    if (!ids.length) return [];
    const names = await sources.names(ids);
    check();
    current();
    return eligible().flatMap(row => {
      const botName = names.get(row.botId);
      return botName === undefined ? [] : [{ id: row.id, botId: row.botId, botName,
        ownerPaired: !!(row.ownerSenderId && row.ownerRouteKey), allowGroupPluginTools: row.allowGroupPluginTools === true }];
    });
  }

  async function capture(pluginId: string, botId: string, check: () => void) {
    check();
    const original = binding(pluginId, botId);
    const home = await sources.companion.captureHome(botId);
    if (!home) return denied();
    const assertCurrent = () => {
      check();
      home.assertCurrent();
      return binding(pluginId, botId, original.generation);
    };
    return { binding: assertCurrent(), assertCurrent };
  }

  async function ensureLane(pluginId: string, request: PluginImLaneRequestOf<'ensureLane'>, check: () => void) {
    if (request.chatType !== 'group' || request.target === 'canonical' || request.routeOverride
      || (request.permissionMode !== undefined && request.permissionMode !== 'ask')) return denied();
    const { botId, routeKey } = request;
    const { binding: entry, assertCurrent } = await capture(pluginId, botId, check);
    const previous = entry.lanes.find(item => item.routeKey === routeKey);
    if (routeKey === entry.ownerRouteKey || (previous && !isGroup(previous))) return denied();
    const initial = { botId, routeKey, target: 'channel', chatType: 'group', isOwnerLane: false,
      title: request.title ?? routeKey, revision: (previous?.revision ?? 0) + 1 } as const;
    const storage = pluginImStorageRoute(entry, initial);
    if (previous && await sources.find(botId, storage) === previous.sessionId) {
      assertCurrent();
      const { archived: _archived, ...view } = previous;
      return view;
    }
    assertCurrent();
    const result = await sources.ensure({ botId, routeKey: storage, title: initial.title, isolatedGuestWorkspace: true, assertCurrent });
    assertCurrent();
    if (!result.ok) throw new PluginTaskError('HOST_NOT_READY', 'Companion lane is unavailable', true);
    const lane = { ...initial, sessionId: result.sessionId };
    await sources.update(entry, row => {
      const latest = row.lanes.find(item => item.routeKey === routeKey);
      if (latest?.revision !== previous?.revision || latest?.sessionId !== previous?.sessionId) return denied();
      row.lanes = [...row.lanes.filter(item => item.routeKey !== routeKey), lane];
    }, assertCurrent);
    assertCurrent();
    return lane;
  }

  async function captureLane(pluginId: string, ref: PluginImLaneRef, check: () => void) {
    const captured = await capture(pluginId, ref.botId, check);
    const lane = captured.binding.lanes.find(item => item.routeKey === ref.routeKey);
    if (!lane || !isGroup(lane)) return denied();
    const assertCurrent = () => {
      const latest = captured.assertCurrent().lanes.find(item => item.routeKey === ref.routeKey);
      if (!latest || !isGroup(latest) || latest.sessionId !== lane.sessionId || latest.revision !== lane.revision) denied();
    };
    const storage = pluginImStorageRoute(captured.binding, lane);
    return {
      binding: captured.binding, assertCurrent,
      async findImLane(id: string, route: PluginImLaneRef) {
        assertCurrent();
        if (id !== pluginId || route.botId !== ref.botId || route.routeKey !== ref.routeKey) return denied();
        const sessionId = await sources.find(ref.botId, storage);
        assertCurrent();
        if (sessionId !== lane.sessionId) return denied();
        return { ...lane, binding: captured.binding, assertCurrent };
      },
    };
  }

  function observe(entry: PluginImBinding, connected: boolean, seq?: string | number) {
    const latest = binding(entry.pluginId, entry.botId, entry.generation);
    const prior = activity.get(latest.id);
    activity.set(latest.id, { connected, generation: latest.generation, lastActivityAt: Date.now(),
      lastCursor: seq ?? (prior?.generation === latest.generation ? prior.lastCursor : null) });
  }

  async function snapshot() {
    if (!sources.current()) return null;
    const rows = await sources.sessions();
    if (!sources.current()) return null;
    const cloud = sources.cloud();
    const im: Channel = { channel: 'feishu', connected: sources.imConnected(), ...empty };
    const channels: Channel[] = [{ channel: 'cloud', ...(cloud ?? { connected: false, ...empty }) }, im];
    const entries = sources.bindings().filter(row => row.active && sources.companion.canRun(row.botId));
    const groups = new Map<string, { route: string; botId: string; channel: Channel }>();
    const activeIds = new Set(entries.map(entry => entry.id));
    for (const id of activity.keys()) if (!activeIds.has(id)) activity.delete(id);
    for (const entry of entries) {
      const seen = activity.get(entry.id);
      const live = seen?.generation === entry.generation ? seen : undefined;
      const channel: Channel = { channel: 'plugin', pluginId: entry.pluginId, connected: !!live?.connected && sources.pluginRunning(entry.pluginId),
        activeLaneCount: 0, lastCursor: live?.lastCursor ?? null, lastActivityAt: live?.lastActivityAt ?? null };
      channels.push(channel);
      for (const lane of entry.lanes) if (isGroup(lane) && !lane.archived) {
        groups.set(lane.sessionId, { route: pluginImStorageRoute(entry, lane), botId: entry.botId, channel });
      }
    }
    for (const row of rows) {
      if (!row.routeKey || !sources.companion.canRun(row.botId)) continue;
      const group = groups.get(row.sessionId);
      const channel = /^im:feishu:[^:]+:g:.+/.test(row.routeKey) ? im
        : group && group.botId === row.botId && group.route === row.routeKey ? group.channel : undefined;
      if (!channel) continue;
      if (channel.connected) channel.activeLaneCount++;
      if (row.lastActivityAt && row.lastActivityAt > (channel.lastActivityAt ?? 0)) channel.lastActivityAt = row.lastActivityAt;
    }
    return { activeLaneCount: channels.reduce((sum, item) => sum + item.activeLaneCount, 0), channels };
  }

  return { listBindings, ensureLane, assertImBinding: binding, captureLane, observe, snapshot };
}

export type HeadlessGroupBots = ReturnType<typeof createHeadlessGroupBots>;

export function assembleHeadlessGroupBots(input: Pick<Sources, 'current' | 'cloud' | 'imConnected' | 'pluginRunning' | 'companion'> & {
  owner: CurrentDbClientSnapshot; maker: Maker; root: string; created(id: string): void; patch(id: string, fields: Record<string, unknown>): void;
}) {
  const db = input.owner.client.drizzle;
  const sync = createBotPermissionSync({ getMakerIfReady: () => input.maker, broadcastSessionPatched: input.patch });
  const lanes = createBotChannelLanes({
    captureOwner: () => ({ userDataDir: input.root, assertCurrent() { if (!input.current()) denied(); } }),
    created: input.created, primaryRoute: input.companion.primaryRoute, syncLane: sync.syncBotLanePermission, syncLinked: sync.syncBotLinkedLanePermissions,
  });
  return createHeadlessGroupBots({
    ...input, bindings: readPluginImBindings, update: updatePluginImBinding, find: findBotChannelLaneSession, ensure: lanes.ensure,
    async names(ids) {
      const names = await db.select({ id: botProfiles.id, name: botProfiles.displayName }).from(botProfiles)
        .where(and(inArray(botProfiles.id, ids), eq(botProfiles.status, 'active'), isNull(botProfiles.hiddenAt)));
      return new Map(names.map(row => [row.id, row.name]));
    },
    async sessions() {
      return db.select({ sessionId: sessions.id, botId: botSessionLinks.botId, routeKey: botSessionLinks.routeKey,
        lastActivityAt: sessions.lastActivityAt }).from(botSessionLinks)
        .innerJoin(sessions, eq(sessions.id, botSessionLinks.sessionId)).innerJoin(botProfiles, eq(botProfiles.id, botSessionLinks.botId))
        .where(and(eq(botSessionLinks.role, 'channel'), isNull(botSessionLinks.archivedAt), like(botSessionLinks.routeKey, 'im:%'),
          eq(botProfiles.status, 'active'), isNull(botProfiles.hiddenAt), eq(sessions.source, 'bot'), eq(sessions.status, 'active'), isNull(sessions.hiddenAt)));
    },
  });
}
