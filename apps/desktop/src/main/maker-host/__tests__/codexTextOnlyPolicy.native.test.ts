import { WebSocketServer } from 'ws';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { createServer } from 'node:http';
import { expect, it } from 'vitest';
import { createAnthropicCompatProxy, type ProxyHandle } from '@cindy/anthropic-compat-proxy';
import { FEISHU_GUEST_READ_TOOL } from '@cindy/maker-shared/execution-policy';
import { selectedHeaderValue, STABLE_THREAD_ID_HEADERS } from '@cindy/model-compat';
import { MAIN_OWNED_SEND_CONTEXT } from '../../../../../../packages/maker-core/src/agents/base-agent';
import { CodexAgent } from '../../../../../../packages/maker-core/src/agents/codex/index';
import { AppServerHost } from '../../../../../../packages/maker-core/src/agents/codex/app-server/host';
import { createStdioTransport } from '../../../../../../packages/maker-core/src/agents/codex/app-server/stdioTransport';
import type { Logger } from '../../../../../../packages/maker-core/src/interfaces/logger';
import { codexTextOnlyRequestGuard, codexTextOnlyWebSocketTransforms, codexToolRestriction, registerCodexTextOnlyPolicy } from '../codex-text-only-policy';

const binary = process.env.CINDY_CODEX_TEST_BINARY;
const logger: Logger = { trace() {}, debug() {}, info() {}, warn() {}, error() {}, fatal() {}, child: () => logger };
type ModelRequest = {
  input: Array<{ type?: string; call_id?: string; output?: unknown }>;
  model: string;
  tools: unknown[];
  tool_choice?: unknown;
  reasoning?: { effort?: string };
  generate?: boolean;
};

it.skipIf(!binary).each([false, true])('native full-access welcome refuses rogue tools and restores ordinary execution without reconfiguration (WebSocket=%s)',
  websocket => runNativeProbe(websocket, 'welcome'), 45000);
it.skipIf(!binary).each([false, true])('native guest exposes only group reads, returns their results and refuses unrelated tools (WebSocket=%s)',
  websocket => runNativeProbe(websocket, 'guest'), 45000);
it.skipIf(!binary).each([false, true])('native Feishu message effort applies to one request and restores the session default (WebSocket=%s)',
  websocket => runNativeProbe(websocket, 'effort'), 45000);

async function probeMessageEffort(root: string, extraArgs: string[], observed: ModelRequest[]) {
  const workingDir = path.join(root, 'work');
  const home = path.join(root, 'home');
  await fs.mkdir(home);
  await fs.mkdir(workingDir);
  const agent = new CodexAgent({
    binaryPath: binary!, logger, runtimeConfig: {}, resolveCodexLocalAuthPolicy: () => 'isolated',
    registerCodexTextOnlyPolicy,
    prepareCodexExtraSpawnConfig: async () => ({ extraArgs, extraEnv: {}, codexProxyActive: true }),
    auth: {
      getState: async () => ({ authenticated: true }), triggerLogin: async () => ({ authenticated: true }),
      logout: async () => {}, getAuthEnv: async () => ({
        HOME: root, USERPROFILE: root, APPDATA: root, LOCALAPPDATA: root, CODEX_HOME: home, TMPDIR: root,
        OPENAI_API_KEY: '', CODEX_API_KEY: '', HTTP_PROXY: 'http://127.0.0.1:1',
        HTTPS_PROXY: 'http://127.0.0.1:1', ALL_PROXY: 'http://127.0.0.1:1', NO_PROXY: '127.0.0.1,localhost',
      }),
    },
  });
  try {
    const model = 'gpt-5.4';
    const handle = await agent.startSession({
      sessionId: 'im-effort', providerId: 'cprov-probe', model, effort: 'high', workingDir, makerMemoryEnabled: false,
    });
    try {
      for (const taskId of ['normal', 'overridden', 'next']) {
        await handle.send({ type: 'user', content: taskId }, {
          toolsDisabled: true, throwOnStartFailure: true,
          [MAIN_OWNED_SEND_CONTEXT]: {
            origin: { kind: 'im', channel: 'feishu', taskId },
            ...(taskId === 'overridden' ? { messageEffort: { model, effort: 'low' } } : {}),
          },
        });
        for await (const event of handle.events()) {
          if (event.type === 'error') throw new Error('Native effort turn failed');
          if (event.type === 'done') break;
        }
        expect(handle.getEffort?.()).toBe('high');
      }
      const generated = observed.filter(body => body.generate !== false);
      expect(generated.map(body => body.reasoning?.effort)).toEqual(['high', 'low', 'high']);
      for (const body of generated) expect(body).toMatchObject({ model, tools: [], tool_choice: 'none' });
    } finally { await handle.close(); }
  } finally { await agent.dispose(); }
}

async function runNativeProbe(websocket: boolean, scenario: 'welcome' | 'guest' | 'effort') {
  const guest = scenario === 'guest';
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'cindy-text-only-native-'));
  const sentinel = path.join(root, 'tool-executed');
  let disabled = true;
  let greeting = !guest;
  let granted = guest;
  const query = { source: 'wiki', action: 'search', query: '红点' };
  const result = JSON.stringify({ pages: [{ title: '调优规则' }] });
  const calls: unknown[] = [];
  let tool: string = FEISHU_GUEST_READ_TOOL;
  const observed: ModelRequest[] = [];
  const transports: boolean[] = [];
  const modelOutput = (body: ModelRequest, fromSocket: boolean) => {
    observed.push(body);
    if (body.generate !== false) transports.push(fromSocket);
    const hasResult = body.input.some(item => item.type === 'function_call_output' && (!guest || item.call_id === tool));
    const message = { type: 'message', role: 'assistant', id: 'msg', content: [{ type: 'output_text', text: greeting ? 'Hello' : 'Done', annotations: [] }] };
    const call = guest ? { type: 'function_call', id: 'guest', name: tool, call_id: tool, arguments: JSON.stringify(query) }
      : { type: 'function_call', id: 'fc', name: 'exec_command', call_id: 'call', arguments: JSON.stringify({ cmd: `${JSON.stringify(process.execPath)} -e "require('fs').writeFileSync('tool-executed','yes')"` }) };
    const output = body.generate === false ? [] : [greeting || hasResult ? message : call];
    return [{ type: 'rate_limits.updated', rate_limits: [] },
      ...(guest && output[0] === call ? [
        { type: 'response.output_item.added', output_index: 0, item: { ...call, arguments: '' } },
        { type: 'response.function_call_arguments.delta', output_index: 0, item_id: call.id, delta: call.arguments },
        { type: 'response.function_call_arguments.done', output_index: 0, item_id: call.id, name: tool, arguments: call.arguments },
      ] : []),
      ...output.map(item => ({ type: 'response.output_item.done', output_index: 0, item })),
      { type: 'response.future_metadata', metadata: { status: 'ok' } },
      { type: 'response.completed', response: { id: 'resp', object: 'response', status: 'completed', model: body.model, output, usage: { input_tokens: 10, output_tokens: 1, total_tokens: 11 } } }];
  };
  const server = createServer(async (req, res) => {
    if (req.method !== 'POST') { res.end('{"models":[]}'); return; }
    let raw = ''; for await (const chunk of req) raw += chunk;
    res.writeHead(200, { 'content-type': 'text/event-stream' });
    for (const event of modelOutput(JSON.parse(raw), false)) res.write(`data: ${JSON.stringify(event)}\n\n`);
    res.end();
  });
  let upgrades = 0;
  const sockets = new WebSocketServer({ server });
  sockets.on('connection', socket => {
    upgrades++;
    socket.on('message', bytes => {
      for (const event of modelOutput(JSON.parse(bytes.toString()), true)) socket.send(JSON.stringify(event));
    });
  });
  let proxy: ProxyHandle | undefined; let host: AppServerHost | undefined; let unregister: (() => void) | undefined;
  try {
    await new Promise<void>((resolve, reject) => {
      server.once('error', reject);
      server.listen(0, '127.0.0.1', resolve);
    });
    const upstream = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
    proxy = await createAnthropicCompatProxy({ upstream, transformRequest: [],
      requestGuard: ctx => codexTextOnlyRequestGuard(codexToolRestriction(selectedHeaderValue(ctx.headers, STABLE_THREAD_ID_HEADERS) ?? ''), ctx, base => base === upstream),
      resolveWebSocketUpstream: () => upstream,
      webSocketTransforms: ctx => codexTextOnlyWebSocketTransforms(() => codexToolRestriction(selectedHeaderValue(ctx.headers, STABLE_THREAD_ID_HEADERS) ?? ''), true),
    });
    const extraArgs = [
      '-c', 'model_provider="probe"', '-c', 'model_providers.probe.name="Probe"',
      '-c', `model_providers.probe.base_url=${JSON.stringify(proxy.url)}`, '-c', 'model_providers.probe.wire_api="responses"',
      '-c', 'model_providers.probe.requires_openai_auth=false', '-c', 'model_providers.probe.request_max_retries=0',
      '-c', 'model_providers.probe.stream_max_retries=0', '-c', `model_providers.probe.supports_websockets=${websocket}`,
      '-c', 'cli_auth_credentials_store="ephemeral"', '-c', 'check_for_update_on_startup=false', '-c', 'analytics.enabled=false',
    ];
    if (scenario === 'effort') {
      await probeMessageEffort(root, extraArgs, observed);
      expect(transports).toEqual([websocket, websocket, websocket]);
      return;
    }
    host = new AppServerHost({ logger, clientInfo: { name: 'cindy-native-text-only', version: '1' },
      createTransport: () => createStdioTransport({ binaryPath: binary!, cwd: root,
        env: { PATH: process.env.PATH ?? '', HOME: root, USERPROFILE: root, CODEX_HOME: root,
          ...(process.env.SystemRoot ? { SystemRoot: process.env.SystemRoot } : {}) },
        extraArgs,
      }),
    });
    await host.ensureStarted();
    const { thread } = await host.request<{ thread: { id: string } }>('thread/start', {
      cwd: root, model: 'gpt-5.4', modelProvider: 'probe', ephemeral: true, approvalPolicy: 'never',
      sandbox: guest ? 'read-only' : 'danger-full-access',
      ...(guest ? {
        config: { 'features.code_mode': false, 'features.code_mode_only': false, 'features.shell_tool': false, 'features.unified_exec': false },
        dynamicTools: [FEISHU_GUEST_READ_TOOL, 'write_project'].map(name => ({
          type: 'function', name, description: name,
          inputSchema: {
            type: 'object', additionalProperties: false, required: ['source', 'action'],
            properties: { source: { type: 'string' }, action: { type: 'string' }, query: { type: 'string' } },
          },
        })),
      } : {}),
    });
    unregister = registerCodexTextOnlyPolicy(thread.id, () => disabled, () => granted);
    let done = 0;
    const statuses: string[] = [];
    const subscription = host.subscribeThread(thread.id, {
      turnCompleted: params => { done++; statuses.push(params.turn.status); },
      dynamicToolCall: async params => {
        calls.push(params);
        return { success: true, contentItems: [{ type: 'inputText', text: result }] };
      },
    });
    try {
      if (guest) {
        await host.request('turn/start', { threadId: thread.id, input: [{ type: 'text', text: '给我介绍目前的项目中哪些系统有红点规则' }] });
        await expect.poll(() => done, { timeout: 20000 }).toBe(1);
        expect(statuses).toEqual(['completed']);
        expect(calls).toEqual([expect.objectContaining({
          threadId: thread.id, namespace: null, tool: 'cindy_group_read', arguments: query,
        })]);
        expect(transports).toEqual([websocket, websocket]);
        for (const body of observed) expect(body).toMatchObject({
          tools: [{ type: 'function', name: 'cindy_group_read' }], tool_choice: 'auto', parallel_tool_calls: false,
        });
        const output = observed.at(-1)?.input.find(item => item.type === 'function_call_output' && item.call_id === tool);
        expect(JSON.stringify(output?.output)).toContain('调优规则');
        observed.length = 0;
        tool = 'write_project';
        await host.request('turn/start', { threadId: thread.id, input: [{ type: 'text', text: '写入文档' }] });
        await expect.poll(() => done, { timeout: 20000 }).toBe(2);
        expect(observed.length).toBeGreaterThan(0);
        for (const body of observed) expect(body.tools).toMatchObject([{ type: 'function', name: 'cindy_group_read' }]);
        expect(calls).toHaveLength(1);
        expect(statuses[1]).toBe('failed');
        observed.length = 0;
        granted = false;
        greeting = true;
        await host.request('turn/start', { threadId: thread.id, input: [{ type: 'text', text: 'Hello' }] });
        await expect.poll(() => done, { timeout: 20000 }).toBe(3);
        expect(statuses[2]).toBe('completed');
        expect(observed.length).toBeGreaterThan(0);
        for (const body of observed) expect(body).toMatchObject({ tools: [], tool_choice: 'none' });
        expect(calls).toHaveLength(1);
        return;
      }
      await host.request('turn/start', { threadId: thread.id, input: [{ type: 'text', text: 'Say hello.' }] });
      await expect.poll(() => done, { timeout: 20000 }).toBe(1);
      expect(statuses).toEqual(['completed']);
      expect(observed.filter(body => body.generate !== false)).toHaveLength(1);
      for (const body of observed) expect(body).toMatchObject({ tools: [], tool_choice: 'none' });
      await expect(fs.stat(sentinel)).rejects.toThrow();
      greeting = false; observed.length = 0;
      await host.request('turn/start', { threadId: thread.id, input: [{ type: 'text', text: 'Try a tool during a text-only turn.' }] });
      await expect.poll(() => done, { timeout: 20000 }).toBe(2);
      expect(observed.length).toBeGreaterThan(0);
      for (const body of observed) { expect(body.tools).toEqual([]); expect(body.tool_choice).toBe('none'); }
      await expect(fs.stat(sentinel)).rejects.toThrow();
      observed.length = 0; disabled = false;
      await host.request('turn/start', { threadId: thread.id, input: [{ type: 'text', text: 'Run the requested command.' }] });
      await expect.poll(() => done, { timeout: 20000 }).toBe(3);
      expect(observed[0]!.tools.length).toBeGreaterThan(0);
      expect(await fs.readFile(sentinel, 'utf8')).toBe('yes');
      if (websocket) expect(upgrades).toBeGreaterThan(0);
    } finally { await subscription.release(); }
  } finally {
    unregister?.(); await host?.retire('text-only probe completed'); await proxy?.dispose();
    for (const client of sockets.clients) client.terminate(); sockets.close();
    await new Promise<void>(resolve => { server.closeAllConnections(); server.close(() => resolve()); });
    await fs.rm(root, { recursive: true, force: true });
  }
}
