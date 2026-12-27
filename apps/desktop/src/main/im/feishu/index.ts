import { attachPersonalCards } from './personalCards.js';
import type { FeishuIM } from '@cindy/im';

import {
  DEFAULT_FEISHU_GROUP_BOT_POLICY,
  type FeishuGroupBotPolicy,
} from '../../../shared/botImConnection.js';
import {
  feishuConnectionSettingsKey,
  readFeishuGroupBotPolicy,
} from '../shared/chatSettingsStore.js';
import { createImOrchestrator, type ImOrchestrator } from '../shared/orchestrator';
import type { ImOrchestratorConfig } from '../shared/types';
import { buildFeishuAdapterCore, type FeishuAdapterPorts } from './adapterCore';
import { isFeishuGroupMemberAllowed } from './permissionPolicy';

export type FeishuOrchestratorConfig = ImOrchestratorConfig;

export interface WireFeishuOrchestratorOptions {
  adapterPorts: FeishuAdapterPorts;
  instanceKey?: string;
  inboundSource?: 'teammate';
  companionBotId?: string | (() => string | null);
  connectionId?: string;
  readGroupPolicy?: (chatId: string) => FeishuGroupBotPolicy;
}

export function wireFeishuOrchestrator(
  feishuIm: FeishuIM,
  config: ImOrchestratorConfig,
  options: WireFeishuOrchestratorOptions,
): ImOrchestrator {
  feishuIm.enableScheduledTopicUpgrade();
  const resolveGroupPolicy = (chatId: string): FeishuGroupBotPolicy => {
    if (options.readGroupPolicy) return options.readGroupPolicy(chatId);
    const key = options.connectionId ? feishuConnectionSettingsKey(options.connectionId) : feishuIm.getBotAppId();
    if (!key) return DEFAULT_FEISHU_GROUP_BOT_POLICY;
    return readFeishuGroupBotPolicy(key, chatId);
  };
  feishuIm.setGroupActivation?.((chatId) => resolveGroupPolicy(chatId).groupActivation);
  feishuIm.setSummaryEnabled?.((chatId) => resolveGroupPolicy(chatId).summaryEnabled === true);
  if (options.connectionId) {
    feishuIm.setGuests?.((chatId, senderOpenId) =>
      isFeishuGroupMemberAllowed(resolveGroupPolicy(chatId), senderOpenId, false),
    );
  }
  const orchestrator = createImOrchestrator(
    buildFeishuAdapterCore(feishuIm, config, options.adapterPorts, {
      ...(options.companionBotId ? { companionBotId: options.companionBotId } : {}),
      ...(options.connectionId ? { connectionId: options.connectionId } : {}),
      readGroupPolicy: resolveGroupPolicy,
    }),
    {
      ...(options.instanceKey ? { instanceKey: options.instanceKey } : {}),
      ...(options.inboundSource ? { inboundSource: options.inboundSource } : {}),
      ...(options.companionBotId ? { companionBotId: options.companionBotId } : {}),
    },
  );
  const detach = attachPersonalCards(feishuIm, options.instanceKey, options.companionBotId,
    id => orchestrator.turnRunner.scheduledOutputTarget?.(id));
  return { ...orchestrator, unregister() { detach(); orchestrator.unregister(); } };
}
