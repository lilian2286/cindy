import { adaptPluginImGroupToExecutionSubject } from '@cindy/maker-shared/execution-policy';
import type { InteractionDecision, InteractionRequest } from '@cindy/maker-core';
import { evaluateChannelGroupToolCall } from '../im/shared/channelToolPolicy.js';
import { resolveGroupTurnPolicy } from '../policy/executionPolicyBridgeCore.js';
import { pluginImStorageRoute, readPluginImGroupPolicy, type PluginImTaskAdmission } from './pluginImTaskAdmissionCore.js';

export const PLUGIN_GROUP_RUNTIME = Symbol('plugin-group-runtime');

export interface PluginGroupRuntime {
  getTurnGeneration?(): number;
  readOnlyTools?: boolean;
  workDir: string;
}

type Permission = Extract<InteractionRequest, { kind: 'permission' }>;
type Guard = (request: Permission) => Promise<InteractionDecision>;
const activeGuards = new WeakMap<object, Guard>();

export function pluginImGroupPermission(session: object, request: Permission) {
  return activeGuards.get(session)?.(request);
}

export function resolvePluginImGroupTurn(
  botId: string | null, sessionId: string, routeKey: string, admission?: PluginImTaskAdmission,
) {
  const settings = botId && admission?.restricted && admission.botId === botId && admission.target === 'channel'
    ? readPluginImGroupPolicy(botId, sessionId, routeKey) : null;
  const subject = adaptPluginImGroupToExecutionSubject({
    botId, sessionId, routeKey, settings,
    allowGroupPluginTools: settings?.allowGroupPluginTools === true
      && settings.generation === admission?.generation && settings.bindingId === admission.bindingId
      && routeKey === pluginImStorageRoute({ ...settings, id: settings.bindingId }, {
        routeKey: admission.routeKey, chatType: 'group', isOwnerLane: false,
      }),
  });
  const policy = resolveGroupTurnPolicy(subject, { origin: { kind: 'hook', source: 'plugin-im' }, taskPermissionMode: 'ask' });
  if (!policy.admitted || !policy.readOnlyTools || !settings) return { toolsDisabled: true as const };
  const matches = (session: PluginGroupRuntime) => {
    const current = readPluginImGroupPolicy(settings.botId, sessionId, routeKey);
    return session.readOnlyTools === true && session.workDir === policy.projectDir
      && current?.generation === settings.generation && current.mode === 'plugin-tools'
      && current.projectDir === policy.projectDir;
  };
  return {
    [PLUGIN_GROUP_RUNTIME](session: PluginGroupRuntime, activate = false) {
      if (!matches(session)) return false;
      if (!activate) return true;
      const generation = session.getTurnGeneration?.();
      if (generation === undefined) return false;
      const current = () => activeGuards.get(session) === guard && session.getTurnGeneration?.() === generation
        && matches(session);
      const guard: Guard = async request => {
        try {
          if (current() && await evaluateChannelGroupToolCall(subject, request.toolName, request.input) === 'allow'
            && current()) return { kind: 'permission', behavior: 'allow', updatedInput: request.input };
        } catch {
          return { kind: 'permission', behavior: 'deny', reason: 'Group authorization unavailable' };
        }
        return { kind: 'permission', behavior: 'deny', reason: 'Group tool access denied' };
      };
      activeGuards.set(session, guard);
      return true;
    },
  };
}
