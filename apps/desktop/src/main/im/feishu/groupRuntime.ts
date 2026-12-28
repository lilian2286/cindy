import { AsyncLocalStorage } from 'node:async_hooks';
import type { Session } from '@cindy/maker-core';
import { evaluateFeishuGuestReads } from '@cindy/maker-shared/execution-policy';
import type { FeishuGroupBotPolicy } from '../../../shared/botImConnection.js';
import { parseLaneRouteKey, companionConnectionRouteKeyPrefix } from '../shared/imBotBindingRoute.js';
import type { ChannelToolScope } from '../shared/channelToolScope.js';
import { resolveFeishuGroupTurn } from './permissionPolicy.js';

export interface FeishuGroupRuntime {
  sessionId: string;
  companionId?: string;
  scope: ChannelToolScope & { channel: 'feishu' };
  policy: FeishuGroupBotPolicy;
  turn: ReturnType<typeof resolveFeishuGroupTurn>;
}

interface GroupPreparation {
  group?: FeishuGroupRuntime;
  started: boolean;
}

const preparing = new AsyncLocalStorage<GroupPreparation>();
const active = new WeakMap<Session, string>();

function runtimeKey(group: FeishuGroupRuntime) {
  const tier = group.turn.subject.zone === 'external' ? group.turn.subject.policy.tier : 'self';
  return JSON.stringify([group.companionId, group.scope.botId, group.scope.chatId,
    group.turn.sessionOptions, group.turn.effectivePermissionMode, tier,
    group.policy.guestPermission, group.turn.allowGuestMemory, group.policy.systemPrompt, group.policy.guestWiki,
    group.policy.guestProjects, group.policy.projectDir, guestReadScope(group) ? group.scope.respondent : null]);
}

export function guestReadScope(group: FeishuGroupRuntime) {
  const { scope, turn, companionId } = group;
  if (!companionId || !scope.companion || scope.chatKind !== 'group' || !scope.respondent
    || scope.requesterIsOwner || !scope.assertCurrent || !scope.readGroupPolicy
    || turn.subject.sessionId !== group.sessionId || !turn.admitted) return;
  return evaluateFeishuGuestReads(turn.subject, {
    companionId, appId: scope.botId, chatId: scope.chatId,
  }, scope.respondent);
}

export function readChannelGroupPolicy(botId: string, sessionId: string, routeKey: string) {
  const group = preparing.getStore()?.group;
  if (!group || group.sessionId !== sessionId) return null;
  if (group.companionId !== botId) throw new Error('IM companion binding changed');
  const lane = parseLaneRouteKey(companionConnectionRouteKeyPrefix('feishu', group.scope.botId), routeKey);
  if (!lane || lane.kind === 'guest-dm' || lane.chatId !== group.scope.chatId
    || (lane.threadId ?? '') !== group.scope.threadId) throw new Error('IM group route changed');
  return {
    ...group.policy, senderId: group.scope.respondent, projectDir: group.turn.projectDir,
    feishuGuestRead: !!guestReadScope(group),
    systemPrompt: group.policy.systemPrompt ?? undefined,
  };
}

export function readPreparedFeishuGroupPermissionMode(sessionId: string): string | undefined {
  const group = preparing.getStore()?.group;
  return group && group.sessionId === sessionId ? (group.turn.effectivePermissionMode ?? undefined) : undefined;
}

export function noteFeishuGroupRuntimeStarted(sessionId: string) {
  const entry = preparing.getStore();
  if (entry?.group?.sessionId === sessionId) entry.started = true;
}

export async function withFeishuGroupPreparation<T>(group: FeishuGroupRuntime | undefined, run: () => Promise<T>) {
  if (!group) return run();
  const entry: GroupPreparation = { group, started: false };
  try {
    return await preparing.run(entry, run);
  } finally {
    entry.group = undefined;
  }
}

export async function createFeishuGroupRuntime(
  group: FeishuGroupRuntime | undefined, create: () => Promise<Session>,
) {
  if (!group) return create();
  let started = false;
  const session = await withFeishuGroupPreparation(group, async () => {
    const result = await create();
    started = preparing.getStore()?.started === true;
    return result;
  });
  if (!started) return session;
  if (session.id !== group.sessionId || (group.turn.readOnlyTools
    && (!session.readOnlyTools || session.workDir !== group.turn.projectDir))) {
    throw new Error('IM group runtime does not match project access');
  }
  active.set(session, runtimeKey(group));
  return session;
}

export function isFeishuGroupScopeCurrent(scope: Pick<ChannelToolScope, 'assertCurrent'> | undefined): boolean {
  try {
    scope?.assertCurrent?.();
    return true;
  } catch {
    return false;
  }
}

export function matchesFeishuGroupRuntime(session: Session, group?: FeishuGroupRuntime) {
  return active.get(session) === (group && runtimeKey(group));
}
