import type { TurnPermissionPolicy } from '@cindy/maker-core';

import {
  DEFAULT_FEISHU_GROUP_BOT_POLICY,
  type FeishuGroupBotPolicy,
  type FeishuGroupGuestPermission,
} from '../../../shared/botImConnection.js';
import {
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
  if (isOwner) return true;
  if (policy.whoCanAsk === 'all') return true;
  if (!senderOpenId) return false;
  return policy.trustedMemberIds.includes(senderOpenId);
}

export function resolveFeishuGroupExecutionHandoff(args: {
  chatId: string;
  taskId?: string;
  isOwner: boolean;
  policy?: FeishuGroupBotPolicy;
  scope?: 'mutating' | 'destructive';
}): FeishuGroupExecutionHandoff {
  const policy = args.policy ?? DEFAULT_FEISHU_GROUP_BOT_POLICY;
  const scope = args.scope ?? 'mutating';
  const external = executionPolicyAdapter?.resolveHandoff?.({
    chatId: args.chatId,
    taskId: args.taskId ?? '',
    isOwner: args.isOwner,
    policy,
    scope,
  });
  if (external) return external;
  if (args.isOwner) {
    return {
      channel: 'feishu',
      chatId: args.chatId,
      tier: 'same-as-owner',
      toolAccess: 'owner-equivalent',
      allowOwnerDmApprovalCard: true,
      allowGuestMemory: true,
      denyReasonForBlockedTool: null,
    };
  }
  switch (policy.guestPermission) {
    case 'chat':
      return {
        channel: 'feishu',
        chatId: args.chatId,
        tier: 'chat',
        toolAccess: 'no-tools',
        allowOwnerDmApprovalCard: false,
        allowGuestMemory: policy.allowGuestMemory,
        denyReasonForBlockedTool: 'Feishu group policy is chat-only; tool execution is disabled for group members.',
      };
    case 'read-only-project':
      return {
        channel: 'feishu',
        chatId: args.chatId,
        tier: 'read-only-project',
        toolAccess: 'read-only',
        allowOwnerDmApprovalCard: false,
        allowGuestMemory: policy.allowGuestMemory,
        denyReasonForBlockedTool: 'Feishu group policy is read-only project access; mutating or privileged tool execution is disabled.',
      };
    case 'same-as-owner':
      return {
        channel: 'feishu',
        chatId: args.chatId,
        tier: 'same-as-owner',
        toolAccess: 'owner-equivalent',
        allowOwnerDmApprovalCard: true,
        allowGuestMemory: policy.allowGuestMemory,
        denyReasonForBlockedTool: null,
      };
    case 'auto':
    default:
      return {
        channel: 'feishu',
        chatId: args.chatId,
        tier: 'auto',
        toolAccess: 'confirm-mutating',
        allowOwnerDmApprovalCard: true,
        allowGuestMemory: policy.allowGuestMemory,
        denyReasonForBlockedTool: null,
      };
  }
}

export function isNonStallingFeishuGroupTier(tier: FeishuGroupExecutionTier | undefined): boolean {
  return tier === 'chat' || tier === 'read-only-project';
}

export function createFeishuGroupTurnPermissionPolicy(
  taskId: string,
  isOwner?: boolean,
  scope: 'mutating' | 'destructive' = 'mutating',
  options?: { chatId?: string; policy?: FeishuGroupBotPolicy },
): TurnPermissionPolicy {
  if (options?.chatId && options.policy && executionPolicyAdapter?.resolveTurnPermissionPolicy) {
    const adapted = executionPolicyAdapter.resolveTurnPermissionPolicy({
      chatId: options.chatId,
      taskId,
      isOwner: isOwner === true,
      policy: options.policy,
      scope,
    });
    if (adapted) return adapted;
  }
  const effectiveScope: 'mutating' | 'destructive' =
    isOwner !== true && (options?.policy?.guestPermission === 'chat' || options?.policy?.guestPermission === 'read-only-project')
      ? 'mutating'
      : scope;
  const unified = resolveImBotTurnPermissionPolicy({
    channel: 'feishu',
    isOwner,
    chatKind: 'group',
    scope: effectiveScope,
    origin: { kind: 'im', channel: 'feishu', taskId },
  });
  return (
    unified ??
    resolveLegacyOwnerCompatTurnPermissionPolicy({
      origin: { kind: 'im', channel: 'feishu', taskId },
      source: 'group',
      scope: effectiveScope,
    })
  );
}
