import { expect, it, vi } from 'vitest';
import { isPluginImGuestRouteKey, matchesPluginImTaskAdmission, pluginImStorageRoute, readPluginImGroupPolicy } from '../pluginImTaskAdmissionCore.js';
import { PLUGIN_IM_BRIDGE_CAPABILITIES } from '../../../shared/pluginImBridge.js';

const group = { botId: 'b', sessionId: 's', routeKey: 'room', chatType: 'group', target: 'channel', isOwnerLane: false, revision: 1 } as const;
const direct = { ...group, chatType: 'direct' } as const;
const binding = { id: '123456abcdef', generation: 'g', botId: 'b', pluginId: 'p', active: true, lanes: [group, direct], allowGroupPluginTools: true };
vi.mock('../../im/shared/pluginImConnectionStoreCore.js', () => ({ readPluginImBindings: () => [binding] }));
vi.mock('../../../shared/pluginImBridge.js', () => ({ PLUGIN_IM_BRIDGE_CAPABILITIES: { companionImGroupPluginTools: true } }));

it('recognizes only the exact active group session before preserving companion identity', () => {
  const route = pluginImStorageRoute(binding, group);
  expect(isPluginImGuestRouteKey(route)).toBe(true);
  expect(readPluginImGroupPolicy('b', 's', route)).toMatchObject({ preserveIdentity: true, bindingId: binding.id });
  expect(readPluginImGroupPolicy('b', 's', pluginImStorageRoute(binding, direct))).toBeNull();
  expect(readPluginImGroupPolicy('b', 's', route + ':auto')).toBeNull();
  expect(readPluginImGroupPolicy('b', 's', null)).toBeNull();
  expect(readPluginImGroupPolicy('b', 'other', route)).toBeNull();
  expect(readPluginImGroupPolicy('other', 's', route)).toBeNull();
});

it('projects explicit group consent to the policy adapter while retaining restricted admission', () => {
  expect(PLUGIN_IM_BRIDGE_CAPABILITIES.companionImGroupPluginTools).toBe(true);
  const route = pluginImStorageRoute(binding, group);
  expect(readPluginImGroupPolicy('b', 's', route)).toMatchObject({ mode: 'plugin-tools', allowGroupPluginTools: true });
  const admission = { botId: 'b', bindingId: binding.id, generation: 'g', target: group.target, routeKey: 'room', restricted: true };
  expect(matchesPluginImTaskAdmission({ ...group, binding }, admission)).toBe(true);
  expect(matchesPluginImTaskAdmission({ ...group, binding }, { ...admission, restricted: false })).toBe(false);
  expect(matchesPluginImTaskAdmission({ ...group, binding }, { ...admission, generation: 'old' })).toBe(false);
});
