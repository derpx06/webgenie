/**
 * What must hold when a run does not go smoothly: a stop that lands while a worker is still opening its tab, a worker
 * the user keeps waiting, a killed worker's findings, a store that refuses writes. Real executors on the fakes.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('webextension-polyfill', () => ({}));
vi.mock('@extension/i18n', () => ({ t: (key: string) => key }));

import { FakeBrowserContext, FakeChatModel, MemoryStorage, askHuman, done, plan, planDone, settle, stubChrome, until } from '../../__tests__/fakes';
import type { Script } from '../../__tests__/fakes';
import { RATE_LIMIT_BUDGET_MS } from '../../agents/base';
import { TaskCheckpointStore } from '../../contracts';
import { Executor } from '../../executor';
import { Orchestrator } from '../orchestrator';
import { runSupervised } from '../pool';
import { DEFAULT_SUPERVISOR_LIMITS, Supervisor } from '../supervisor';
import { createWorkerRunner } from '../worker';
import type { NodeResult, OrchestrationEvent, PlanDag, PlanNode, WorkerBrief } from '../types';

beforeEach(() => {
  vi.useFakeTimers();
  stubChrome();
  vi.stubGlobal('navigator', { deviceMemory: 32, hardwareConcurrency: 32 });
});

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

const node = (id: string): PlanNode => ({
  id,
  goal: `read ${id}`,
  mode: 'parallel-safe',
  dependsOn: [],
  successCriteria: `${id} is read`,
  budget: { steps: 10, tokens: 200_000 },
});
const dagOf = (...ids: string[]): PlanDag => ({ runId: 'run', task: 'read them', budgetTokens: 1_000_000, nodes: ids.map(node) });
const brief: WorkerBrief = { runId: 'run', nodeId: 'a', task: 'do a', goal: 'do a', successCriteria: 'done', maxSteps: 10, useVision: false, model: 'default' };

const reads: { planner: Script[]; navigator: Script[] } = {
  planner: [plan({ macro_objective: 'EXTRACT_DATA', next_goal: 'Read it' }), planDone()],
  navigator: [done('the value')],
};

function workers(script: { planner: Script[]; navigator: Script[] }, openMs = 0) {
  const executors: Executor[] = [];
  const models: FakeChatModel[] = [];
  let closed = 0;
  const storage = new MemoryStorage();
  const runner = createWorkerRunner({
    openWorkspace: async () => {
      if (openMs) await new Promise(resolve => setTimeout(resolve, openMs));
      const browser = new FakeBrowserContext([{ url: 'https://a.test/', title: 'a', text: ['the value'] }]);
      return { browserContext: browser.asBrowserContext(), tabId: 1, close: async () => void closed++ };
    },
    createExecutor: async ({ taskId, brief, workspace }) => {
      const llm = new FakeChatModel(script);
      models.push(llm);
      const executor = new Executor(brief.task, taskId, workspace.browserContext, llm.asChatModel(), { agentOptions: { maxSteps: brief.maxSteps } });
      executor.getContext().checkpointStore = new TaskCheckpointStore(storage);
      executors.push(executor);
      return executor;
    },
  });
  return { runner, executors, models, storage, closed: () => closed };
}

describe('stopping a run', () => {
  it('never starts a worker whose tab was still opening when the run was stopped', async () => {
    const h = workers(reads, 3_000);
    const orchestrator = new Orchestrator({ runner: h.runner, storage: new MemoryStorage(), pollMs: 100 });
    const run = orchestrator.run(dagOf('a', 'b'));
    await vi.advanceTimersByTimeAsync(1_000);
    orchestrator.stop();
    expect((await settle(run)).status).toBe('stopped');
    await vi.advanceTimersByTimeAsync(20_000);
    expect(h.models.flatMap(model => model.requests)).toHaveLength(0);
    expect(h.closed()).toBe(2);
  });
});

describe('a worker the user keeps waiting', () => {
  const limits = { stuckMs: 3_000, maxAttempts: 1 };

  it('is not killed as stuck while its question is unanswered', async () => {
    const h = workers({
      planner: [plan({ next_goal: 'Ask' }), plan({ next_goal: 'Read it' }), planDone()],
      navigator: [askHuman('Which one?'), done('the value')],
    });
    const events: OrchestrationEvent[] = [];
    const run = new Orchestrator({ runner: h.runner, storage: new MemoryStorage(), pollMs: 100, limits, onEvent: event => events.push(event) }).run(dagOf('a'));
    await until(() => h.executors[0]?.getContext().waitingForHuman === true);
    await vi.advanceTimersByTimeAsync(30_000);
    expect(events.map(event => event.kind)).not.toContain('node.killed');
    await h.executors[0].submitHumanResponse('the first');
    expect((await settle(run)).status).toBe('completed');
  });

  it('is not killed as stuck while it is paused, although its last step ended after the pause', async () => {
    let release = () => {};
    const h = workers({
      planner: reads.planner,
      navigator: [() => new Promise(resolve => (release = () => resolve(done('the value')))), done('the value')],
    });
    const events: OrchestrationEvent[] = [];
    const run = new Orchestrator({ runner: h.runner, storage: new MemoryStorage(), pollMs: 100, limits, onEvent: event => events.push(event) }).run(dagOf('a'));
    await until(() => (h.models[0]?.requestsFor('navigator').length ?? 0) > 0);
    await h.executors[0].pause();
    release();
    await vi.advanceTimersByTimeAsync(30_000);
    expect(events.map(event => event.kind)).not.toContain('node.killed');
    await h.executors[0].resume();
    expect((await settle(run)).status).toBe('completed');
  });

  it('gets longer than a whole rate-limit wait before it counts as stuck', () => {
    expect(DEFAULT_SUPERVISOR_LIMITS.stuckMs).toBeGreaterThan(RATE_LIMIT_BUDGET_MS);
  });
});

describe('a killed worker', () => {
  it('keeps the facts it saved and is charged for what it spent', async () => {
    const partial: NodeResult = { ok: false, answer: 'half', tokens: 700, facts: ['a fact — "quote" — https://a.test/'] };
    const outcome = await settle(
      runSupervised(
        (_brief, control) => new Promise(resolve => control.signal.addEventListener('abort', () => resolve(partial))),
        brief,
        new Supervisor({ stuckMs: 1_000 }, () => Date.now()),
        10_000,
        { pollMs: 100 },
      ),
    );
    expect(outcome).toEqual({ killed: 'stuck', result: partial });
  });
});

describe('a store that refuses writes', () => {
  it('costs the resume, not the run', async () => {
    const h = workers(reads);
    const storage = new MemoryStorage();
    storage.set = async () => {
      throw new Error('QuotaExceededError');
    };
    const outcome = await settle(new Orchestrator({ runner: h.runner, storage, pollMs: 100 }).run(dagOf('a', 'b')));
    expect(outcome.status).toBe('completed');
    expect(outcome.nodes.b.answer).toBe('the value');
  });
});
