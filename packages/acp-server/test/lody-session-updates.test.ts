import type { SessionNotification } from '@agentclientprotocol/sdk';
import type { ForkTurnSummary } from '@moonshot-ai/agent-core-v2';
import type { AgentTaskInfo, Klient } from '@moonshot-ai/klient';
import { isLodySubagentEvent, type LodySubagentEvent } from 'acp-extension-core';
import { describe, expect, it, vi } from 'vitest';

import type { AcpClient } from '../src/acp-client';
import type { IAcpConnection } from '../src/acp-fs';
import { AcpSession } from '../src/session';

const SESSION_ID = 'session_background';

type Listener = (event: unknown) => void;

/**
 * Fake the klient surface `AcpSession` drives: the main agent's event stream
 * (the only thing these tests steer) plus the read-only calls `init()` and
 * turn settlement make. Reads answer with empty/neutral data — the session
 * treats every one of them as best-effort.
 */
function makeFakeKlient(
  forkTurns: readonly ForkTurnSummary[] = [],
  usage: () => unknown = () => ({}),
  promptImpl?: (input: { readonly promptId?: string }) => Promise<{ readonly turn_id: number } | undefined>,
): {
  readonly klient: Klient;
  readonly titleState: { title: string; kind: string; fail: boolean };
  emit(event: string, payload: unknown): void;
  emitAgent(agentId: string, event: string, payload: unknown): void;
  readonly prompts: number[];
  readonly promptIds: Array<string | undefined>;
  readonly forks: Array<Record<string, unknown> | undefined>;
  readonly cancels: number;
} {
  const listeners = new Map<string, Listener[]>();
  const childListeners = new Map<string, Map<string, Listener[]>>();
  const on = (event: string, listener: Listener) => {
    const bucket = listeners.get(event) ?? [];
    bucket.push(listener);
    listeners.set(event, bucket);
    return {
      dispose: () => {
        listeners.set(
          event,
          (listeners.get(event) ?? []).filter((entry) => entry !== listener),
        );
      },
    };
  };
  const prompts: number[] = [];
  const promptIds: Array<string | undefined> = [];
  let cancels = 0;
  let nextTurnId = 1;
  const agent = {
    events: { on, onError: () => ({ dispose: () => {} }) },
    prompt: (input: { readonly promptId?: string } = {}) => {
      promptIds.push(input.promptId);
      if (promptImpl !== undefined) {
        return promptImpl(input);
      }
      const turnId = nextTurnId++;
      prompts.push(turnId);
      return Promise.resolve({ turn_id: turnId });
    },
    cancel: () => {
      cancels += 1;
      return Promise.resolve();
    },
    getModel: () => Promise.resolve('kimi-for-coding'),
    getThinking: () => Promise.resolve('off'),
    getPermission: () => Promise.resolve('manual'),
    getPlan: () => Promise.resolve(null),
    getUsage: () => Promise.resolve(usage()),
    getTasks: () => Promise.resolve([]),
  };
  const forks: Array<Record<string, unknown> | undefined> = [];
  const titleState = { title: 'First prompt preview', kind: 'replaceable', fail: false };
  const session = {
    agent: (id = 'main') => {
      if (id === 'main') return agent;
      let children = childListeners.get(id);
      if (!children) {
        children = new Map();
        childListeners.set(id, children);
      }
      const bucket = children;
      return {
        ...agent,
        events: {
          on: (event: string, listener: Listener) => {
            bucket.set(event, [...(bucket.get(event) ?? []), listener]);
            return {
              dispose: () =>
                bucket.set(
                  event,
                  (bucket.get(event) ?? []).filter((item) => item !== listener),
                ),
            };
          },
        },
      };
    },
    get: () => Promise.resolve({ title: titleState.title, titleKind: titleState.kind }),
    generateTitle: async () => {
      if (titleState.fail) throw new Error('title service unavailable');
      if (titleState.kind === 'custom') return undefined;
      titleState.title = 'Generated session title';
      titleState.kind = 'generated';
      for (const listener of listeners.get('metadata.changed') ?? [])
        listener({ changed: ['title', 'titleKind'] });
      return titleState.title;
    },
    agents: () => Promise.resolve({}),
    events: { on, onError: () => ({ dispose: () => {} }) },
    skills: { list: () => Promise.resolve([]) },
    interactions: { list: () => Promise.resolve([]), respond: () => Promise.resolve() },
    forkTurns: () => Promise.resolve(forkTurns),
    fork: (input?: Record<string, unknown>) => {
      forks.push(input);
      return Promise.resolve({ id: 'session_forked' });
    },
  };
  const klient = {
    session: () => session,
    global: {
      auth: { managedUsage: () => Promise.resolve({ kind: 'error' }) },
      kosong: { listModels: () => Promise.resolve([]) },
    },
  };
  return {
    klient: klient as unknown as Klient,
    titleState,
    emit: (event, payload) => {
      for (const listener of listeners.get(event) ?? []) listener(payload);
    },
    emitAgent: (id, event, payload) => {
      for (const listener of childListeners.get(id)?.get(event) ?? []) listener(payload);
    },
    prompts,
    promptIds,
    forks,
    get cancels() {
      return cancels;
    },
  };
}

function makeFakeConn(): { readonly conn: AcpClient; readonly updates: SessionNotification[] } {
  const updates: SessionNotification[] = [];
  const conn = {
    sessionUpdate: (params: SessionNotification) => {
      updates.push(params);
      return Promise.resolve();
    },
    extensionNotification: () => Promise.resolve(),
    requestPermission: () => Promise.resolve({ outcome: { outcome: 'cancelled' } }),
    createElicitation: () => Promise.resolve({}),
  };
  return { conn: conn as unknown as AcpClient, updates };
}

const acpConnection = {
  onTerminalCreated: () => () => {},
} as unknown as IAcpConnection;

function subagentTask(overrides: Partial<AgentTaskInfo> = {}): AgentTaskInfo {
  return {
    kind: 'agent',
    taskId: 'task-1',
    description: 'research the repo',
    status: 'running',
    detached: true,
    startedAt: 0,
    endedAt: null,
    ...overrides,
  } as AgentTaskInfo;
}

function processTask(overrides: Partial<AgentTaskInfo> = {}): AgentTaskInfo {
  return {
    kind: 'process',
    taskId: 'bash-1',
    description: 'run background shell',
    command: 'sleep 10',
    pid: 12345,
    exitCode: null,
    status: 'running',
    detached: true,
    startedAt: 0,
    endedAt: null,
    ...overrides,
  } as AgentTaskInfo;
}

/** Let queued microtasks (and the settlement they carry) run. */
const flush = () => new Promise((resolve) => setImmediate(resolve));

async function startSession(
  forkTurns: readonly ForkTurnSummary[] = [],
  promptImpl?: (input: { readonly promptId?: string }) => Promise<{ readonly turn_id: number } | undefined>,
) {
  const fake = makeFakeKlient(forkTurns, () => ({}), promptImpl);
  const { conn, updates } = makeFakeConn();
  const session = new AcpSession(conn, fake.klient, SESSION_ID, acpConnection, false);
  await session.init();
  return { fake, session, updates };
}

const assistantText = (updates: readonly SessionNotification[]): string[] =>
  updates
    .map((entry) => entry.update)
    .filter((update) => update.sessionUpdate === 'agent_message_chunk')
    .map((update) => {
      const content = (update as { content: { type: string; text?: string } }).content;
      return content.text ?? '';
    });

describe('background subagent work and the client prompt', () => {
  it('keeps negotiated child output in its run, preserving nested ownership and terminal ordering', async () => {
    const fake = makeFakeKlient();
    const { conn, updates } = makeFakeConn();
    const events: LodySubagentEvent[] = [];
    const done = Promise.withResolvers<void>();
    conn.extensionNotification = async (_method, value) => {
      if (!isLodySubagentEvent(value)) return;
      events.push(value);
      if (value.type === 'snapshot' && value.snapshot.state === 'completed') done.resolve();
    };
    const session = new AcpSession(
      conn,
      fake.klient,
      SESSION_ID,
      acpConnection,
      false,
      undefined,
      [],
      false,
      true,
    );
    await session.init();
    const task = subagentTask({ agentId: 'child', model: 'worker', thinkingEffort: 'low' });
    fake.emit('task.started', { info: task });
    fake.emitAgent('child', 'assistant.delta', { turnId: 1, delta: 'Child text' });
    fake.emitAgent('child', 'tool.call.started', {
      turnId: 1,
      toolCallId: 'read',
      name: 'ReadFile',
      args: { path: 'a.ts' },
    });
    fake.emitAgent('child', 'tool.result', {
      turnId: 1,
      toolCallId: 'read',
      output: 'source',
      isError: false,
    });
    fake.emitAgent('child', 'task.started', {
      info: { ...task, taskId: 'nested', agentId: 'nested' },
    });
    fake.emit('task.terminated', { info: { ...task, status: 'completed', endedAt: 1000 } });
    fake.emitAgent('child', 'assistant.delta', { turnId: 1, delta: 'late' });
    await done.promise;
    expect(events.map((event) => event.type)).toEqual([
      'snapshot',
      'output',
      'output',
      'output',
      'snapshot',
      'snapshot',
    ]);
    expect(events[4]).toMatchObject({ snapshot: { parentRunId: events[0]!.runId } });
    expect(events[0]).toMatchObject({
      sessionId: SESSION_ID,
      snapshot: { outputIncomplete: true, modelId: 'worker', reasoningEffort: 'low' },
    });
    expect(events[1]).toMatchObject({
      nativeTurnId: '1',
      update: { content: { text: 'Child text' } },
    });
    expect(assistantText(updates)).toEqual([]);
    expect(
      updates.some(
        (value) => value.update._meta?.['lody'] && 'task' in (value.update._meta['lody'] as object),
      ),
    ).toBe(false);
    session.dispose();
  });
  it('serializes accounting emissions and retries the unreported delta after failure', async () => {
    let inputOther = 0;
    const fake = makeFakeKlient([], () => ({
      byModel: {
        model: {
          inputOther,
          output: 0,
          inputCacheRead: 0,
          inputCacheCreation: 0,
        },
      },
    }));
    const entered = Promise.withResolvers<void>();
    const blocked = Promise.withResolvers<void>();
    const delivered: Record<string, unknown>[] = [];
    let first = true;
    const { conn } = makeFakeConn();
    const connection = {
      ...conn,
      extensionNotification: async (_method: string, params: Record<string, unknown>) => {
        if (!('modelUsage' in params)) return;
        if (first) {
          first = false;
          entered.resolve();
          await blocked.promise;
        }
        delivered.push(params);
      },
    } as AcpClient;
    const session = new AcpSession(connection, fake.klient, SESSION_ID, acpConnection, false);
    await session.init();
    const accounting = session as unknown as { emitDetailedUsageUpdate(): Promise<void> };
    inputOther = 100;
    const firstEmission = accounting.emitDetailedUsageUpdate();
    await entered.promise;
    inputOther = 150;
    const queued = accounting.emitDetailedUsageUpdate();
    blocked.reject(new Error('synthetic delivery failure'));
    await Promise.all([firstEmission, queued]);
    expect(delivered).toHaveLength(1);
    expect(delivered[0]).toMatchObject({
      usage: { inputTokens: 150 },
      delta: { usage: { inputTokens: 150 } },
    });
    await accounting.emitDetailedUsageUpdate();
    expect(delivered[1]).toMatchObject({ delta: { usage: { inputTokens: 0 } } });
  });
  it('keeps the prompt in flight until a detached subagent and its wake turn finish', async () => {
    const { fake, session, updates } = await startSession();

    const pending = session.prompt([{ type: 'text', text: 'spawn a subagent' }]);
    let settled = false;
    void pending.then(() => {
      settled = true;
    });
    await flush();

    fake.emit('turn.started', { turnId: 1 });
    fake.emit('task.started', { info: subagentTask() });
    fake.emit('assistant.delta', { turnId: 1, delta: 'starting a subagent' });
    fake.emit('turn.ended', { turnId: 1, reason: 'completed' });
    await flush();

    // The spawning turn is over but the subagent is not: the conversation is
    // still working, so `session/prompt` must not answer yet.
    expect(settled).toBe(false);

    fake.emit('task.terminated', {
      info: subagentTask({ status: 'completed', endedAt: 1 }),
    });
    await flush();
    // The engine still owes the wake turn that reports the result.
    expect(settled).toBe(false);

    fake.emit('turn.started', { turnId: 2 });
    fake.emit('assistant.delta', { turnId: 2, delta: 'the subagent found it' });
    await flush();
    expect(settled).toBe(false);

    fake.emit('turn.ended', { turnId: 2, reason: 'completed' });
    await expect(pending).resolves.toEqual({ stopReason: 'end_turn' });

    // Both turns reached the client, including the engine-initiated one that
    // no client prompt launched.
    expect(assistantText(updates)).toEqual(['starting a subagent', 'the subagent found it']);
  });

  it('streams an engine-initiated turn that arrives with no prompt in flight', async () => {
    const { fake, session, updates } = await startSession();

    await expect(
      (async () => {
        const pending = session.prompt([{ type: 'text', text: 'hi' }]);
        await flush();
        fake.emit('turn.started', { turnId: 1 });
        fake.emit('turn.ended', { turnId: 1, reason: 'completed' });
        return pending;
      })(),
    ).resolves.toEqual({ stopReason: 'end_turn' });

    // A cron fire (or any other engine-opened turn) once the session is idle.
    fake.emit('turn.started', { turnId: 2 });
    fake.emit('assistant.delta', { turnId: 2, delta: 'cron job ran' });
    fake.emit('turn.ended', { turnId: 2, reason: 'completed' });
    await flush();

    expect(assistantText(updates)).toContain('cron job ran');
  });

  it('settles a held prompt on cancel and cancels the engine turn it was following', async () => {
    const { fake, session } = await startSession();

    const pending = session.prompt([{ type: 'text', text: 'spawn a subagent' }]);
    await flush();
    fake.emit('turn.started', { turnId: 1 });
    fake.emit('task.started', { info: subagentTask() });
    fake.emit('turn.ended', { turnId: 1, reason: 'completed' });
    fake.emit('turn.started', { turnId: 2 });
    await flush();

    session.cancel();

    await expect(pending).resolves.toEqual({ stopReason: 'cancelled' });
    expect(fake.cancels).toBe(1);
  });

  it('cancels an out-of-turn engine turn when no prompt is in flight and stays quiet when idle', async () => {
    const { fake, session } = await startSession();

    const first = session.prompt([{ type: 'text', text: 'first' }]);
    await flush();
    fake.emit('turn.started', { turnId: 1 });
    fake.emit('assistant.delta', { turnId: 1, delta: 'done' });
    fake.emit('turn.ended', { turnId: 1, reason: 'completed' });
    await expect(first).resolves.toEqual({ stopReason: 'end_turn' });

    // Idle with no running turns: cancel is a no-op.
    session.cancel();
    expect(fake.cancels).toBe(0);

    // Engine opens an out-of-turn wake/cron turn after session/prompt already settled.
    fake.emit('turn.started', { turnId: 2 });
    await flush();

    session.cancel();
    expect(fake.cancels).toBe(1);
  });

  it('names the tool on the wire even when the card title is a description', async () => {
    const { fake, session, updates } = await startSession();

    void session.prompt([{ type: 'text', text: 'schedule something' }]);
    await flush();
    fake.emit('turn.started', { turnId: 1 });
    fake.emit('tool.call.started', {
      turnId: 1,
      toolCallId: 'call-1',
      name: 'CronCreate',
      description: 'Scheduling cron */5 * * * *',
      args: { cron: '*/5 * * * *', prompt: 'check CI', recurring: true },
    });
    await flush();

    const toolCall = updates
      .map((entry) => entry.update)
      .find((update) => update.sessionUpdate === 'tool_call');
    expect(toolCall).toMatchObject({
      title: 'Scheduling cron */5 * * * *',
      rawInput: { cron: '*/5 * * * *' },
      _meta: { lody: { toolName: 'CronCreate' } },
    });
  });

  it('does not hold the prompt for an attached subagent awaited inside its tool call', async () => {
    const { fake, session } = await startSession();

    const pending = session.prompt([{ type: 'text', text: 'run a subagent inline' }]);
    await flush();
    fake.emit('turn.started', { turnId: 1 });
    fake.emit('task.started', { info: subagentTask({ detached: false }) });
    fake.emit('task.terminated', {
      info: subagentTask({ detached: false, status: 'completed', endedAt: 1 }),
    });
    fake.emit('turn.ended', { turnId: 1, reason: 'completed' });

    await expect(pending).resolves.toEqual({ stopReason: 'end_turn' });
  });

  it('keeps the prompt in flight until a detached process task terminated during the turn finishes its wake turn', async () => {
    const { fake, session, updates } = await startSession();

    const pending = session.prompt([{ type: 'text', text: 'run long bash' }]);
    let settled = false;
    void pending.then(() => {
      settled = true;
    });
    await flush();

    fake.emit('turn.started', { turnId: 1 });
    fake.emit('task.started', { info: processTask() });
    fake.emit('assistant.delta', { turnId: 1, delta: 'started command' });
    fake.emit('task.terminated', {
      info: processTask({ status: 'killed', endedAt: 1 }),
    });
    fake.emit('turn.ended', { turnId: 1, reason: 'completed' });
    await flush();

    // The detached process already terminated during turn 1, so the engine owes
    // a follow-up wake turn and `session/prompt` must not settle early.
    expect(settled).toBe(false);

    fake.emit('turn.started', { turnId: 2 });
    fake.emit('assistant.delta', { turnId: 2, delta: 'handled process exit' });
    await flush();
    expect(settled).toBe(false);

    fake.emit('turn.ended', { turnId: 2, reason: 'completed' });
    await expect(pending).resolves.toEqual({ stopReason: 'end_turn' });
    expect(assistantText(updates)).toEqual(['started command', 'handled process exit']);
  });

  it('does not hold the prompt for a still-running detached process (e.g. a dev server)', async () => {
    const { fake, session } = await startSession();

    const pending = session.prompt([{ type: 'text', text: 'start dev server' }]);
    await flush();
    fake.emit('turn.started', { turnId: 1 });
    fake.emit('task.started', { info: processTask() });
    fake.emit('turn.ended', { turnId: 1, reason: 'completed' });

    await expect(pending).resolves.toEqual({ stopReason: 'end_turn' });
  });

  it('does not exhaust wake-turn grace while the spawning turn is still running', async () => {
    vi.useFakeTimers();
    try {
      const { fake, session } = await startSession();

      const pending = session.prompt([{ type: 'text', text: 'long turn after task end' }]);
      let settled = false;
      void pending.then(() => {
        settled = true;
      });
      await Promise.resolve();

      fake.emit('turn.started', { turnId: 1 });
      fake.emit('task.started', { info: processTask() });
      fake.emit('task.terminated', {
        info: processTask({ status: 'completed', endedAt: 1 }),
      });

      // Advance past WAKE_TURN_GRACE_MS (10s) while turn 1 is still running.
      await vi.advanceTimersByTimeAsync(15_000);
      expect(settled).toBe(false);

      fake.emit('turn.ended', { turnId: 1, reason: 'completed' });
      await Promise.resolve();
      // Grace starts only once turn 1 drains, so the prompt stays held for turn 2.
      expect(settled).toBe(false);

      fake.emit('turn.started', { turnId: 2 });
      fake.emit('turn.ended', { turnId: 2, reason: 'completed' });
      await expect(pending).resolves.toEqual({ stopReason: 'end_turn' });
    } finally {
      vi.useRealTimers();
    }
  });

  it('waits for a queued prompt submitted while an engine-initiated turn is running instead of resolving empty end_turn', async () => {
    const { fake, session, updates } = await startSession([], () => Promise.resolve(undefined));

    // Engine opened a background turn (e.g. late process wake or cron fire) while idle.
    fake.emit('turn.started', { turnId: 1 });
    fake.emit('assistant.delta', { turnId: 1, delta: 'background work' });
    await flush();

    // User sends a follow-up prompt while turn 1 is still active; the engine queues
    // it and `agent.prompt()` resolves to `undefined`.
    const pending = session.prompt([{ type: 'text', text: 'follow up' }]);
    let settled = false;
    void pending.then(() => {
      settled = true;
    });
    await flush();

    expect(settled).toBe(false);
    const submittedPromptId = fake.promptIds.at(-1);
    expect(submittedPromptId).toBeDefined();

    // Turn 1 finishes without prematurely settling the queued user prompt.
    fake.emit('turn.ended', { turnId: 1, reason: 'completed' });
    await flush();
    expect(settled).toBe(false);

    // Engine dequeues the user prompt as turn 2 with matching promptId.
    fake.emit('turn.started', { turnId: 2, promptId: submittedPromptId, origin: { kind: 'user' } });
    fake.emit('assistant.delta', { turnId: 2, delta: 'answered follow up' });
    await flush();
    expect(settled).toBe(false);

    fake.emit('turn.ended', { turnId: 2, reason: 'completed' });
    await expect(pending).resolves.toEqual({ stopReason: 'end_turn' });
    expect(assistantText(updates)).toEqual(['background work', 'answered follow up']);
  });

  it('settles a queued prompt as cancelled when prompt.aborted fires before launch', async () => {
    const { fake, session } = await startSession([], () => Promise.resolve(undefined));

    fake.emit('turn.started', { turnId: 1 });
    const pending = session.prompt([{ type: 'text', text: 'cancel me while queued' }]);
    await flush();

    const submittedPromptId = fake.promptIds.at(-1);
    expect(submittedPromptId).toBeDefined();

    fake.emit('prompt.aborted', {
      type: 'prompt.aborted',
      promptId: submittedPromptId,
      abortedAt: new Date().toISOString(),
    });
    await expect(pending).resolves.toEqual({ stopReason: 'cancelled' });
  });
});

describe('fork positions on the wire', () => {
  const lodyTurnId = (update: SessionNotification['update']): string | undefined =>
    (update as { _meta?: { lody?: { turnId?: string } } })._meta?.lody?.turnId;

  it('publishes the engine fork position on a user turn and forks back at it', async () => {
    // Persistent engine IDs include internal turns and are not visible ordinals.
    const { fake, session, updates } = await startSession([
      { turnIndex: 0, prompt: 'first' },
      { turnIndex: 1, prompt: 'second' },
    ]);

    void session.prompt([{ type: 'text', text: 'third' }]);
    await flush();
    fake.emit('turn.started', { turnId: 7, origin: { kind: 'user' } });
    fake.emit('assistant.delta', { turnId: 7, delta: 'answering' });
    await flush();

    const stamped = updates
      .map((entry) => entry.update)
      .filter((update) => update.sessionUpdate === 'agent_message_chunk')
      .map(lodyTurnId);
    expect(stamped).toEqual(['7']);
  });

  it('does not spend a fork position on an engine-opened turn', async () => {
    const { fake, session, updates } = await startSession([{ turnIndex: 0, prompt: 'first' }]);

    void session.prompt([{ type: 'text', text: 'second' }]);
    await flush();
    // A cron fire and a subagent wake sit between two user turns; neither is a
    // visible fork boundary, but both retain their native engine IDs.
    fake.emit('turn.started', { turnId: 1, origin: { kind: 'cron_job' } });
    fake.emit('assistant.delta', { turnId: 1, delta: 'cron' });
    fake.emit('turn.ended', { turnId: 1, reason: 'completed' });
    fake.emit('turn.started', { turnId: 2, origin: { kind: 'task' } });
    fake.emit('assistant.delta', { turnId: 2, delta: 'wake' });
    fake.emit('turn.ended', { turnId: 2, reason: 'completed' });
    fake.emit('turn.started', { turnId: 3, origin: { kind: 'user' } });
    fake.emit('assistant.delta', { turnId: 3, delta: 'user turn' });
    await flush();

    const byText = new Map(
      updates
        .map((entry) => entry.update)
        .filter((update) => update.sessionUpdate === 'agent_message_chunk')
        .map((update) => [
          (update as { content: { text?: string } }).content.text,
          lodyTurnId(update),
        ]),
    );
    expect(byText.get('cron')).toBeUndefined();
    expect(byText.get('wake')).toBeUndefined();
    expect(byText.get('user turn')).toBe('3');
  });
});

describe('context compaction tool calls', () => {
  const result = { result: { tokensBefore: 900, tokensAfter: 300 } };
  const compactionUpdates = (updates: readonly SessionNotification[]) =>
    updates
      .map((entry) => entry.update)
      .filter(
        (update) =>
          (update as { _meta?: { lody?: { activity?: { kind?: string } } } })._meta?.lody?.activity
            ?.kind === 'context_compaction',
      ) as Array<{ sessionUpdate: string; toolCallId: string; status: string }>;

  it('keeps one running tool call through blocked and repeated start events', async () => {
    const { fake, updates } = await startSession();

    fake.emit('compaction.started', { trigger: 'auto' });
    fake.emit('compaction.blocked', { turnId: 1 });
    fake.emit('compaction.started', { trigger: 'auto' });
    fake.emit('compaction.blocked', { turnId: 1 });
    await flush();
    expect(compactionUpdates(updates)).toMatchObject([
      { sessionUpdate: 'tool_call', status: 'in_progress' },
    ]);

    fake.emit('compaction.completed', result);
    fake.emit('compaction.completed', result);
    fake.emit('compaction.cancelled', {});
    await flush();

    const compaction = compactionUpdates(updates);
    expect(compaction).toHaveLength(2);
    expect(compaction[0]).toMatchObject({ sessionUpdate: 'tool_call', status: 'in_progress' });
    expect(compaction[1]).toMatchObject({
      sessionUpdate: 'tool_call_update',
      status: 'completed',
      toolCallId: compaction[0]?.toolCallId,
      _meta: { lody: { activity: { automatic: true, usedTokensBefore: 900, usedTokensAfter: 300 } } },
    });
  });

  it('settles cancellation on the original tool call once', async () => {
    const { fake, updates } = await startSession();

    fake.emit('compaction.started', { trigger: 'manual' });
    fake.emit('compaction.cancelled', {});
    fake.emit('compaction.cancelled', {});
    fake.emit('compaction.completed', result);
    await flush();

    const compaction = compactionUpdates(updates);
    expect(compaction).toHaveLength(2);
    expect(compaction[1]).toMatchObject({
      sessionUpdate: 'tool_call_update',
      toolCallId: compaction[0]?.toolCallId,
      title: 'Compaction cancelled',
      status: 'failed',
      _meta: {
        lody: {
          activity: {
            automatic: false,
            failureReason: 'Compaction cancelled',
          },
        },
      },
    });
  });

  it('ignores events without an opening and assigns a fresh ID to a later compaction', async () => {
    const { fake, updates } = await startSession();

    fake.emit('compaction.blocked', {});
    fake.emit('compaction.completed', result);
    fake.emit('compaction.cancelled', {});
    await flush();
    expect(compactionUpdates(updates)).toEqual([]);

    fake.emit('compaction.started', { trigger: 'auto' });
    fake.emit('compaction.cancelled', {});
    fake.emit('compaction.started', { trigger: 'auto' });
    fake.emit('compaction.completed', result);
    await flush();

    const compaction = compactionUpdates(updates);
    expect(compaction.map((update) => update.status)).toEqual([
      'in_progress',
      'failed',
      'in_progress',
      'completed',
    ]);
    expect(compaction[1]?.toolCallId).toBe(compaction[0]?.toolCallId);
    expect(compaction[2]?.toolCallId).not.toBe(compaction[0]?.toolCallId);
    expect(compaction[3]?.toolCallId).toBe(compaction[2]?.toolCallId);
  });
});

describe('native session titles', () => {
  it.each([false, true])('does not block a turn when generation fails: %s', async (fail) => {
    const { fake, session, updates } = await startSession();
    fake.titleState.fail = fail;
    const response = session.prompt([{ type: 'text', text: 'Explain this project' }]);
    await flush();
    fake.emit('turn.ended', { turnId: 1, reason: 'completed' });
    expect(await response).toEqual({ stopReason: 'end_turn' });
    await flush();
    const titles = updates.filter((item) => item.update.sessionUpdate === 'session_info_update');
    if (fail) expect(titles).toEqual([]);
    else
      expect(titles.at(-1)?.update).toMatchObject({
        title: 'Generated session title',
        _meta: { lody: { titleSource: 'generated' } },
      });
    session.dispose();
  });

  it('preserves native user names and tags preview titles as fallback', async () => {
    const { fake, session, updates } = await startSession();
    fake.emit('metadata.changed', { changed: ['title'] });
    await flush();
    expect(updates.at(-1)?.update).toMatchObject({ _meta: { lody: { titleSource: 'fallback' } } });
    fake.titleState.kind = 'custom';
    fake.titleState.title = 'My chosen name';
    const response = session.prompt([{ type: 'text', text: 'Explain this project' }]);
    await flush();
    fake.emit('metadata.changed', { changed: ['titleKind'] });
    fake.emit('turn.ended', { turnId: 1, reason: 'completed' });
    await response;
    await flush();
    expect(
      updates.findLast((item) => item.update.sessionUpdate === 'session_info_update')?.update,
    ).toMatchObject({
      title: 'My chosen name',
      _meta: { lody: { titleSource: 'explicit' } },
    });
    session.dispose();
  });
});
