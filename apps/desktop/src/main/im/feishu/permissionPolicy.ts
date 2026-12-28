import {
  adaptExternalImGroupToExecutionSubject, evaluateGroupExecutionPolicy, type FeishuGroupBinding,
} from '@cindy/maker-shared/execution-policy';
import { canGroupMemberAsk, resolveExternalGroupGuestPermission } from '../../../shared/groupBotSettings.js';
import type { TurnPermissionPolicy } from '@cindy/maker-core';

import {
  DEFAULT_FEISHU_GROUP_BOT_POLICY,
  type FeishuGroupBotPolicy,
  type FeishuGroupGuestPermission,
} from '../../../shared/botImConnection.js';
import {
  resolveGroupTurnPolicy,
  resolveImBotTurnPermissionPolicy,
  resolveLegacyOwnerCompatTurnPermissionPolicy,
} from '../../policy/executionPolicyBridgeCore.js';

export type FeishuGroupExecutionTier = FeishuGroupGuestPermission;
export type FeishuGroupToolAccessMode = 'no-tools' | 'read-only' | 'confirm-mutating' | 'owner-equivalent';

export interface FeishuGroupExecutionHandoff {
  channel: 'feishu';
  chatId: string;
  tier: FeishuGroupExecutionTier;
  toolAccess: FeishuGroupToolAccessMode;
  allowOwnerDmApprovalCard: boolean;
  allowGuestMemory: boolean;
  denyReasonForBlockedTool: string | null;
}

export interface FeishuExecutionPolicyAdapterInput {
  senderId?: string;
  chatId: string;
  taskId: string;
  isOwner: boolean;
  policy: FeishuGroupBotPolicy;
  scope: 'mutating' | 'destructive';
}

export interface FeishuExecutionPolicyAdapter {
  resolveHandoff?(input: FeishuExecutionPolicyAdapterInput): FeishuGroupExecutionHandoff | null;
  resolveTurnPermissionPolicy?(input: FeishuExecutionPolicyAdapterInput): TurnPermissionPolicy | undefined;
}

let executionPolicyAdapter: FeishuExecutionPolicyAdapter | null = null;

export function setFeishuExecutionPolicyAdapter(adapter: FeishuExecutionPolicyAdapter | null): void {
  executionPolicyAdapter = adapter;
}

export function getFeishuExecutionPolicyAdapter(): FeishuExecutionPolicyAdapter | null {
  return executionPolicyAdapter;
}

export function isFeishuGroupMemberAllowed(
  policy: FeishuGroupBotPolicy,
  senderOpenId: string | undefined,
  isOwner: boolean,
): boolean {
  return canGroupMemberAsk(policy, senderOpenId, isOwner);
}

export function resolveFeishuGroupTurn(input: {
  feishuCompanion?: FeishuGroupBinding;
  policy: FeishuGroupBotPolicy;
  senderId?: string;
  isOwner: boolean;
  sessionId?: string;
  taskId?: string;
  projectDir?: string;
  taskPermissionMode?: string;
  guestCapped?: boolean;
}) {
  const subject = adaptExternalImGroupToExecutionSubject({
    settings: input.policy, senderId: input.senderId, isBoundUser: input.isOwner,
    feishuCompanion: input.feishuCompanion,
    sessionId: input.sessionId, projectDir: input.policy.projectDir ?? input.projectDir,
  });
  return {
    subject,
    ...resolveGroupTurnPolicy(subject, {
      origin: { kind: 'im', channel: 'feishu', taskId: input.taskId },
      taskPermissionMode: input.taskPermissionMode, guestCapped: input.guestCapped,
    }),
  };
}

export function resolveFeishuGroupExecutionHandoff(args: {
  chatId: string;
  taskId?: string;
  senderId?: string;
  isOwner: boolean;
  policy?: FeishuGroupBotPolicy;
  scope?: 'mutating' | 'destructive';
}): FeishuGroupExecutionHandoff {
  const policy = args.policy ?? DEFAULT_FEISHU_GROUP_BOT_POLICY;
  const subject = adaptExternalImGroupToExecutionSubject({
    settings: policy, isBoundUser: args.isOwner, senderId: args.senderId,
  });
  const group = evaluateGroupExecutionPolicy(subject);
  const tier = resolveExternalGroupGuestPermission(policy, args.senderId, args.isOwner) ?? 'chat';
  const external = executionPolicyAdapter?.resolveHandoff?.({
    ...args, taskId: args.taskId ?? '', policy, scope: args.scope ?? 'mutating',
  });
  if (external && group.admitted && external.tier === tier && !isNonStallingFeishuGroupTier(tier)) return external;
  return {
    channel: 'feishu', chatId: args.chatId, tier,
    toolAccess: group.toolsDisabled ? 'no-tools' : group.readOnlyTools ? 'read-only'
      : tier === 'same-as-owner' ? 'owner-equivalent' : 'confirm-mutating',
    allowOwnerDmApprovalCard: !group.toolsDisabled && !group.readOnlyTools,
    allowGuestMemory: args.isOwner || group.allowGuestMemory,
    denyReasonForBlockedTool: group.toolsDisabled ? 'Group tool execution is disabled.'
      : group.readOnlyTools ? 'Only read-only project inspection is allowed.' : null,
  };
}

export function isNonStallingFeishuGroupTier(tier: FeishuGroupExecutionTier | undefined): boolean {
  return tier === 'chat' || tier === 'read-only-project';
}

type FeishuPolicyOptions = { chatId: string; policy: FeishuGroupBotPolicy; senderId?: string };

export function createFeishuGroupTurnPermissionPolicy(
  taskId: string, isOwner?: boolean, scope?: 'mutating' | 'destructive',
): TurnPermissionPolicy;
export function createFeishuGroupTurnPermissionPolicy(
  taskId: string, isOwner: boolean | undefined, scope: 'mutating' | 'destructive', options?: FeishuPolicyOptions,
): TurnPermissionPolicy | undefined;
export function createFeishuGroupTurnPermissionPolicy(
  taskId: string, isOwner?: boolean, scope: 'mutating' | 'destructive' = 'mutating', options?: FeishuPolicyOptions,
): TurnPermissionPolicy | undefined {
  if (options) {
    const input = { ...options, taskId, isOwner: isOwner === true, scope };
    const group = resolveFeishuGroupTurn(input);
    const adapted = executionPolicyAdapter?.resolveTurnPermissionPolicy?.(input);
    return group.sendOptions.turnPermissionPolicy && (adapted ?? group.sendOptions.turnPermissionPolicy);
  }
  const unified = resolveImBotTurnPermissionPolicy({
    channel: 'feishu',
    isOwner,
    chatKind: 'group',
    scope,
    origin: { kind: 'im', channel: 'feishu', taskId },
  });
  return (
    unified ??
    resolveLegacyOwnerCompatTurnPermissionPolicy({
      origin: { kind: 'im', channel: 'feishu', taskId },
      source: 'group',
      scope,
    })
  );
}
