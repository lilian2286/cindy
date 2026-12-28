import type { Effort, Session } from '@cindy/maker-core';
import { effectiveSourceIdForModel, getModel, type ProviderView } from '@cindy/model-providers';
import { EFFORT_VALUES } from '@cindy/model-providers/effort-resolution';
import { getSessionSubscriptionAccount } from '../../subscription-accounts/session.js';
import type { FeishuMessageEffort } from './messageEffort.js';

export const effortUnavailable = '当前模型或执行环境不支持本条指定的推理档位，消息未发送给模型。请去掉前缀或选择支持该档位的模型。';

export async function resolveMessageEffort(
  session: Pick<Session, 'agentKind' | 'agentDeviceId' | 'remoteHostId' | 'model' | 'id' | 'capabilities'>,
  providerId: string | null | undefined, requested: FeishuMessageEffort,
  list: (allowSideEffects: boolean) => Promise<ProviderView[]>,
) {
  const { agentKind, model } = session;
  if (session.agentDeviceId || session.remoteHostId || !model || (agentKind !== 'codex' && agentKind !== 'pi')) return;
  const account = agentKind === 'codex' ? getSessionSubscriptionAccount(session.id) : undefined;
  let supported: readonly Effort[] | undefined;
  if (account?.readCodexModelEfforts) {
    supported = account.readCodexModelEfforts(model) ?? undefined;
  } else {
    const providers = await list(false);
    const id = providerId || effectiveSourceIdForModel(providers, null, model, agentKind);
    const provider = providers.find(candidate => candidate.id === id);
    const entry = provider && getModel(provider, model, agentKind);
    if (!entry || entry.effortsUnknown || entry.disabled) return;
    supported = entry.efforts;
  }
  const { effortLevels: levels, effort: capability } = session.capabilities;
  if (!levels?.length || !capability?.supported) return;
  const choices = EFFORT_VALUES.filter(value => supported?.includes(value)
    && levels.some(level => level.id === value));
  const effort = requested === 'max' ? choices.at(-1) : choices.find(value => value === requested);
  if (effort && session.model === model) return { model, effort };
}
