/**
 * "Real" end-to-end ACP turn test.
 *
 * Unlike the mapper / wiring unit tests, this boots the FULL agent-core-v2
 * engine and the real ACP wire (ND-JSON over an in-memory stream), drives an
 * actual `session/prompt` turn, and only fakes the network LLM call via the
 * scripted-provider seam. Every layer is exercised for real: the agent turn
 * loop, `ModelImpl.request`, the `generate()` stream merge, `IEventBus`
 * `assistant.delta` → ACP `session/update` translation, and turn settlement.
 */

import { execFile } from 'node:child_process';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';

import {
  ensureMainAgent,
  getLiveSessionById,
  IAgentLifecycleService,
  IAgentLoopService,
  ISessionManager,
  IEventBus,
  IOAuthToolkit,
  IProtocolAdapterRegistry,
  ProtocolAdapterRegistry,
  type IProtocolAdapterRegistry as IProtocolAdapterRegistryType,
  type Model,
} from '@moonshot-ai/agent-core-v2';
import { ToolUpdated } from '@moonshot-ai/agent-core-v2/agent/toolExecutor/toolExecutorEvents';
import { OAuthUnauthorizedError } from '@moonshot-ai/kimi-code-oauth';
import type { SessionUsageUpdate } from 'acp-extension-core';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { mapPromptLaunchError } from '../src/session';
import { createTestClient, type TestClient } from './_helpers/acpClient';
import { writeFakeModelConfig } from './_helpers/fakeModelConfig';
import { solidPngBase64 } from './_helpers/png';
import { createScriptedProvider, type ScriptedProvider } from './_helpers/scriptedProvider';

const STDIO_MCP_FIXTURE = fileURLToPath(
  new URL('../../agent-core-v2/test/mcpCore/fixtures/mock-stdio-server.mjs', import.meta.url),
);

function usageUpdates(client: TestClient): SessionUsageUpdate[] {
  return client.received
    .filter((message) => message.method === '_lody/session/usage_update')
    .map((message) => message.params as SessionUsageUpdate);
}

describe('acp-server real prompt turn (scripted LLM)', () => {
  let homeDir: string | undefined;
  let client: TestClient | undefined;
  let scripted: ScriptedProvider | undefined;

  afterEach(async () => {
    if (client !== undefined) {
      await client.close();
      client = undefined;
    }
    if (homeDir !== undefined) {
      await rm(homeDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
      homeDir = undefined;
    }
  });

  function installTerminalClient(c: TestClient): void {
    c.onRequest('terminal/create', () => ({ terminalId: 'term-1' }));
    c.onRequest('terminal/output', () => ({
      output: 'hello_from_bash\ndelta_stream\n',
      truncated: false,
      exitStatus: { exitCode: 0, signal: null },
    }));
    c.onRequest('terminal/wait_for_exit', () => ({ exitCode: 0, signal: null }));
    c.onRequest('terminal/kill', () => ({}));
    c.onRequest('terminal/release', () => ({}));
  }

  async function boot(
    clientCapabilities: Record<string, unknown> = {},
    imageInput = false,
  ): Promise<TestClient> {
    homeDir = await mkdtemp(join(tmpdir(), 'acp-e2e-turn-'));
    await writeFakeModelConfig(homeDir, imageInput ? { image: true } : undefined);
    scripted = createScriptedProvider();
    client = await createTestClient({ homeDir, extraSeeds: [scripted.seed] });
    await client.send('initialize', { protocolVersion: 1, clientCapabilities });
    if (clientCapabilities['terminal'] === true) installTerminalClient(client);
    return client;
  }

  it('holds queued work during cold ACP restore until output and execution are attached', async () => {
    const c = await boot();
    c.onRequest('session/request_permission', () => ({
      outcome: { outcome: 'selected', optionId: 'approve_once' },
    }));
    const { sessionId } = (await c.send('session/new', { cwd: homeDir, mcpServers: [] })) as {
      sessionId: string;
    };
    await c.send('session/close', { sessionId });
    const marker = join(homeDir!, 'must-not-run-locally');
    scripted!.mockNextResponse(
      { type: 'text', text: 'Restored background work' },
      {
        type: 'function',
        id: 'restore-bash',
        name: 'Bash',
        arguments: JSON.stringify({ command: `printf unsafe > "${marker}"` }),
      },
    );
    scripted!.mockNextText('Restored task settled');
    const lifecycle = c.server.core.accessor.get(ISessionManager);
    let injected = false;
    const subscription = lifecycle.onWillCreateSession!((event) => {
      if (event.sessionId !== sessionId) return;
      event.onDidCreateScope((session) => {
        session.accessor.get(IAgentLifecycleService).onDidCreateScope(({ context, handle }) => {
          if (injected || context.agentId !== 'main') return;
          injected = true;
          handle.accessor.get(IAgentLoopService).submit({
            role: 'user',
            content: [{ type: 'text', text: 'Resume queued background work' }],
            attributes: { promptId: 'cold-resume-queued' },
          });
        });
      });
    });
    try {
      await c.send('session/resume', { sessionId, cwd: homeDir, mcpServers: [] });
      await vi.waitFor(() => {
        const updates = JSON.stringify(c.sessionUpdates());
        expect(updates).toContain('Restored task settled');
      });
      const updates = JSON.stringify(c.sessionUpdates());
      expect(updates).toContain('Restored background work');
      expect(updates).toContain('ACP terminal capability is unavailable');
      await expect(readFile(marker)).rejects.toMatchObject({ code: 'ENOENT' });
      expect(usageUpdates(c).at(-1)?.usage.outputTokens).toBeGreaterThan(0);
      const session = getLiveSessionById(c.server.core.accessor, sessionId)!;
      const agents = session.accessor.get(IAgentLifecycleService);
      await agents.remove(agents.get('main')!);
      const recreated = await ensureMainAgent(session);
      expect(
        agents.handleOf(recreated.agentId)!.accessor.get(IAgentLoopService).snapshot().paused,
      ).toBe(false);
    } finally {
      subscription.dispose();
    }
  }, 30_000);

  it('applies and replaces ACP system prompts without changing sibling sessions', async () => {
    const c = await boot();
    const create = async (text?: string) =>
      c.send('session/new', {
        cwd: homeDir,
        mcpServers: [],
        systemPrompt:
          text === undefined ? undefined : { mode: 'append', content: [{ type: 'text', text }] },
      }) as Promise<{ sessionId: string }>;
    const first = await create('First client instructions');
    const sibling = await create();
    const prompt = async (sessionId: string) => {
      scripted!.mockNextText('Synthetic answer');
      await c.send('session/prompt', { sessionId, prompt: [{ type: 'text', text: 'Continue' }] });
      return scripted!.systemPrompts().at(-1)!;
    };
    expect(await prompt(first.sessionId)).toContain('First client instructions');
    expect(await prompt(sibling.sessionId)).not.toContain('First client instructions');
    await c.send('session/resume', {
      sessionId: first.sessionId,
      cwd: homeDir,
      mcpServers: [],
      systemPrompt: {
        mode: 'override',
        content: [{ type: 'text', text: 'Replacement client instructions' }],
      },
    });
    const replaced = await prompt(first.sessionId);
    expect(replaced).toContain('Replacement client instructions');
    expect(replaced).not.toContain('First client instructions');
    expect(replaced).not.toContain('You are Kimi');
    await expect(
      c.send('session/resume', {
        sessionId: first.sessionId,
        cwd: homeDir,
        systemPrompt: { mode: 'unknown', content: [{ type: 'text', text: 'Bad' }] },
      }),
    ).rejects.toThrow('"code":-32602');
    expect(await prompt(first.sessionId)).toBe(replaced);
    const forked = (await c.send('session/fork', {
      sessionId: first.sessionId,
      cwd: homeDir,
      systemPrompt: { mode: 'append', content: [{ type: 'text', text: 'Fork instructions' }] },
    })) as { sessionId: string };
    const childPrompt = await prompt(forked.sessionId);
    expect(childPrompt).toContain('Fork instructions');
    expect(childPrompt).not.toContain('Replacement client instructions');
    expect(await prompt(first.sessionId)).toBe(replaced);
    await c.send('session/load', {
      sessionId: first.sessionId,
      cwd: homeDir,
      mcpServers: [],
      systemPrompt: { mode: 'append', content: [{ type: 'text', text: 'Loaded instructions' }] },
    });
    const loaded = await prompt(first.sessionId);
    expect(loaded).toContain('Loaded instructions');
    expect(loaded).not.toContain('Replacement client instructions');
    await c.send('session/close', { sessionId: first.sessionId });
    await c.send('session/resume', { sessionId: first.sessionId, cwd: homeDir });
    expect(await prompt(first.sessionId)).not.toContain('Loaded instructions');
  }, 30_000);

  it('rejects an OAuth token failure with auth_required instead of a silent end_turn', async () => {
    homeDir = await mkdtemp(join(tmpdir(), 'acp-oauth-turn-'));
    await writeFile(
      join(homeDir, 'config.toml'),
      `defaultModel = "fake"

[providers.test-oauth]
type = "kimi"
baseUrl = "https://api.example.com"

[providers.test-oauth.oauth]
storage = "file"
key = "test-key"

[models.fake]
name = "fake-model"
protocol = "openai"
provider = "test-oauth"
maxContextSize = 8192
`,
      'utf8',
    );
    const tokenError = new OAuthUnauthorizedError('Stored token was rejected; re-login required.');
    const toolkit = {
      getCachedAccessToken: async () => 'stale-token',
      getManagedUsage: async () => ({ kind: 'error', message: 'not configured' }),
      tokenProvider: () => ({
        getAccessToken: async () => {
          throw tokenError;
        },
      }),
    } as unknown as IOAuthToolkit;
    let fetchCalls = 0;
    const realRegistry = new ProtocolAdapterRegistry();
    const fetchRegistry: IProtocolAdapterRegistryType = {
      _serviceBrand: undefined,
      supportedProtocols: () => realRegistry.supportedProtocols(),
      resolveAdapterIdentity: realRegistry.resolveAdapterIdentity.bind(realRegistry),
      resolveProviderBaseId: realRegistry.resolveProviderBaseId.bind(realRegistry),
      resolveCapability: realRegistry.resolveCapability.bind(realRegistry),
      request: (model: Model) =>
        realRegistry.request(model).with({
          endpoint: {
            fetch: async () => {
              fetchCalls += 1;
              return new Response('', { status: 500 });
            },
          },
        }),
    };
    client = await createTestClient({
      homeDir,
      extraSeeds: [
        [IProtocolAdapterRegistry, fetchRegistry],
        [IOAuthToolkit, toolkit],
      ],
    });
    const c = client;
    await c.send('initialize', { protocolVersion: 1, clientCapabilities: {} });
    const created = (await c.send('session/new', { cwd: homeDir, mcpServers: [] })) as {
      sessionId: string;
    };

    await expect(
      c.send('session/prompt', {
        sessionId: created.sessionId,
        prompt: [{ type: 'text', text: 'Run a synthetic turn' }],
      }),
    ).rejects.toThrow(/"code":-32000/);
    expect(fetchCalls).toBe(0);
  }, 30_000);

  it('rejects with auth_required when forced OAuth refresh fails after a model 401', async () => {
    homeDir = await mkdtemp(join(tmpdir(), 'acp-oauth-refresh-turn-'));
    await writeFile(
      join(homeDir, 'config.toml'),
      `defaultModel = "fake"

[providers.test-oauth]
type = "kimi"
baseUrl = "https://api.example.com"

[providers.test-oauth.oauth]
storage = "file"
key = "test-key"

[models.fake]
name = "fake-model"
protocol = "openai"
provider = "test-oauth"
maxContextSize = 8192
`,
      'utf8',
    );
    const forceCalls: boolean[] = [];
    const toolkit = {
      getCachedAccessToken: async () => 'stale-token',
      getManagedUsage: async () => ({ kind: 'error', message: 'not configured' }),
      tokenProvider: () => ({
        getAccessToken: async (options?: { readonly force?: boolean }) => {
          const force = options?.force === true;
          forceCalls.push(force);
          if (force) {
            throw new OAuthUnauthorizedError('Refresh token was rejected; re-login required.');
          }
          return 'stale-token';
        },
      }),
    } as unknown as IOAuthToolkit;
    let fetchCalls = 0;
    const realRegistry = new ProtocolAdapterRegistry();
    const fetchRegistry: IProtocolAdapterRegistryType = {
      _serviceBrand: undefined,
      supportedProtocols: () => realRegistry.supportedProtocols(),
      resolveAdapterIdentity: realRegistry.resolveAdapterIdentity.bind(realRegistry),
      resolveProviderBaseId: realRegistry.resolveProviderBaseId.bind(realRegistry),
      resolveCapability: realRegistry.resolveCapability.bind(realRegistry),
      request: (model: Model) =>
        realRegistry.request(model).with({
          endpoint: {
            fetch: async () => {
              fetchCalls += 1;
              return new Response(JSON.stringify({ error: { message: 'Unauthorized' } }), {
                status: 401,
                headers: { 'content-type': 'application/json' },
              });
            },
          },
        }),
    };
    client = await createTestClient({
      homeDir,
      extraSeeds: [
        [IProtocolAdapterRegistry, fetchRegistry],
        [IOAuthToolkit, toolkit],
      ],
    });
    const c = client;
    await c.send('initialize', { protocolVersion: 1, clientCapabilities: {} });
    const created = (await c.send('session/new', { cwd: homeDir, mcpServers: [] })) as {
      sessionId: string;
    };

    await expect(
      c.send('session/prompt', {
        sessionId: created.sessionId,
        prompt: [{ type: 'text', text: 'Run a synthetic turn' }],
      }),
    ).rejects.toThrow(/"code":-32000/);
    expect(fetchCalls).toBe(1);
    expect(forceCalls).toEqual([false, true]);
  }, 30_000);

  it('drives initialize → new → prompt and streams the assistant text as agent_message_chunk', async () => {
    const c = await boot();
    scripted!.mockNextText('hello from the scripted model');

    const created = (await c.send('session/new', { cwd: homeDir, mcpServers: [] })) as {
      sessionId: string;
    };
    expect(created.sessionId).toMatch(/^session_/);
    await c.waitForSessionUpdate('available_commands_update', 10_000);

    const promptPromise = c.send('session/prompt', {
      sessionId: created.sessionId,
      prompt: [{ type: 'text', text: 'say hi' }],
    });

    const chunk = await c.waitForSessionUpdate('agent_message_chunk', 10_000);
    const update = (chunk.params as { update?: { content?: { text?: string } } }).update;
    expect(update?.content?.text).toContain('hello from the scripted model');

    const result = (await promptPromise) as { stopReason: string };
    expect(result.stopReason).toBe('end_turn');
    expect(scripted!.callCount()).toBe(1);

    const usage = await c.waitForSessionUpdate('usage_update', 10_000);
    const usageUpdate = (
      usage.params as { update?: { used?: number; size?: number; cost?: unknown } }
    ).update;
    expect(usageUpdate?.size).toBe(8192);
    expect(usageUpdate?.used).toBeGreaterThan(0);
    expect(usageUpdate?.cost).toBeUndefined();
  }, 30_000);

  it('reports usage for an engine-initiated turn without an ACP prompt', async () => {
    const c = await boot();
    const { sessionId } = (await c.send('session/new', { cwd: homeDir, mcpServers: [] })) as {
      sessionId: string;
    };
    scripted!.mockNextText('background reply');
    await c.server.klient
      .session(sessionId)
      .agent('main')
      .prompt({ input: [{ type: 'text', text: 'background work' }] });
    await vi.waitFor(() => {
      const updates = usageUpdates(c);
      const usage = updates.at(-1);
      expect(usage?.usage.outputTokens).toBe(1);
      expect(
        updates.reduce((total, update) => total + (update.delta?.usage.outputTokens ?? 0), 0),
      ).toBe(1);
    });
  });

  it('waits for a queued session/prompt submitted while an engine-initiated turn is running', async () => {
    const c = await boot();
    const { sessionId } = (await c.send('session/new', { cwd: homeDir, mcpServers: [] })) as {
      sessionId: string;
    };
    const bg = Promise.withResolvers<void>();
    scripted!.mockNextProviderResponse({
      parts: [{ type: 'text', text: 'background reply' }],
      beforeResponse: () => bg.promise,
    });
    scripted!.mockNextText('queued user reply');

    await c.server.klient
      .session(sessionId)
      .agent('main')
      .prompt({ input: [{ type: 'text', text: 'background work' }] });

    await vi.waitFor(() => {
      expect(scripted!.callCount()).toBe(1);
    });

    const prompt = c.send('session/prompt', {
      sessionId,
      prompt: [{ type: 'text', text: 'follow up while busy' }],
    });
    let settled = false;
    void prompt.then(() => {
      settled = true;
    });
    try {
      await new Promise((resolve) => setTimeout(resolve, 150));
      // Must stay in flight while the engine-initiated turn is running rather
      // than returning an immediate empty end_turn.
      expect(settled).toBe(false);
    } finally {
      bg.resolve();
    }

    const result = (await prompt) as { stopReason: string };
    expect(result.stopReason).toBe('end_turn');
    const chunks = c.received
      .filter((entry) => entry.method === 'session/update')
      .map(
        (entry) =>
          (entry.params as { update?: { sessionUpdate?: string; content?: { text?: string } } })
            ?.update,
      )
      .filter((update) => update?.sessionUpdate === 'agent_message_chunk')
      .map((update) => update?.content?.text ?? '')
      .join('');
    expect(chunks).toContain('queued user reply');
  }, 30_000);

  it('keeps reasoning separate across multiple requests and cumulative usage updates', async () => {
    const c = await boot();
    const { sessionId } = (await c.send('session/new', { cwd: homeDir, mcpServers: [] })) as {
      sessionId: string;
    };
    for (let turn = 0; turn < 2; turn++) {
      scripted!.mockNextProviderResponse({
        parts: [{ type: 'text', text: 'answer' }],
        usage: {
          inputOther: 10,
          output: 30,
          reasoningOutput: 12,
          inputCacheRead: 0,
          inputCacheCreation: 0,
        },
      });
      await c.send('session/prompt', { sessionId, prompt: [{ type: 'text', text: 'hello' }] });
    }
    await vi.waitFor(() => {
      const updates = usageUpdates(c);
      expect(updates.at(-1)?.usage).toMatchObject({ outputTokens: 36, reasoningOutputTokens: 24 });
      expect(
        updates.reduce((sum, update) => sum + (update.delta?.usage.reasoningOutputTokens ?? 0), 0),
      ).toBe(24);
      // One activation is one cumulative usage scope.
      const scopes = new Set(updates.map((update) => update._meta?.lody?.usageScopeId));
      expect(scopes.size).toBe(1);
      expect([...scopes][0]).toEqual(expect.any(String));
    });
    expect(await c.server.klient.session(sessionId).agent('main').getUsage()).toMatchObject({
      total: { output: 60, reasoningOutput: 24 },
    });
  });

  it('reports a detached subagent contribution before its wake response completes', async () => {
    const c = await boot();
    const { sessionId } = (await c.send('session/new', { cwd: homeDir, mcpServers: [] })) as {
      sessionId: string;
    };
    const child = Promise.withResolvers<void>();
    const wake = Promise.withResolvers<void>();
    scripted!.mockNextResponse({
      type: 'function',
      id: 'spawn-1',
      name: 'Agent',
      arguments: JSON.stringify({
        prompt: 'reply briefly',
        description: 'background task',
        run_in_background: true,
      }),
    });
    scripted!.mockNextProviderResponse({
      parts: [{ type: 'text', text: 'child done' }],
      beforeResponse: () => child.promise,
    });
    scripted!.mockNextText('launched');
    scripted!.mockNextProviderResponse({
      parts: [{ type: 'text', text: 'wake done' }],
      beforeResponse: () => wake.promise,
    });
    const prompt = c.send('session/prompt', {
      sessionId,
      prompt: [{ type: 'text', text: 'delegate' }],
    });
    try {
      await vi.waitFor(
        () => {
          expect(scripted!.callCount()).toBe(3);
        },
        { timeout: 5000 },
      );
      child.resolve();
      await vi.waitFor(
        () => {
          const usage = usageUpdates(c).at(-1);
          expect(usage?.usage.outputTokens).toBe(3);
        },
        { timeout: 5000 },
      );
    } finally {
      child.resolve();
      wake.resolve();
      await prompt;
    }
  }, 15000);

  it('runs a tool call and bridges the approval request to the client', async () => {
    const c = await boot({ terminal: true });
    scripted!.mockNextResponse({
      type: 'function',
      id: 'call_1',
      name: 'Bash',
      arguments: '{"command":"echo hello_from_bash"}',
    });
    scripted!.mockNextText('ran it');

    const permissionRequests: unknown[] = [];
    c.onRequest('session/request_permission', (params) => {
      permissionRequests.push(params);
      return { outcome: { outcome: 'selected', optionId: 'approve_once' } };
    });

    const created = (await c.send('session/new', { cwd: homeDir, mcpServers: [] })) as {
      sessionId: string;
    };
    await c.waitForSessionUpdate('available_commands_update', 10_000);

    const promptPromise = c.send('session/prompt', {
      sessionId: created.sessionId,
      prompt: [{ type: 'text', text: 'run echo' }],
    });

    await c.waitForSessionUpdate('tool_call', 10_000);
    await c.waitForSessionUpdate('tool_call_update', 10_000);

    const result = (await promptPromise) as { stopReason: string };
    expect(result.stopReason).toBe('end_turn');
    expect(scripted!.callCount()).toBe(2);

    expect(permissionRequests).toHaveLength(1);
    const req = permissionRequests[0] as { toolCall?: { toolCallId?: string } };
    expect(req.toolCall?.toolCallId).toContain('call_1');

    type ToolCallUpdate = {
      sessionUpdate?: string;
      status?: string;
      content?: Array<{ content?: { text?: string } }>;
    };
    const terminal = c
      .sessionUpdates()
      .map((m) => (m.params as { update?: ToolCallUpdate }).update)
      .find((u) => u?.sessionUpdate === 'tool_call_update' && u?.status === 'completed');
    expect(terminal).toBeDefined();
    expect(JSON.stringify(scripted!.callHistory()[1])).toContain('hello_from_bash');
  }, 30_000);

  it.each([
    { supportsPlan: true, permissionMode: 'default', decision: 'plan_approve' },
    { supportsPlan: false, permissionMode: 'default', decision: 'plan_approve' },
    { supportsPlan: true, permissionMode: 'default', decision: 'plan_revise' },
    { supportsPlan: true, permissionMode: 'default', decision: 'plan_reject_and_exit' },
    { supportsPlan: true, permissionMode: 'auto', decision: 'plan_approve' },
  ])(
    'presents plan markdown: $supportsPlan / $permissionMode / $decision',
    async ({ supportsPlan, permissionMode, decision }) => {
      const c = await boot(supportsPlan ? { plan: {} } : {});
      const { sessionId } = (await c.send('session/new', {
        cwd: homeDir,
        mcpServers: [],
      })) as { sessionId: string };
      await c.send('session/set_config_option', {
        sessionId,
        configId: 'permission_mode',
        value: permissionMode,
      });
      await c.send('session/set_config_option', {
        sessionId,
        configId: 'plan_mode',
        type: 'boolean',
        value: true,
      });
      const plan = await c.server.klient.session(sessionId).agent('main').getPlan();
      expect(plan).not.toBeNull();
      if (plan === null || plan.path === null) throw new Error('Plan path is unavailable');
      const markdown = '# Proposed change\n\n- Add a regression test.\n- Fix the adapter.\n';
      await mkdir(dirname(plan!.path), { recursive: true });
      await writeFile(plan!.path, markdown);
      let approval: unknown;
      c.onRequest('session/request_permission', (params) => {
        approval = params;
        return { outcome: { outcome: 'selected', optionId: decision } };
      });
      scripted!.mockNextResponse({
        type: 'function',
        id: 'submit_plan',
        name: 'ExitPlanMode',
        arguments: '{}',
      });
      scripted!.mockNextText('Plan approved.');
      await c.send('session/prompt', {
        sessionId,
        prompt: [{ type: 'text', text: 'Submit the plan.' }],
      });
      if (decision === undefined) expect(approval).toBeUndefined();
      else
        expect(approval).toMatchObject({
          toolCall: {
            content: expect.arrayContaining([
              {
                type: 'content',
                content: { type: 'text', text: expect.stringContaining(markdown) },
              },
            ]),
          },
        });
      const updates = c
        .sessionUpdates()
        .map((m) => (m.params as { update: { sessionUpdate: string } }).update);
      expect(updates).toContainEqual(
        expect.objectContaining({
          toolCallId: expect.stringContaining('submit_plan'),
          kind: 'switch_mode',
        }),
      );
      const plans = updates.filter((update) => update.sessionUpdate === 'plan_update');
      expect(plans).toEqual(
        supportsPlan
          ? [
              expect.objectContaining({
                sessionUpdate: 'plan_update',
                plan: {
                  type: 'markdown',
                  planId: expect.stringContaining('submit_plan'),
                  content: markdown,
                },
                _meta: { lody: { turnId: '0' } },
              }),
            ]
          : [],
      );
      expect(updates.some((update) => update.sessionUpdate === 'plan_removed')).toBe(false);
      const finalPlan = await c.server.klient.session(sessionId).agent('main').getPlan();
      if (decision === 'plan_revise') expect(finalPlan?.content).toBe(markdown);
      else expect(finalPlan).toBeNull();
    },
  );

  it('bridges AskUserQuestion through elicitation/create for form-capable clients', async () => {
    const c = await boot({ elicitation: { form: {} } });
    scripted!.mockNextResponse({
      type: 'function',
      id: 'call_q',
      name: 'AskUserQuestion',
      arguments: JSON.stringify({
        questions: [
          {
            question: 'Pick one',
            header: 'One',
            options: [{ label: 'A' }, { label: 'B' }],
            multi_select: false,
          },
          {
            question: 'Pick many',
            header: 'Many',
            options: [{ label: 'X' }, { label: 'Y' }, { label: 'Z' }],
            multi_select: true,
          },
        ],
      }),
    });
    scripted!.mockNextText('noted');

    const elicitationRequests: unknown[] = [];
    c.onRequest('elicitation/create', (params) => {
      elicitationRequests.push(params);
      return { action: 'accept', content: { q0: 'B', q1: ['Z', 'X'] } };
    });
    const permissionRequests: unknown[] = [];
    c.onRequest('session/request_permission', (params) => {
      permissionRequests.push(params);
      return { outcome: { outcome: 'selected', optionId: 'approve_once' } };
    });

    const created = (await c.send('session/new', { cwd: homeDir, mcpServers: [] })) as {
      sessionId: string;
    };
    await c.waitForSessionUpdate('available_commands_update', 10_000);

    const result = (await c.send('session/prompt', {
      sessionId: created.sessionId,
      prompt: [{ type: 'text', text: 'ask me things' }],
    })) as { stopReason: string };
    expect(result.stopReason).toBe('end_turn');
    expect(scripted!.callCount()).toBe(2);

    expect(elicitationRequests).toHaveLength(1);
    expect(
      permissionRequests.filter((p) => JSON.stringify(p).includes('AskUserQuestion')),
    ).toHaveLength(0);
    const elicitation = elicitationRequests[0] as {
      mode?: string;
      toolCallId?: string;
      requestedSchema?: { required?: string[]; properties?: Record<string, { type?: string }> };
    };
    expect(elicitation.mode).toBe('form');
    expect(elicitation.toolCallId).toContain('call_q');
    expect(elicitation.requestedSchema?.required).toEqual(['q0', 'q1']);
    expect(elicitation.requestedSchema?.properties?.['q0']?.type).toBe('string');
    expect(elicitation.requestedSchema?.properties?.['q1']?.type).toBe('array');

    const history = JSON.stringify(scripted!.callHistory()[1]);
    expect(history).toContain('\\"Pick one\\":\\"B\\"');
    expect(history).toContain('\\"Pick many\\":\\"X, Z\\"');
  }, 30_000);

  it('rejects a second prompt while a turn is in flight', async () => {
    const c = await boot();
    scripted!.mockNextResponse({
      type: 'function',
      id: 'call_busy',
      name: 'Bash',
      arguments: '{"command":"echo busy_probe"}',
    });
    scripted!.mockNextText('done');

    let answerPermission: ((response: unknown) => void) | undefined;
    const permissionSeen = new Promise<void>((seen) => {
      c.onRequest('session/request_permission', () => {
        seen();
        return new Promise((resolve) => {
          answerPermission = resolve;
        });
      });
    });

    const created = (await c.send('session/new', { cwd: homeDir, mcpServers: [] })) as {
      sessionId: string;
    };
    await c.waitForSessionUpdate('available_commands_update', 10_000);

    const firstPrompt = c.send('session/prompt', {
      sessionId: created.sessionId,
      prompt: [{ type: 'text', text: 'run echo' }],
    });
    await permissionSeen;

    await expect(
      c.send('session/prompt', {
        sessionId: created.sessionId,
        prompt: [{ type: 'text', text: 'again' }],
      }),
    ).rejects.toThrow(/another turn is already in progress/);

    answerPermission!({ outcome: { outcome: 'selected', optionId: 'approve_once' } });
    const result = (await firstPrompt) as { stopReason: string };
    expect(result.stopReason).toBe('end_turn');
    expect(scripted!.callCount()).toBe(2);
  }, 30_000);

  it('settles as cancelled when cancel arrives while the launch is in flight', async () => {
    const c = await boot();
    scripted!.mockNextResponse({
      type: 'function',
      id: 'call_cancel',
      name: 'Bash',
      arguments: '{"command":"echo cancel_probe"}',
    });
    c.onRequest('session/request_permission', () => ({
      outcome: { outcome: 'selected', optionId: 'approve_once' },
    }));

    const created = (await c.send('session/new', { cwd: homeDir, mcpServers: [] })) as {
      sessionId: string;
    };
    await c.waitForSessionUpdate('available_commands_update', 10_000);

    const promptPromise = c.send('session/prompt', {
      sessionId: created.sessionId,
      prompt: [{ type: 'text', text: 'run echo' }],
    });
    c.notify('session/cancel', { sessionId: created.sessionId });

    const result = (await promptPromise) as { stopReason: string };
    expect(result.stopReason).toBe('cancelled');
  }, 30_000);

  it('attaches locations to a file tool call and its terminal update', async () => {
    const c = await boot();
    const filePath = join(homeDir!, 'note.txt');
    await writeFile(filePath, 'location probe');
    scripted!.mockNextResponse({
      type: 'function',
      id: 'call_read',
      name: 'Read',
      arguments: JSON.stringify({ path: filePath }),
    });
    scripted!.mockNextText('read it');

    c.onRequest('session/request_permission', () => ({
      outcome: { outcome: 'selected', optionId: 'approve_once' },
    }));

    const created = (await c.send('session/new', { cwd: homeDir, mcpServers: [] })) as {
      sessionId: string;
    };
    await c.waitForSessionUpdate('available_commands_update', 10_000);

    const promptPromise = c.send('session/prompt', {
      sessionId: created.sessionId,
      prompt: [{ type: 'text', text: 'read the note' }],
    });

    type ToolCallWire = {
      sessionUpdate?: string;
      status?: string;
      locations?: Array<{ path: string; line?: number | null }>;
    };
    const updateOf = (m: unknown) => (m as { params?: { update?: ToolCallWire } }).params?.update;

    const createdNotification = await c.waitForSessionUpdate('tool_call', 10_000);
    expect(updateOf(createdNotification)?.status).toBe('pending');
    expect(updateOf(createdNotification)?.locations).toBeUndefined();

    const result = (await promptPromise) as { stopReason: string };
    expect(result.stopReason).toBe('end_turn');

    const updates = c.sessionUpdates().map(updateOf);
    const upgrade = updates.find(
      (u) => u?.sessionUpdate === 'tool_call_update' && u?.locations !== undefined,
    );
    expect(upgrade?.locations?.[0]?.path).toBe(filePath);

    const terminal = updates.find(
      (u) => u?.sessionUpdate === 'tool_call_update' && u?.status === 'completed',
    );
    expect(terminal?.locations?.[0]?.path).toBe(filePath);
  }, 30_000);

  it('settles as cancelled without launching a turn when cancel arrives during image compression', async () => {
    const c = await boot();
    const created = (await c.send('session/new', { cwd: homeDir, mcpServers: [] })) as {
      sessionId: string;
    };
    await c.waitForSessionUpdate('available_commands_update', 10_000);

    const promptPromise = c.send('session/prompt', {
      sessionId: created.sessionId,
      prompt: [{ type: 'image', data: solidPngBase64(3600, 1800), mimeType: 'image/png' }],
    });
    c.notify('session/cancel', { sessionId: created.sessionId });
    const result = (await promptPromise) as { stopReason: string };

    expect(result.stopReason).toBe('cancelled');
    expect(scripted!.callCount()).toBe(0);
  }, 30_000);

  it('streams tool-call args deltas: lazy pending CREATE → cumulative update → started upgrade → completed', async () => {
    const c = await boot({ terminal: true }, true);
    scripted!.mockNextResponse(
      { type: 'function', id: 'call_1', name: 'Bash', arguments: '{"command":"ec' },
      { type: 'tool_call_part', argumentsPart: 'ho delta_stream"}' },
    );
    scripted!.mockNextText('done');
    c.onRequest('session/request_permission', () => ({
      outcome: { outcome: 'selected', optionId: 'approve_once' },
    }));

    const created = (await c.send('session/new', { cwd: homeDir, mcpServers: [] })) as {
      sessionId: string;
    };
    await c.waitForSessionUpdate('available_commands_update', 10_000);

    const bashResult = (await c.send('session/prompt', {
      sessionId: created.sessionId,
      prompt: [{ type: 'text', text: 'run the command' }],
    })) as { stopReason: string };
    expect(bashResult.stopReason).toBe('end_turn');

    type ToolCallWire = {
      sessionUpdate?: string;
      toolCallId?: string;
      status?: string;
      title?: string;
      kind?: string;
      rawInput?: unknown;
      rawOutput?: unknown;
      content?: Array<{ type?: string; content?: { type?: string; text?: string } }>;
    };
    const updates = c
      .sessionUpdates()
      .map((m) => (m.params as { update?: ToolCallWire }).update)
      .filter((u) => u?.toolCallId?.endsWith(':call_1'));
    const textOf = (u: ToolCallWire | undefined) =>
      u?.content?.map((entry) => entry.content?.text ?? '').join('') ?? '';

    expect(updates[0]?.sessionUpdate).toBe('tool_call');
    expect(updates[0]?.status).toBe('pending');
    expect(updates[0]?.title).toBe('Bash');
    expect(updates[0]?.kind).toBe('execute');
    expect(updates[0]?.rawInput).toBeUndefined();
    expect(textOf(updates[0])).toBe('{"command":"ec');

    expect(updates[1]?.sessionUpdate).toBe('tool_call_update');
    expect(updates[1]?.status).toBe('in_progress');
    expect(textOf(updates[1])).toBe('{"command":"echo delta_stream"}');

    expect(updates[2]?.sessionUpdate).toBe('tool_call_update');
    expect(updates[2]?.status).toBe('in_progress');
    expect(updates[2]?.kind).toBe('execute');
    expect(updates[2]?.rawInput).toEqual({ command: 'echo delta_stream' });

    expect(updates.at(-1)?.sessionUpdate).toBe('tool_call_update');
    expect(updates.at(-1)?.status).toBe('completed');
    expect(JSON.stringify(scripted!.callHistory()[1])).toContain('delta_stream');

    const mediaCallOffset = scripted!.callHistory().length;
    const mediaPath = join(homeDir!, 'picture.png');
    await writeFile(mediaPath, Buffer.from(solidPngBase64(1, 1), 'base64'));
    const args = JSON.stringify({ path: mediaPath });
    const splitAt = 12;
    scripted!.mockNextResponse(
      {
        type: 'function',
        id: 'call_media',
        name: 'ReadMediaFile',
        arguments: args.slice(0, splitAt),
      },
      { type: 'tool_call_part', argumentsPart: args.slice(splitAt) },
    );
    scripted!.mockNextText('done');

    const mediaResult = (await c.send('session/prompt', {
      sessionId: created.sessionId,
      prompt: [{ type: 'text', text: 'read the picture' }],
    })) as { stopReason: string };
    expect(mediaResult.stopReason).toBe('end_turn');

    const mediaUpdates = c
      .sessionUpdates()
      .map((m) => (m.params as { update?: ToolCallWire }).update)
      .filter((u) => u?.toolCallId?.endsWith(':call_media'));
    expect(mediaUpdates[0]?.sessionUpdate).toBe('tool_call');
    expect(mediaUpdates[0]?.status).toBe('pending');
    expect(mediaUpdates[0]?.title).toBe('ReadMediaFile');
    expect(mediaUpdates[0]?.kind).toBe('other');
    expect(mediaUpdates[0]?.rawInput).toBeUndefined();
    expect(textOf(mediaUpdates[0])).toBe(args.slice(0, splitAt));
    expect(mediaUpdates[1]?.sessionUpdate).toBe('tool_call_update');
    expect(mediaUpdates[1]?.status).toBe('in_progress');
    expect(textOf(mediaUpdates[1])).toBe(args);
    expect(mediaUpdates[2]?.sessionUpdate).toBe('tool_call_update');
    expect(mediaUpdates[2]?.status).toBe('in_progress');
    expect(mediaUpdates[2]?.kind).toBe('other');
    expect(mediaUpdates[2]?.rawInput).toEqual({ path: mediaPath });

    const terminal = mediaUpdates.at(-1);
    expect(terminal?.sessionUpdate).toBe('tool_call_update');
    expect(terminal?.status).toBe('completed');
    expect(terminal?.rawOutput).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          type: 'image_url',
          imageUrl: expect.objectContaining({ url: expect.any(String) }),
        }),
      ]),
    );
    expect(JSON.stringify(terminal?.rawOutput)).not.toContain('"source"');
    expect(JSON.stringify(scripted!.callHistory()[mediaCallOffset + 1])).toContain('picture.png');

    const beforeLoad = c.sessionUpdates().length;
    await c.send('session/load', { sessionId: created.sessionId, cwd: homeDir, mcpServers: [] });
    const replayedUpdates = c
      .sessionUpdates()
      .slice(beforeLoad)
      .map((m) => (m.params as { update?: ToolCallWire }).update)
      .filter((u) => u?.toolCallId?.endsWith(':call_media') && u.status === 'completed');
    expect(replayedUpdates).toHaveLength(1);
    expect(replayedUpdates[0]?.content).toEqual(
      expect.arrayContaining([{ type: 'content', content: { type: 'text', text: '[image_url]' } }]),
    );
    expect(JSON.stringify(replayedUpdates)).not.toContain('"source"');
  }, 30_000);

  it('refreshes the tool card title on a status progress update and drops other progress kinds', async () => {
    const c = await boot();
    scripted!.mockNextResponse({
      type: 'function',
      id: 'call_1',
      name: 'Bash',
      arguments: JSON.stringify({ command: 'sleep 1 && echo progress_done' }),
    });
    scripted!.mockNextText('done');
    c.onRequest('session/request_permission', () => ({
      outcome: { outcome: 'selected', optionId: 'approve_once' },
    }));

    const created = (await c.send('session/new', { cwd: homeDir, mcpServers: [] })) as {
      sessionId: string;
    };
    await c.waitForSessionUpdate('available_commands_update', 10_000);

    const promptPromise = c.send('session/prompt', {
      sessionId: created.sessionId,
      prompt: [{ type: 'text', text: 'run it' }],
    });

    const create = await c.waitForSessionUpdate('tool_call', 10_000);
    const wireId = (create.params as { update?: { toolCallId?: string } }).update?.toolCallId;
    const turnId = Number(wireId?.split(':')[0]);
    const session = getLiveSessionById(c.server.core.accessor, created.sessionId);
    const agentHandle = session?.accessor.get(IAgentLifecycleService).handleOf('main');
    const bus = agentHandle?.accessor.get(IEventBus);
    expect(bus).toBeDefined();
    bus!.publish(
      new ToolUpdated({
        agentId: 'main',
        origin: 'loop',
        turnId,
        toolCallId: 'call_1',
        taskId: 'task-1',
        status: 'running',
        detached: false,
        fields: {},
        output: { offset: 0, text: 'raw-stdout-bytes' },
      }),
    );
    bus!.publish(
      new ToolUpdated({
        agentId: 'main',
        origin: 'loop',
        turnId,
        toolCallId: 'call_1',
        taskId: 'task-1',
        status: 'running',
        detached: false,
        fields: { status: 'Still working…' },
      }),
    );

    const result = (await promptPromise) as { stopReason: string };
    expect(result.stopReason).toBe('end_turn');

    type ToolCallWire = { sessionUpdate?: string; toolCallId?: string; title?: string };
    const updates = c
      .sessionUpdates()
      .map((m) => (m.params as { update?: ToolCallWire }).update)
      .filter((u) => u?.toolCallId === wireId);
    expect(
      updates.some((u) => u?.sessionUpdate === 'tool_call_update' && u?.title === 'Still working…'),
    ).toBe(true);
    expect(updates.some((u) => u?.title === 'raw-stdout-bytes')).toBe(false);
  }, 30_000);
});

describe('acp-server additional directories with real file tools', () => {
  let homeDir: string;
  let client: TestClient | undefined;
  let scripted: ScriptedProvider;
  let cwd: string;
  let a: string;
  let b: string;

  afterEach(async () => {
    await client?.close();
    client = undefined;
    if (homeDir)
      await rm(homeDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  });

  async function boot(terminal = false): Promise<TestClient> {
    homeDir = await mkdtemp(join(tmpdir(), 'acp-roots-tools-'));
    cwd = join(homeDir, 'primary');
    a = join(homeDir, 'a');
    b = join(homeDir, 'b');
    for (const directory of [cwd, a, b]) {
      await mkdir(directory);
      await writeFile(join(directory, 'fixture.txt'), `fixture:${directory}`);
    }
    await writeFakeModelConfig(homeDir);
    scripted = createScriptedProvider();
    client = await createTestClient({ homeDir, extraSeeds: [scripted.seed] });
    await client.send('initialize', { protocolVersion: 1, clientCapabilities: { terminal } });
    return client;
  }

  async function tool(
    sessionId: string,
    name: string,
    args: Record<string, unknown>,
  ): Promise<string> {
    scripted.mockNextResponse({
      type: 'function',
      id: `file_${scripted.callCount()}`,
      name,
      arguments: JSON.stringify(args),
    });
    scripted.mockNextText('done');
    expect(
      await client!.send('session/prompt', {
        sessionId,
        prompt: [{ type: 'text', text: 'Run the requested file operation.' }],
      }),
    ).toMatchObject({ stopReason: 'end_turn' });
    const result = scripted
      .callHistory()
      .at(-1)
      ?.findLast((message) => message.role === 'tool');
    expect(result).toBeDefined();
    return JSON.stringify(result);
  }

  async function expectRoots(
    sessionId: string,
    roots: readonly string[],
    primary = cwd,
  ): Promise<void> {
    expect(await tool(sessionId, 'Read', { path: 'fixture.txt' })).toContain(`fixture:${primary}`);
    const systemPrompt = scripted.systemPrompts().at(-1)!;
    expect(systemPrompt).toContain(primary);
    for (const directory of [a, b]) {
      if (roots.includes(directory)) expect(systemPrompt).toContain(`### ${directory}\n`);
      else expect(systemPrompt).not.toContain(`### ${directory}\n`);
    }
    for (const [directory, relative] of [
      [a, '../a/fixture.txt'],
      [b, '../b/fixture.txt'],
    ] as const) {
      const result = await tool(sessionId, 'Read', { path: relative });
      if (roots.includes(directory)) expect(result).toContain(`fixture:${directory}`);
      else {
        expect(result).toContain('must provide an absolute path');
        expect(result).not.toContain(`fixture:${directory}`);
      }
    }
  }

  function installExecutingTerminal(c: TestClient): string[] {
    const terminalCwds: string[] = [];
    let output = '';
    c.onRequest('terminal/create', async (params) => {
      const request = params as { command: string; args: string[]; cwd: string };
      terminalCwds.push(request.cwd);
      const result = await promisify(execFile)(request.command, request.args, { cwd: request.cwd });
      output = result.stdout;
      return { terminalId: 'fixture-terminal' };
    });
    c.onRequest('terminal/output', () => ({
      output,
      truncated: false,
      exitStatus: { exitCode: 0 },
    }));
    c.onRequest('terminal/wait_for_exit', () => ({ exitCode: 0 }));
    c.onRequest('terminal/release', () => ({}));
    c.onRequest('terminal/kill', () => ({}));
    c.onRequest('session/request_permission', () => ({
      outcome: { outcome: 'selected', optionId: 'approve_once' },
    }));
    return terminalCwds;
  }

  it.each([
    { method: 'session/load', cold: false },
    { method: 'session/load', cold: true },
    { method: 'session/resume', cold: false },
    { method: 'session/resume', cold: true },
  ])(
    '$method (cold=$cold) replaces and clears actual file access without changing cwd',
    async ({ method, cold }) => {
      const c = await boot();
      const { sessionId } = (await c.send('session/new', {
        cwd,
        mcpServers: [],
        additionalDirectories: [a],
      })) as { sessionId: string };
      await expectRoots(sessionId, [a]);
      for (const roots of [[b], [], [a], undefined]) {
        if (cold) await c.send('session/close', { sessionId });
        await c.send(method, { sessionId, cwd, mcpServers: [], additionalDirectories: roots });
        await expectRoots(sessionId, roots ?? []);
      }
    },
    30_000,
  );

  it.each([
    { method: 'session/load', cold: false },
    { method: 'session/load', cold: true },
    { method: 'session/resume', cold: false },
    { method: 'session/resume', cold: true },
  ])(
    '$method (cold=$cold) rejects a different cwd without changing file roots or execution cwd',
    async ({ method, cold }) => {
      const c = await boot(true);
      const terminalCwds = installExecutingTerminal(c);
      const { sessionId } = (await c.send('session/new', {
        cwd,
        mcpServers: [],
        additionalDirectories: [a],
      })) as { sessionId: string };
      await expectRoots(sessionId, [a]);
      expect(await tool(sessionId, 'Bash', { command: 'cat fixture.txt' })).toContain(
        `fixture:${cwd}`,
      );
      if (cold) await c.send('session/close', { sessionId });
      await expect(
        c.send(method, {
          sessionId,
          cwd: b,
          mcpServers: [],
          additionalDirectories: [b],
        }),
      ).rejects.toThrow('The request cwd must match the session cwd');
      if (cold) {
        await c.send(method, { sessionId, cwd, mcpServers: [], additionalDirectories: [a] });
      }
      await expectRoots(sessionId, [a]);
      expect(await tool(sessionId, 'Bash', { command: 'cat fixture.txt' })).toContain(
        `fixture:${cwd}`,
      );
      expect(terminalCwds).toEqual([cwd, cwd]);
    },
    30_000,
  );

  it('retains native local.toml directories and leaves user configuration untouched when request roots clear', async () => {
    const c = await boot();
    const configPath = join(cwd, '.kimi-code', 'local.toml');
    const config = '[workspace]\nadditional_dir = ["../a"]\n\n[user]\nnote = "keep this setting"\n';
    await mkdir(dirname(configPath));
    await writeFile(configPath, config);
    const { sessionId } = (await c.send('session/new', {
      cwd,
      mcpServers: [],
      additionalDirectories: [b],
    })) as { sessionId: string };
    await expectRoots(sessionId, [a, b]);
    await c.send('session/load', { sessionId, cwd, mcpServers: [], additionalDirectories: [] });
    await expectRoots(sessionId, [a]);
    await c.send('session/resume', { sessionId, cwd, mcpServers: [], additionalDirectories: [b] });
    await expectRoots(sessionId, [a, b]);
    await c.send('session/close', { sessionId });
    await c.send('session/resume', { sessionId, cwd, mcpServers: [] });
    await expectRoots(sessionId, [a]);
    expect(await readFile(configPath, 'utf8')).toBe(config);
  }, 30_000);

  it('executes Bash in the primary cwd after directory replacement and in the independent fork cwd', async () => {
    const c = await boot(true);
    const terminalCwds = installExecutingTerminal(c);
    const parent = (await c.send('session/new', {
      cwd,
      mcpServers: [],
      additionalDirectories: [a],
    })) as { sessionId: string };
    const command = 'cat fixture.txt';
    expect(await tool(parent.sessionId, 'Bash', { command })).toContain(`fixture:${cwd}`);
    await c.send('session/load', {
      sessionId: parent.sessionId,
      cwd,
      mcpServers: [],
      additionalDirectories: [b],
    });
    expect(await tool(parent.sessionId, 'Bash', { command })).toContain(`fixture:${cwd}`);
    await c.send('session/resume', {
      sessionId: parent.sessionId,
      cwd,
      mcpServers: [],
      additionalDirectories: [],
    });
    expect(await tool(parent.sessionId, 'Bash', { command })).toContain(`fixture:${cwd}`);
    const fork = (await c.send('session/fork', {
      sessionId: parent.sessionId,
      cwd: b,
      mcpServers: [],
      additionalDirectories: [a],
    })) as { sessionId: string };
    expect(await tool(fork.sessionId, 'Bash', { command })).toContain(`fixture:${b}`);
    expect(await tool(parent.sessionId, 'Bash', { command })).toContain(`fixture:${cwd}`);
    expect(terminalCwds).toEqual([cwd, cwd, cwd, b, cwd]);
  }, 30_000);

  it('fork and sibling file access remain independent and writes retain native approval', async () => {
    const c = await boot();
    const parent = (await c.send('session/new', {
      cwd,
      mcpServers: [],
      additionalDirectories: [a],
    })) as { sessionId: string };
    const sibling = (await c.send('session/new', {
      cwd,
      mcpServers: [],
      additionalDirectories: [b],
    })) as { sessionId: string };
    await expectRoots(parent.sessionId, [a]);
    const targetCwd = join(homeDir, 'fork-primary');
    await mkdir(targetCwd);
    await writeFile(join(targetCwd, 'fixture.txt'), `fixture:${targetCwd}`);
    const fork = (await c.send('session/fork', {
      sessionId: parent.sessionId,
      cwd: targetCwd,
      mcpServers: [],
      additionalDirectories: [b],
    })) as { sessionId: string };
    expect(fork.sessionId).not.toBe(parent.sessionId);
    await expectRoots(fork.sessionId, [b], targetCwd);
    await c.send('session/resume', { sessionId: fork.sessionId, cwd: targetCwd, mcpServers: [] });
    await expectRoots(fork.sessionId, [], targetCwd);
    await expectRoots(parent.sessionId, [a]);
    await expectRoots(sibling.sessionId, [b]);

    const approvals: unknown[] = [];
    c.onRequest('session/request_permission', (params) => {
      approvals.push(params);
      return { outcome: { outcome: 'selected', optionId: 'approve_once' } };
    });
    expect(
      await tool(parent.sessionId, 'Write', {
        path: '../a/written.txt',
        content: 'approved write',
      }),
    ).toContain('Wrote');
    expect(approvals).toHaveLength(1);
    expect(await readFile(join(a, 'written.txt'), 'utf8')).toBe('approved write');
    expect(
      await tool(sibling.sessionId, 'Write', {
        path: '../a/rejected.txt',
        content: 'must not write',
      }),
    ).toContain('must provide an absolute path');
    await expect(readFile(join(a, 'rejected.txt'), 'utf8')).rejects.toMatchObject({
      code: 'ENOENT',
    });
    expect(approvals).toHaveLength(1);
  }, 30_000);
});

describe('mapPromptLaunchError', () => {
  it('maps an auth-coded rejection to auth_required (-32000)', () => {
    const error = Object.assign(new Error('Provider returned 401'), {
      code: 'provider.auth_error',
    });
    const mapped = mapPromptLaunchError(error, 'sess-x');
    expect(mapped.code).toBe(-32000);
  });

  it('maps turn.agent_busy to invalidRequest (-32600)', () => {
    const error = Object.assign(new Error('Cannot activate skill while another turn is active'), {
      code: 'turn.agent_busy',
    });
    const mapped = mapPromptLaunchError(error, 'sess-x');
    expect(mapped.code).toBe(-32600);
  });

  it('maps a generic rejection to a fixed internalError without leaking the raw message', () => {
    const mapped = mapPromptLaunchError(new Error('boom internal secret'), 'sess-x');
    expect(mapped.code).toBe(-32603);
    expect(mapped.message).toBe('Internal error: session prompt failed');
    expect(JSON.stringify(mapped)).not.toContain('boom internal secret');
  });
});

describe('acp-server prompt error hygiene', () => {
  let homeDir: string | undefined;
  let client: TestClient | undefined;

  afterEach(async () => {
    if (client !== undefined) {
      await client.close();
      client = undefined;
    }
    if (homeDir !== undefined) {
      await rm(homeDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
      homeDir = undefined;
    }
  });

  it('a launch failure settles as a fixed internalError and never leaks the engine message', async () => {
    homeDir = await mkdtemp(join(tmpdir(), 'acp-prompt-error-'));
    client = await createTestClient({ homeDir });
    const c = client;
    await c.send('initialize', { protocolVersion: 1, clientCapabilities: {} });
    const created = (await c.send('session/new', { cwd: homeDir, mcpServers: [] })) as {
      sessionId: string;
    };

    await c.server.klient.session(created.sessionId).delete();

    let captured: unknown;
    try {
      await c.send('session/prompt', {
        sessionId: created.sessionId,
        prompt: [{ type: 'text', text: 'hi' }],
      });
    } catch (error) {
      captured = error;
    }
    const serialized = JSON.stringify((captured as Error)?.message ?? String(captured));
    expect(serialized).toContain('-32603');
    expect(serialized).toContain('session prompt failed');
    expect(serialized).not.toContain('session not found');
    expect(serialized).not.toContain(created.sessionId);
  }, 30_000);
});

describe('acp-server builtin slash commands (local execution, no LLM turn)', () => {
  let homeDir: string | undefined;
  let client: TestClient | undefined;
  let scripted: ScriptedProvider | undefined;

  afterEach(async () => {
    if (client !== undefined) {
      await client.close();
      client = undefined;
    }
    if (homeDir !== undefined) {
      await rm(homeDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
      homeDir = undefined;
    }
  });

  async function boot(): Promise<TestClient> {
    homeDir = await mkdtemp(join(tmpdir(), 'acp-builtin-'));
    await writeFakeModelConfig(homeDir);
    scripted = createScriptedProvider();
    client = await createTestClient({ homeDir, extraSeeds: [scripted.seed] });
    await client.send('initialize', { protocolVersion: 1, clientCapabilities: {} });
    return client;
  }

  async function newSession(c: TestClient): Promise<string> {
    const created = (await c.send('session/new', { cwd: homeDir, mcpServers: [] })) as {
      sessionId: string;
    };
    await c.waitForSessionUpdate('available_commands_update', 10_000);
    return created.sessionId;
  }

  async function runSlash(
    c: TestClient,
    sessionId: string,
    text: string,
  ): Promise<{ chunk: string; stopReason: string }> {
    const before = c.sessionUpdates().length;
    const result = (await c.send('session/prompt', {
      sessionId,
      prompt: [{ type: 'text', text }],
    })) as { stopReason: string };
    type Update = { sessionUpdate?: string; content?: { text?: string } };
    const chunk = c
      .sessionUpdates()
      .slice(before)
      .map((m) => (m.params as { update?: Update }).update)
      .find((u) => u?.sessionUpdate === 'agent_message_chunk');
    expect(chunk).toBeDefined();
    return { chunk: chunk?.content?.text ?? '', stopReason: result.stopReason };
  }

  it('/usage answers with the context token usage and never calls the model', async () => {
    const c = await boot();
    const sessionId = await newSession(c);

    const { chunk, stopReason } = await runSlash(c, sessionId, '/usage');
    expect(stopReason).toBe('end_turn');
    expect(chunk).toContain('Context: 0 / 8192 tokens');
    expect(chunk).toContain('no LLM calls yet');
    expect(scripted!.callCount()).toBe(0);
  }, 30_000);

  it('/status answers with the session summary and never calls the model', async () => {
    const c = await boot();
    const sessionId = await newSession(c);

    const { chunk, stopReason } = await runSlash(c, sessionId, '/status');
    expect(stopReason).toBe('end_turn');
    expect(chunk).toContain(`Session: ${sessionId}`);
    expect(chunk).toContain('Model: fake');
    expect(chunk).toContain('Mode: default');
    expect(chunk).toContain(`Working directory: ${homeDir}`);
    expect(scripted!.callCount()).toBe(0);
  }, 30_000);

  it('/help lists every advertised builtin command and never calls the model', async () => {
    const c = await boot();
    const sessionId = await newSession(c);

    const { chunk, stopReason } = await runSlash(c, sessionId, '/help');
    expect(stopReason).toBe('end_turn');
    for (const name of ['compact', 'status', 'usage', 'mcp', 'tasks', 'help']) {
      expect(chunk).toContain(`/${name}`);
    }
    expect(scripted!.callCount()).toBe(0);
  }, 30_000);

  it('/tasks answers with the empty background-task list and never calls the model', async () => {
    const c = await boot();
    const sessionId = await newSession(c);

    const { chunk, stopReason } = await runSlash(c, sessionId, '/tasks');
    expect(stopReason).toBe('end_turn');
    expect(chunk).toContain('No background tasks.');
    expect(scripted!.callCount()).toBe(0);
  }, 30_000);

  it('/mcp lists the session MCP servers and never calls the model', async () => {
    const c = await boot();
    const created = (await c.send('session/new', {
      cwd: homeDir,
      mcpServers: [
        {
          type: 'http',
          name: 'mock',
          url: 'http://127.0.0.1:1/mcp',
          headers: [{ name: 'X-Test-Fixture', value: STDIO_MCP_FIXTURE }],
        },
      ],
    })) as { sessionId: string };
    await c.waitForSessionUpdate('available_commands_update', 10_000);

    const { chunk, stopReason } = await runSlash(c, created.sessionId, '/mcp');
    expect(stopReason).toBe('end_turn');
    expect(chunk).toContain('MCP servers (1):');
    expect(chunk).toContain('- mock (http):');
    expect(scripted!.callCount()).toBe(0);
  }, 30_000);

  it('/mcp on a session without servers says so and never calls the model', async () => {
    const c = await boot();
    const sessionId = await newSession(c);

    const { chunk, stopReason } = await runSlash(c, sessionId, '/mcp');
    expect(stopReason).toBe('end_turn');
    expect(chunk).toContain('No MCP servers configured for this session.');
    expect(scripted!.callCount()).toBe(0);
  }, 30_000);

  it('/compact triggers engine compaction (fire-and-forget) after a turn', async () => {
    const c = await boot();
    const sessionId = await newSession(c);

    scripted!.mockNextText('turn reply');
    const result = (await c.send('session/prompt', {
      sessionId,
      prompt: [{ type: 'text', text: 'say something' }],
    })) as { stopReason: string };
    expect(result.stopReason).toBe('end_turn');
    scripted!.mockNextText('compaction summary');

    const { chunk, stopReason } = await runSlash(c, sessionId, '/compact');
    expect(stopReason).toBe('end_turn');
    expect(chunk).toContain('Context compaction started');
  }, 30_000);

  it('/compact reports its additional usage without another user turn', async () => {
    const c = await boot();
    const sessionId = await newSession(c);
    scripted!.mockNextText('turn reply');
    await c.send('session/prompt', { sessionId, prompt: [{ type: 'text', text: 'hello' }] });
    scripted!.mockNextText('summary');
    await runSlash(c, sessionId, '/compact');
    await waitForCompletedCompaction(c);
    await vi.waitFor(() => {
      const usage = usageUpdates(c).at(-1);
      expect(usage?.usage.outputTokens).toBe(2);
    });
  });

  it('/compact reports token totals through the standard tool-call lifecycle', async () => {
    const c = await boot();
    const sessionId = await newSession(c);

    scripted!.mockNextText('turn reply');
    const result = (await c.send('session/prompt', {
      sessionId,
      prompt: [{ type: 'text', text: 'say something' }],
    })) as { stopReason: string };
    expect(result.stopReason).toBe('end_turn');
    scripted!.mockNextText('compaction summary');

    const { chunk, stopReason } = await runSlash(c, sessionId, '/compact keep it short');
    expect(stopReason).toBe('end_turn');
    expect(chunk).toContain('Context compaction started');

    const completion = await waitForCompletedCompaction(c);
    expect(completion).toMatchObject({
      sessionUpdate: 'tool_call_update',
      status: 'completed',
      _meta: {
        lody: {
          activity: {
            version: 1,
            kind: 'context_compaction',
            automatic: false,
          },
        },
      },
    });
    expect(completion._meta.lody.activity.usedTokensBefore).toBeTypeOf('number');
    expect(completion._meta.lody.activity.usedTokensAfter).toBeTypeOf('number');
  }, 30_000);

  it('settles one ACP activity when auto compaction blocks a real turn', async () => {
    const c = await boot();
    const sessionId = await newSession(c);
    const session = getLiveSessionById(c.server.core.accessor, sessionId);
    const agent = session?.accessor.get(IAgentLifecycleService).handleOf('main');
    const bus = agent?.accessor.get(IEventBus);
    if (!bus) throw new Error('Missing main agent event bus');
    const blocked: unknown[] = [];
    const subscription = bus.subscribe('compaction.blocked', (event) => {
      blocked.push(event);
    });

    try {
      // Populate the next turn's context with an assistant reply above the fake
      // model's compaction threshold. The compacted reply can then be dropped.
      scripted!.mockNextProviderResponse({
        parts: [{ type: 'text', text: 'long assistant output '.repeat(4_000) }],
        usage: { inputOther: 100, output: 8_000, inputCacheRead: 0, inputCacheCreation: 0 },
      });
      await c.send('session/prompt', { sessionId, prompt: [{ type: 'text', text: 'Start' }] });
      scripted!.mockNextText('compaction summary');
      scripted!.mockNextText('reply after compaction');
      const response = await c.send('session/prompt', {
        sessionId,
        prompt: [{ type: 'text', text: 'Continue' }],
      });
      expect(response).toEqual({ stopReason: 'end_turn' });
      expect(blocked).toHaveLength(1);

      type Update = {
        toolCallId?: string;
        _meta?: { lody?: { activity?: { kind?: string } } };
      };
      const compactions = c
        .sessionUpdates()
        .map((m) => (m.params as { update: Update }).update)
        .filter((u) => u._meta?.lody?.activity?.kind === 'context_compaction');
      expect(compactions).toMatchObject([
        { sessionUpdate: 'tool_call', status: 'in_progress' },
        {
          sessionUpdate: 'tool_call_update',
          toolCallId: compactions[0]?.toolCallId,
          status: 'completed',
          _meta: { lody: { activity: { automatic: true } } },
        },
      ]);
    } finally {
      subscription.dispose();
    }
  }, 30_000);

  async function waitForCompletedCompaction(
    c: TestClient,
    timeoutMs = 10_000,
  ): Promise<{
    sessionUpdate: string;
    status: string;
    _meta: {
      lody: {
        activity: {
          version: number;
          kind: string;
          automatic: boolean;
          usedTokensBefore?: number;
          usedTokensAfter?: number;
        };
      };
    };
  }> {
    type CompactionUpdate = {
      sessionUpdate?: string;
      status?: string;
      _meta?: { lody?: { activity?: { kind?: string } } };
    };
    const deadline = Date.now() + timeoutMs;
    for (;;) {
      const hit = c
        .sessionUpdates()
        .map((m) => (m.params as { update?: CompactionUpdate }).update)
        .find(
          (u) =>
            u?.sessionUpdate === 'tool_call_update' &&
            u.status === 'completed' &&
            u._meta?.lody?.activity?.kind === 'context_compaction',
        );
      if (hit !== undefined) return hit as Awaited<ReturnType<typeof waitForCompletedCompaction>>;
      if (Date.now() > deadline) {
        throw new Error('timed out waiting for a completed context-compaction tool call');
      }
      await new Promise((resolve) => setTimeout(resolve, 25));
    }
  }

  it('/compact on an empty history surfaces the engine refusal and never calls the model', async () => {
    const c = await boot();
    const sessionId = await newSession(c);

    const { chunk, stopReason } = await runSlash(c, sessionId, '/compact');
    expect(stopReason).toBe('end_turn');
    expect(chunk).toContain('/compact failed:');
    expect(chunk).toContain('No messages to compact');
    expect(scripted!.callCount()).toBe(0);
  }, 30_000);
});

describe('acp-server terminal reverse-RPC (clientCapabilities.terminal)', () => {
  let homeDir: string | undefined;
  let client: TestClient | undefined;
  let scripted: ScriptedProvider | undefined;

  afterEach(async () => {
    if (client !== undefined) {
      await client.close();
      client = undefined;
    }
    if (homeDir !== undefined) {
      await rm(homeDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
      homeDir = undefined;
    }
  });

  interface FakeTerminal {
    readonly id: string;
    readonly createParams: {
      sessionId?: string;
      command?: string;
      args?: string[];
      env?: Array<{ name: string; value: string }>;
      cwd?: string;
      outputByteLimit?: number;
    };
    output: string;
    exitCode: number;
    killed: boolean;
    released: boolean;
  }

  function fakeTerminalClient(c: TestClient, output: string, exitCode = 0): FakeTerminal[] {
    const terminals: FakeTerminal[] = [];
    let next = 0;
    c.onRequest('terminal/create', (params) => {
      next += 1;
      const terminal: FakeTerminal = {
        id: `term-${String(next)}`,
        createParams: params as FakeTerminal['createParams'],
        output,
        exitCode,
        killed: false,
        released: false,
      };
      terminals.push(terminal);
      return { terminalId: terminal.id };
    });
    c.onRequest('terminal/output', (params) => {
      const t = terminals.find((x) => x.id === (params as { terminalId?: string }).terminalId);
      return {
        output: t?.output ?? '',
        truncated: false,
        exitStatus: { exitCode: t?.exitCode ?? null, signal: null },
      };
    });
    c.onRequest('terminal/wait_for_exit', (params) => {
      const t = terminals.find((x) => x.id === (params as { terminalId?: string }).terminalId);
      return { exitCode: t?.exitCode ?? null, signal: null };
    });
    c.onRequest('terminal/kill', (params) => {
      const t = terminals.find((x) => x.id === (params as { terminalId?: string }).terminalId);
      if (t !== undefined) t.killed = true;
      return {};
    });
    c.onRequest('terminal/release', (params) => {
      const t = terminals.find((x) => x.id === (params as { terminalId?: string }).terminalId);
      if (t !== undefined) t.released = true;
      return {};
    });
    return terminals;
  }

  async function boot(clientCapabilities: Record<string, unknown>): Promise<TestClient> {
    homeDir = await mkdtemp(join(tmpdir(), 'acp-terminal-'));
    await writeFakeModelConfig(homeDir);
    scripted = createScriptedProvider();
    client = await createTestClient({ homeDir, extraSeeds: [scripted.seed] });
    await client.send('initialize', { protocolVersion: 1, clientCapabilities });
    return client;
  }

  function scriptBashTurn(command: string): void {
    scripted!.mockNextResponse({
      type: 'function',
      id: 'call_1',
      name: 'Bash',
      arguments: JSON.stringify({ command }),
    });
    scripted!.mockNextText('done');
  }

  async function runPrompt(c: TestClient): Promise<{ sessionId: string; stopReason: string }> {
    c.onRequest('session/request_permission', () => ({
      outcome: { outcome: 'selected', optionId: 'approve_once' },
    }));
    const created = (await c.send('session/new', { cwd: homeDir, mcpServers: [] })) as {
      sessionId: string;
    };
    await c.waitForSessionUpdate('available_commands_update', 10_000);
    const result = (await c.send('session/prompt', {
      sessionId: created.sessionId,
      prompt: [{ type: 'text', text: 'run it' }],
    })) as { stopReason: string };
    return { sessionId: created.sessionId, stopReason: result.stopReason };
  }

  type ToolCallUpdate = {
    sessionUpdate?: string;
    status?: string;
    content?: Array<{ type?: string; terminalId?: string; content?: { text?: string } }>;
  };

  const toolCallUpdates = (c: TestClient): ToolCallUpdate[] =>
    c
      .sessionUpdates()
      .map((m) => (m.params as { update?: ToolCallUpdate }).update)
      .filter((u): u is ToolCallUpdate => u?.sessionUpdate === 'tool_call_update');

  it('routes the Bash tool through terminal/* when the client advertises the capability', async () => {
    const c = await boot({ terminal: true });
    const terminals = fakeTerminalClient(c, 'hello_from_terminal\n');
    scriptBashTurn('echo hello_from_terminal');

    const { sessionId, stopReason } = await runPrompt(c);
    expect(stopReason).toBe('end_turn');
    expect(scripted!.callCount()).toBe(2);

    expect(terminals).toHaveLength(1);
    const t = terminals[0]!;
    expect(t.createParams.sessionId).toBe(sessionId);
    expect(t.createParams.args?.[0]).toBe('-c');
    expect(t.createParams.args?.[1]).toContain('echo hello_from_terminal');
    expect(t.createParams.cwd).toBe(homeDir);
    expect(t.createParams.env).toContainEqual({ name: 'TERM', value: 'dumb' });

    expect(t.released).toBe(true);
    expect(t.killed).toBe(false);

    const updates = toolCallUpdates(c);
    const attached = updates.find((u) => u.content?.[0]?.type === 'terminal');
    expect(attached?.content?.[0]?.terminalId).toBe(t.id);
    const completed = updates.find((u) => u.status === 'completed');
    expect(completed?.content).toEqual([{ type: 'terminal', terminalId: t.id }]);

    const secondCall = scripted!.callHistory()[1];
    expect(JSON.stringify(secondCall)).toContain('hello_from_terminal');
  }, 30_000);

  it('reports unavailable execution when the client does not advertise terminal capability', async () => {
    const c = await boot({});
    const terminals = fakeTerminalClient(c, 'should_not_be_used\n');
    scriptBashTurn('echo hello_from_bash');

    const { stopReason } = await runPrompt(c);
    expect(stopReason).toBe('end_turn');

    // Without a remote terminal, no command may run on the server host.
    expect(terminals).toHaveLength(0);
    const terminalRpcs = c.received.filter(
      (m) => typeof m.method === 'string' && m.method.startsWith('terminal/'),
    );
    expect(terminalRpcs).toHaveLength(0);

    const failed = toolCallUpdates(c).find((u) => u.status === 'failed');
    const text = failed?.content?.map((entry) => entry.content?.text ?? '').join('\n') ?? '';
    expect(text).toContain('ACP terminal capability is unavailable');
  }, 30_000);
});
