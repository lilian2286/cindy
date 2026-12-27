import { expect, expectTypeOf, it } from 'vitest';
import {
  PLUGIN_IM_BRIDGE_OPERATIONS, type PluginImBridgeMessageMeta, type PluginImBridgeMessages, type PluginImBridgeProgress,
} from '../index.js';

it('exports the bridge subset with optional cursor, quote, context and progress', () => {
  expect(PLUGIN_IM_BRIDGE_OPERATIONS).toEqual(['listBindings', 'ensureLane', 'send', 'getRun', 'readMessages']);
  expectTypeOf<{}>().toMatchTypeOf<PluginImBridgeMessageMeta>();
  expectTypeOf<{}>().toMatchTypeOf<PluginImBridgeProgress>();
  expectTypeOf<PluginImBridgeMessageMeta['seq']>().toEqualTypeOf<string | number | undefined>();
  expectTypeOf<PluginImBridgeMessages['activityPhase']>().toEqualTypeOf<
    'typing' | 'thinking' | 'tool' | 'responding' | 'idle' | undefined
  >();
  const page: PluginImBridgeMessages = { items: [{ id: '1', role: 'assistant', content: 'ok', createdAt: 1 }], nextCursor: null };
  expect(page.items[0]?.summary).toBeUndefined();
});
