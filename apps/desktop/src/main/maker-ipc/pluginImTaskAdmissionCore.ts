import { createHash } from 'node:crypto';
import { adaptPluginImGroupToExecutionSubject, evaluateGroupExecutionPolicy } from '@cindy/maker-shared/execution-policy';
import type { BotImPluginGroupPolicy } from '../../shared/botImConnection.js';
import type { PluginImLaneView, PluginTaskMessageRelay } from '../../shared/pluginTasks.js';
import { readPluginImBindings } from '../im/shared/pluginImConnectionStoreCore.js';

export interface PluginImTaskRoute {
  botId: string;
  routeKey: string;
}

export interface PluginImTaskBinding {
  id: string;
  botId: string;
  pluginId: string;
  generation: string;
  ownerSenderId?: string;
  ownerRouteKey?: string;
  allowGroupPluginTools?: boolean;
}

export interface PluginImTaskLane {
  binding: PluginImTaskBinding;
  sessionId: string;
  chatType: 'direct' | 'group';
  target: 'canonical' | 'channel';
  routeKey: string;
  isOwnerLane: boolean;
  revision: number;
  assertCurrent?(): void;
}

export interface PluginImTaskAdmission extends PluginImTaskRoute {
  bindingId: string;
  generation: string;
  target: PluginImTaskLane['target'];
  restricted: boolean;
}

export function isPluginImGuestRouteKey(routeKey: string | null | undefined): routeKey is string {
  return typeof routeKey === 'string' && /^im:plugin:[0-9a-f]{12}:guest:/.test(routeKey);
}

export function pluginImStorageRoute(
  binding: PluginImTaskBinding,
  lane: Pick<PluginImLaneView, 'routeKey' | 'chatType' | 'isOwnerLane' | 'permissionMode'>,
): string {
  const sender = lane.isOwnerLane ? binding.ownerSenderId : undefined;
  const key = createHash('sha256').update(JSON.stringify([lane.chatType, lane.routeKey, sender])).digest('hex');
  const permission = lane.isOwnerLane && lane.permissionMode ? `:${lane.permissionMode}` : '';
  return `im:plugin:${binding.id}:${lane.isOwnerLane ? 'owner' : 'guest'}:${key}${permission}`;
}

export interface PluginImGroupPolicy {
  kind: 'plugin-im-group';
  botId: string;
  pluginId: string;
  bindingId: string;
  generation: string;
  preserveIdentity: true;
  allowGroupPluginTools: boolean;
  guestPermission: 'chat' | BotImPluginGroupPolicy['guestPermission'];
  projectDir?: string;
  mode: 'chat' | 'plugin-tools';
}

export function readPluginImGroupPolicy(
  botId: string, sessionId: string, routeKey: string | null | undefined,
): PluginImGroupPolicy | null {
  if (!isPluginImGuestRouteKey(routeKey)) return null;
  const binding = readPluginImBindings().find(entry => entry.active && entry.botId === botId
    && routeKey.startsWith(`im:plugin:${entry.id}:`));
  if (!binding || !binding.lanes.some(lane => lane.sessionId === sessionId && lane.target === 'channel'
    && lane.chatType === 'group' && !lane.isOwnerLane && pluginImStorageRoute(binding, lane) === routeKey)) return null;
  const allowGroupPluginTools = binding.allowGroupPluginTools === true;
  const settings = binding.groupPolicy;
  const subject = adaptPluginImGroupToExecutionSubject({ settings, routeKey, botId, sessionId, allowGroupPluginTools });
  return {
    kind: 'plugin-im-group', botId, pluginId: binding.pluginId, bindingId: binding.id, generation: binding.generation,
    preserveIdentity: true, allowGroupPluginTools,
    guestPermission: settings?.guestPermission ?? 'chat',
    projectDir: settings?.projectDir,
    mode: evaluateGroupExecutionPolicy(subject).readOnlyTools ? 'plugin-tools' : 'chat',
  };
}

export function isPairedPluginImLane(lane: PluginImTaskLane): boolean {
  return lane.isOwnerLane && lane.chatType === 'direct' && lane.binding.ownerRouteKey === lane.routeKey
    && Boolean(lane.binding.ownerSenderId);
}

export function isPairedPluginImSender(lane: PluginImTaskLane, relay: PluginTaskMessageRelay | undefined): boolean {
  return isPairedPluginImLane(lane) && relay?.chatType === 'direct'
    && relay.sender.isOwner === true && relay.sender.id === lane.binding.ownerSenderId;
}

export function matchesPluginImTaskAdmission(lane: PluginImTaskLane, admission: PluginImTaskAdmission): boolean {
  return lane.binding.id === admission.bindingId && lane.binding.generation === admission.generation
    && lane.binding.botId === admission.botId && lane.routeKey === admission.routeKey
    && lane.target === admission.target && admission.restricted === !isPairedPluginImLane(lane);
}
