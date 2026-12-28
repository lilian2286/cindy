import { attachPersonalCards } from './personalCards.js';
import type { FeishuIM } from '@cindy/im';

import type { FeishuGroupBotPolicy } from '../../../shared/botImConnection.js';
import { createImOrchestrator, type ImOrchestrator } from '../shared/orchestrator';
import type { ImOrchestratorConfig } from '../shared/types';
import { buildFeishuAdapterCore, feishuGroupPolicyReader, type FeishuAdapterPorts } from './adapterCore';
import { isFeishuGroupMemberAllowed } from './permissionPolicy';

export type FeishuOrchestratorConfig = ImOrchestratorConfig;

export interface WireFeishuOrchestratorOptions {
  adapterPorts: FeishuAdapterPorts;
  instanceKey?: string;
  inboundSource?: 'teammate';
  companionBotId?: string | (() => string | null);
  connectionId?: string;
  readGroupPolicy?: (chatId: string) => FeishuGroupBotPolicy | undefined;
}

export function wireFeishuOrchestrator(
  feishuIm: FeishuIM,
  config: ImOrchestratorConfig,
  options: WireFeishuOrchestratorOptions,
): ImOrchestrator {
  feishuIm.enableScheduledTopicUpgrade();
  const resolveGroupPolicy = feishuGroupPolicyReader(feishuIm, options);
  feishuIm.setGroupActivation?.((chatId) => resolveGroupPolicy(chatId)?.groupActivation ?? 'mention');
  feishuIm.setSummaryEnabled?.((chatId) => resolveGroupPolicy(chatId)?.summaryEnabled === true);
  if (options.connectionId) {
    feishuIm.setGuests?.((chatId, senderOpenId) => {
      const policy = resolveGroupPolicy(chatId);
      return !!policy && isFeishuGroupMemberAllowed(policy, senderOpenId, false);
    });
  }
  const orchestrator = createImOrchestrator(
    buildFeishuAdapterCore(feishuIm, config, options.adapterPorts, {
      ...(options.companionBotId ? { companionBotId: options.companionBotId } : {}),
      ...(options.connectionId ? { connectionId: options.connectionId } : {}),
      readGroupPolicy: options.readGroupPolicy,
    }),
    {
      ...(options.instanceKey ? { instanceKey: options.instanceKey } : {}),
      ...(options.inboundSource ? { inboundSource: options.inboundSource } : {}),
      ...(options.companionBotId ? { companionBotId: options.companionBotId } : {}),
    },
  );
  const stopDispatch = feishuIm.enableGroupDispatch?.(() => JSON.stringify([
    options.connectionId, typeof options.companionBotId === 'function'
      ? options.companionBotId() : options.companionBotId,
  ]), resolveGroupPolicy);
  const detach = attachPersonalCards(feishuIm, options.instanceKey, options.companionBotId,
    id => orchestrator.turnRunner.scheduledOutputTarget?.(id));
  return { ...orchestrator, unregister() { stopDispatch?.(); detach(); orchestrator.unregister(); } };
}
