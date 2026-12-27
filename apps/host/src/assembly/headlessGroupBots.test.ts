import assert from 'node:assert/strict';
import test from 'node:test';
import { installedGhostStoragePart } from '../../../desktop/src/shared/pluginIdentity.js';
import { ownerScopedUserDataPath } from '../../../desktop/src/main/appSessionState.js';
import { getCurrentDbClientSnapshot } from '../../../desktop/src/main/localDb/client/current.js';
import { connectPluginImBinding, disconnectPluginImBindings } from '../../../desktop/src/main/im/shared/pluginImConnectionStoreCore.js';
import { boundTargetQueue, waitUntil } from '../test-support/plugin-target-queue-fixture.js';
import { assembleHeadlessGroupBots } from './headlessGroupBots.js';

test('headless group bridge uses an isolated companion queue and rechecks home, binding and execution lifetime', async t => {
  const botId = 'bot-1';
  const f = await boundTargetQueue(t, { companions: [botId] });
  const pluginId = installedGhostStoragePart(f.installed.get('query-full')!);
  f.db.prepare("INSERT INTO bot_profiles (id, display_name, description, status, created_at, updated_at) VALUES (?, 'Ada', 'Helper', 'active', 1, 1)").run(botId);
  f.db.prepare("INSERT INTO bot_profile_versions (id, bot_id, version, identity_source, created_at) VALUES ('v', ?, 1, 'Ada', 1)").run(botId);
  const binding = await connectPluginImBinding({
    channel: 'plugin', botId, pluginId, allowGroupPluginTools: true,
    groupPolicy: { guestPermission: 'read-only-project', projectDir: process.cwd() },
  }, 'Bridge');
  let current = true;
  let homed = true;
  let connected = true;
  const bots = assembleHeadlessGroupBots({
    current: () => current, maker: f.maker as never, owner: getCurrentDbClientSnapshot()!, root: ownerScopedUserDataPath(),
    created() {}, patch() {}, pluginRunning: () => connected, imConnected: () => connected,
    cloud: () => ({ connected: true, activeLaneCount: 2, lastCursor: '123', lastActivityAt: 40 }),
    companion: {
      canRun: id => homed && id === botId,
      captureHome: async () => ({ assertCurrent() { assert.ok(homed); } }),
      primaryRoute: async () => ({ ...f.route, harness: 'claude' as const }),
    },
  });
  f.bind(bots);
  const page = f.pages.get('query-full')!;
  const call = (body: object) => page.send('send', { type: 'tasks-request', ...body }) as Promise<{
    ok: boolean; data: { sessionId: string; revision: number; runId: string; activityPhase: string; companionImGroupOnly: boolean; companionImGroupPluginTools: boolean; items: unknown[] };
  }>;
  const capabilities = (await call({ kind: 'capabilities' })).data;
  assert.equal(capabilities.companionImGroupOnly, true);
  assert.equal(capabilities.companionImGroupPluginTools, false);
  assert.deepEqual((await call({ kind: 'listBindings' })).data, [{ id: binding.id, botId, botName: 'Ada', ownerPaired: false, allowGroupPluginTools: true }]);
  const lane = { botId, routeKey: 'room' };
  const ensure = { kind: 'ensureLane', ...lane, chatType: 'group' };
  assert.equal((await call({ ...ensure, chatType: 'direct' })).ok, false);
  assert.equal((await call({ ...ensure, permissionMode: 'auto' })).ok, false);
  const opened = await call(ensure);
  assert.ok(opened.ok, JSON.stringify(opened));
  const { sessionId: taskId, revision: expectedRevision } = opened.data;
  assert.equal((await call(ensure)).data.sessionId, taskId);
  const send = { kind: 'send', taskId, expectedRevision, lane, text: 'Question', requestKey: 'first',
    meta: { seq: 12, mentionedBot: true, replyTo: { author: 'Sam', text: 'Quoted message' } } };
  const result = await call(send);
  assert.ok(result.ok, JSON.stringify(result));
  const { runId } = result.data;
  assert.equal((await call(send)).data.runId, runId);
  assert.equal((await call({ ...send, meta: { seq: 13 } })).ok, false);
  await waitUntil(() => f.maker.getSession(taskId)?.sent.length === 1, 'headless group send');
  const live = f.maker.getSession(taskId)!;
  assert.match(JSON.stringify(live.sent), /Quoted message/);
  assert.equal(live.sendOptions[0]?.toolsDisabled, true);
  assert.equal((await call({ kind: 'getRun', runId, lane })).data.activityPhase, 'thinking');
  assert.equal((await call({ kind: 'getRun', runId })).ok, false);
  assert.ok((await call({ kind: 'readMessages', taskId, lane })).data.items.length > 0);
  f.db.exec(`
    INSERT INTO sessions (id, agent_kind, title, source, status, created_at, updated_at, last_activity_at)
    VALUES ('feishu-group', 'cc', 'Team', 'bot', 'active', 1, 9, 9), ('feishu-direct', 'cc', 'DM', 'bot', 'active', 1, 11, 11);
    INSERT INTO bot_session_links (id, bot_id, session_id, role, route_key, created_at)
    VALUES ('link-g', 'bot-1', 'feishu-group', 'channel', 'im:feishu:cli_fixture:g:oc_fixture', 1),
      ('link-d', 'bot-1', 'feishu-direct', 'channel', 'im:feishu:cli_fixture:dm:other', 1);
  `);
  const health = await bots.snapshot();
  assert.equal(health?.activeLaneCount, 4);
  assert.deepEqual(health?.channels.find(channel => channel.channel === 'feishu'),
    { channel: 'feishu', connected: true, activeLaneCount: 1, lastActivityAt: 9, lastCursor: null });
  assert.equal(health?.channels.find(channel => channel.pluginId === pluginId)?.lastCursor, 12);
  assert.doesNotMatch(JSON.stringify(health), /Quoted message|Question/);
  assert.ok((await call({ kind: 'reportStatus', botId, status: 'offline' })).ok);
  assert.equal((await bots.snapshot())?.activeLaneCount, 3);
  assert.ok((await call({ kind: 'reportStatus', botId, status: 'connected' })).ok);
  assert.equal((await bots.snapshot())?.activeLaneCount, 4);
  connected = false;
  assert.equal((await bots.snapshot())?.activeLaneCount, 2);
  homed = false;
  assert.equal((await call({ kind: 'getRun', runId, lane })).ok, false);
  homed = true;
  await disconnectPluginImBindings(entry => entry.id === binding.id);
  assert.equal((await call({ ...send, requestKey: 'next' })).ok, false);
  assert.equal((await bots.snapshot())?.channels.some(channel => channel.pluginId === pluginId), false);
  current = false;
  assert.equal(await bots.snapshot(), null);
  assert.equal(live.sent.length, 1);
});
