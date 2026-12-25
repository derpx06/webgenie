/**
 * One worker: an ordinary `Executor` running one node's brief, on its own tab, under its own task id.
 *
 * **What isolation means here, honestly.** This is one MV3 service worker. There is no second process, no second
 * browser context and no incognito split, so workers share cookies, storage, the network and the extension's own
 * state. What they do not share is a tab (each gets its own, with its own `BrowserContext` and its own debugger
 * session) and a storage namespace: the task id `<runId>:<nodeId>` keys the transcript in `chrome.storage.session`,
 * the step checkpoint in IndexedDB and the trace records. A worker signed in as another worker's user would see it;
 * that is a real limitation of running inside the extension, not something this layer hides.
 *
 * The runner takes its browser and its executor as dependencies, so a test drives the real thing on the fakes in
 * `agent/__tests__/fakes.ts` and `background/index.ts` supplies the Chrome ones.
 */
import { t } from '@extension/i18n';
import type BrowserContext from '../../browser/context';
import type { Executor } from '../executor';
import { ExecutionState, type AgentEvent } from '../event/types';
import type { AgentContext } from '../types';
import { evidenceOnPage } from '../validation/done-evidence';
import type { NodeResult, NodeRunner, WorkerBrief } from './types';

export interface WorkerWorkspace {
  /** This worker's own tab, in its own BrowserContext: no other worker touches it. */
  browserContext: BrowserContext;
  tabId: number | null;
  /** Closes the worker's tab and detaches its debugger; called whatever the attempt did. */
  close: () => Promise<void>;
}

export interface WorkerDeps {
  /** The executor while it runs, so the panel's answers, pauses and steering reach it (null once it has ended). */
  onExecutor?: (brief: WorkerBrief, executor: Executor | null) => void;
  /** Every event of the worker's executor, for the side panel. */
  onEvent?: (brief: WorkerBrief, event: AgentEvent) => void;
  /** A fresh tab for this worker, already pointed at the brief's start page. */
  openWorkspace: (brief: WorkerBrief) => Promise<WorkerWorkspace>;
  /** An executor for that workspace; `taskId` is the worker's storage namespace. */
  createExecutor: (params: { taskId: string; brief: WorkerBrief; workspace: WorkerWorkspace }) => Promise<Executor>;
}

/**
 * What a part can show for its answer, as evidence the run's check can read: every claim it checked against a page, and
 * the answer itself when the page it ended on shows it. A part that read its answer straight off the page and saved
 * nothing had no evidence at all, and the check refused a correct answer twice (live W2).
 */
export function workerEvidence(context: AgentContext, answer: string): string[] {
  const url = context.promptState?.url ?? '';
  const checked = context.assertions.filter(item => item.passed).map(item => `"${item.evidence}" shown on ${item.url}`);
  const shown = answer.trim() && evidenceOnPage(context, answer.trim()) ? [`"${answer.trim()}" shown on ${url}`] : [];
  return [...new Set([...checked, ...shown])];
}

export function workerTaskId(brief: WorkerBrief): string {
  const base = `${brief.runId}:${brief.nodeId}`;
  return brief.attempt && brief.attempt > 1 ? `${base}:a${brief.attempt}` : base;
}

export function createWorkerRunner(deps: WorkerDeps): NodeRunner {
  return async (brief, control) => {
    const taskId = workerTaskId(brief);
    const workspace = await deps.openWorkspace(brief);
    let executor: Executor | null = null;
    try {
      executor = await deps.createExecutor({ taskId, brief, workspace });
      const agent = executor;
      let ok = false;
      let lastDetail = '';
      deps.onExecutor?.(brief, agent);
      agent.subscribeExecutionEvents(async event => {
        deps.onEvent?.(brief, event);
        const detail = event.data.details ?? '';
        if (detail) lastDetail = detail;
        if (event.state === ExecutionState.TASK_OK) ok = true;
        const state = agent.getContext();
        // The start of a run clears an earlier stop, so an abort that landed just before it is repeated here.
        if (control.signal.aborted && !state.stopped) void agent.cancel();
        // Read from the worker, not from this one event: the step that asked still reports its end after the question,
        // and a paused worker its last action after the pause. Either one restarted the clock of a worker the user holds.
        control.onWaiting?.(event.state === ExecutionState.ACT_ASK_HUMAN || state.paused || state.waitingForHuman || state.pendingQuestion !== null);
        const usage = event.data.usage;
        control.onProgress(
          `${event.state}|${detail.slice(0, 120)}`,
          usage ? Math.max(0, usage.inputTokens - (usage.cachedTokens ?? 0)) : undefined,
        );
      });

      // Stopped while its tab was opening: a listener added now never fires, and the worker would run on unsupervised.
      if (control.signal.aborted) throw new Error('the worker was stopped before it started');
      const stop = () => void agent.cancel();
      control.signal.addEventListener('abort', stop, { once: true });
      try {
        await agent.execute();
      } finally {
        control.signal.removeEventListener('abort', stop);
      }

      const context = agent.getContext();
      const tokens = Math.max(
        0,
        context.messageManager.cumulativeInputTokens - context.messageManager.cumulativeCachedTokens,
      );
      const answer = context.finalAnswer ?? lastDetail;
      const result: NodeResult = {
        ok: ok && !control.signal.aborted,
        answer,
        tokens,
        urls: [...context.visitedUrls],
        facts: [...context.findings, ...workerEvidence(context, answer)],
      };
      // A closed tab begins again in a new one; waiting longer for an answer or for the provider is not helped by that.
      if (!result.ok && context.interruption && context.interruption !== t('bg_interrupt_tabClosed')) result.waiting = context.interruption;
      if (!result.ok) result.error = context.interruption ?? lastDetail ?? 'the worker did not finish its subtask';
      return result;
    } finally {
      deps.onExecutor?.(brief, null);
      await executor?.cleanup().catch(() => {});
      await workspace.close().catch(() => {});
    }
  };
}
