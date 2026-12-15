import 'webextension-polyfill';

if (typeof globalThis.process === 'undefined') {
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  (globalThis as any).process = {
    env: {}
  };
}

// Libraries that store fetch on an object and call it as `client._fetch(...)` (e.g. @langchain/google-common,
// used by the Vertex AI provider) throw "Illegal invocation" here: in a service worker fetch needs `this === self`.
globalThis.fetch = globalThis.fetch.bind(globalThis);
import {
  agentModelStore,
  AgentNameEnum,
  firewallStore,
  generalSettingsStore,
  advancedSettingsStore,
  llmProviderStore,
  analyticsSettingsStore, getLlmCapabilities, chatHistoryStore } from '@extension/storage';
import { t } from '@extension/i18n';
import BrowserContext from './browser/context';
import { ChromeBrowserAdapter } from './adapters/ChromeBrowserAdapter';
import { IndexedDBStorageProvider } from './adapters/IndexedDBStorageProvider';
import { Executor } from './agent/executor';
import { clearAll as clearAllMemory, PersonalMemory } from './agent/memory';
import { TaskCheckpointStore, isCheckpointResumable, type TaskCheckpoint } from './agent/contracts';
import {
  DEFAULT_RUN_BUDGET_TOKENS,
  Orchestrator,
  createWorkerRunner,
  decomposeTask,
  isSingleNode,
  checkCitations,
  parseFact,
  parseResearchPlan,
  reportPrompt,
  researchDag,
  researchPlanPrompt,
  RESEARCH_DEPTHS,
  type ResearchDepth,
  type SourcedFact,
  RESEARCH_PLAN_SHAPE,
  type AnswerShape,
  type AskFn,
  type ModelTier,
  type PlanDag,
  type RunOutcome,
  type WorkerBrief,
} from './agent/orchestration';
import { invokeLLM, invokeTools } from './agent/agents/base';
import { zodToToolParameters } from './utils';
import { HumanMessage } from '@langchain/core/messages';
import { Actors, EventType, ExecutionState, type AgentEvent } from './agent/event/types';
import { keepAliveManager } from './services/keepAliveManager';
import { record, scrubForDisplay } from './trace';
import { createLogger } from './log';
import { createChatModel } from './agent/helper';
import type { BaseChatModel } from '@langchain/core/language_models/chat_models';
import { DEFAULT_AGENT_OPTIONS } from './agent/types';
import { transcribeAudio } from './services/speechToText';
import { analytics } from './services/analytics';
import { TabOrchestrator } from './core/tab-orchestrator/index';
import * as allSchemas from './agent/actions/schemas';
import type { ActionSchema } from './agent/actions/schemas';
import { clearHighlightOverlays } from './browser/dom/service';
import { applyDevSeed } from './dev-seed';

// A local build's preset model (pnpm build:vertex); a release build has none and this does nothing.
void applyDevSeed();

const logger = createLogger('background');

// Enterprise Scaling: IndexedDB Migration
const browserAdapter = new ChromeBrowserAdapter();
const storageProvider = new IndexedDBStorageProvider();
const browserContext = new BrowserContext({}, browserAdapter, storageProvider);
let currentExecutor: Executor | null = null;
/** The orchestrated run in flight, if any; `cancel_task` stops it and its checkpoint keeps what finished. */
let currentOrchestrator: Orchestrator | null = null;
let currentPort: chrome.runtime.Port | null = null;
const SIDE_PANEL_URL = chrome.runtime.getURL('side-panel/index.html');
const PENDING_OMNIBOX_KEY = 'pendingOmniboxPrompt';



// Initialize the Tab Orchestrator (single instance, event-driven, no polling)
const tabOrchestrator = TabOrchestrator.getInstance();
tabOrchestrator.init().catch(err => logger.error('TabOrchestrator init failed:', err));

// Track the last focused window to avoid async queries during user-gesture events.
let lastFocusedWindowId: number | undefined;

chrome.windows.onFocusChanged.addListener(windowId => {
  if (windowId !== chrome.windows.WINDOW_ID_NONE) {
    lastFocusedWindowId = windowId;
  }
});

chrome.windows.getLastFocused({ populate: false }, window => {
  lastFocusedWindowId = window.id;
});

// Setup side panel behavior
chrome.sidePanel.setPanelBehavior({ openPanelOnActionClick: true }).catch(error => console.error(error));

chrome.webNavigation.onHistoryStateUpdated.addListener(details => {
  if (details.frameId === 0) {
    const tabId = details.tabId;
    const url = details.url;
    logger.info(`History state updated for tab ${tabId}: ${url}`);

    // Update URL of the attached page if it exists
    const page = browserContext.getPageForTab(tabId);
    if (page) {
      page.updateUrl(url);
    }
  }
});

// Listen for debugger detached event
// if canceled_by_user, remove the tab from the browser context
chrome.debugger.onDetach.addListener((source, reason) => {
  logger.info(`Debugger detached from tab ${source.tabId}: ${reason}`);
  // A child session (an iframe) detaching leaves the tab's own session intact.
  if (!source.tabId || (source as { sessionId?: string }).sessionId) return;
  browserContext.getPageForTab(source.tabId)?.markDetached();
  if (reason === 'canceled_by_user') {
    void currentExecutor?.interrupt(t('bg_interrupt_debuggerDetached'));
  }
});

// Cleanup when tab is closed
chrome.tabs.onRemoved.addListener(tabId => {
  // The agent clears its current tab before closing one itself, so this is someone closing the tab the agent works in.
  if (currentExecutor && runningTask && browserContext.getCurrentTabId() === tabId) {
    void currentExecutor.interrupt(t('bg_interrupt_tabClosed'));
  }
  browserContext.removeAttachedPage(tabId);
});

// Downloads during a task show in the agents' state (the name and whether Chrome saved or held it).
// ponytail: every download while a task runs counts, including one the user starts in another tab.
chrome.downloads.onCreated.addListener(item => {
  if (currentExecutor && runningTask) currentExecutor.noteDownload(item);
});
chrome.downloads.onChanged.addListener(delta => {
  if (!currentExecutor || !runningTask) return;
  void chrome.downloads.search({ id: delta.id }).then(([item]) => {
    if (item) currentExecutor?.noteDownload(item);
  });
});

/** The last task started in this browser session, so a restarted worker or a late answer can find its checkpoint. */
const ACTIVE_TASK_KEY = 'webgenie_active_task';
const checkpointStore = new TaskCheckpointStore();
/** The run of `currentExecutor`, awaited before another task starts. */
let runningTask: Promise<void> | null = null;

/** The saved task for this id (without one, the last task that ran), or null when it cannot be resumed. */
async function loadSavedTask(taskId?: string): Promise<TaskCheckpoint | null> {
  const id = taskId ?? (await chrome.storage.session.get(ACTIVE_TASK_KEY))[ACTIVE_TASK_KEY]?.taskId;
  if (!id) return null;
  const checkpoint = await checkpointStore.load(id);
  // A store we could not read is not an empty store. Say so, rather than letting the user believe there was
  // nothing to resume.
  if (checkpointStore.loadFailed) logger.error(`Could not read the saved task ${id}; not offering to resume it.`);
  return isCheckpointResumable(checkpoint) ? checkpoint : null;
}

/**
 * Whether the user has read the notice shown before the first task. The panel hides the composer until they have, but
 * the panel is not the boundary: an omnibox prompt and a message sent from anywhere else arrive here too, so the
 * background checks as well.
 */
async function disclosureAccepted(): Promise<boolean> {
  return (await generalSettingsStore.getSettings()).dataDisclosureAcceptedAt !== null;
}

const MAX_UPLOAD_BYTES = 10 * 1024 * 1024;

/** Files attached in the side panel go to the executor's memory for upload_file; nothing else keeps them. */
function attachFiles(executor: Executor, files: unknown): void {
  if (!Array.isArray(files)) return;
  for (const file of files as Array<{ name?: unknown; type?: unknown; data?: unknown } | null>) {
    if (typeof file?.name !== 'string' || typeof file.data !== 'string' || (file.data.length * 3) / 4 > MAX_UPLOAD_BYTES) continue;
    executor.getContext().files.set(file.name, { type: typeof file.type === 'string' ? file.type : '', data: file.data });
  }
}

/** Cancels the running task, if any, and waits until it has ended: one task drives the browser at a time. */
async function stopRunningTask(): Promise<void> {
  await stopSplitRun();
  const running = runningTask;
  if (!running) return;
  await currentExecutor?.cancel();
  await running.catch(() => {});
}

/** Runs an executor to its end with keep-alive on; afterwards only this executor is cleaned up, never a newer one. */
async function runExecutor(executor: Executor, tabId: number | null | undefined, start: () => Promise<void>): Promise<void> {
  await chrome.storage.session.set({ [ACTIVE_TASK_KEY]: { taskId: await executor.getCurrentTaskId(), tabId: tabId ?? null } });
  await keepAliveManager.startKeepAlive();
  const run = start();
  runningTask = run;
  try {
    await run;
  } finally {
    if (runningTask === run) runningTask = null;
    await keepAliveManager.stopKeepAlive().catch(() => {});
    if (currentExecutor === executor) {
      await executor.cleanup();
      currentExecutor = null;
    }
    // An interrupted task keeps the pointer: a reopened panel or a late answer resumes it.
    if (!executor.getContext().interruption) await chrome.storage.session.remove(ACTIVE_TASK_KEY).catch(() => {});
  }
}

/** Rebuilds an executor from a checkpoint (its transcript is in session storage) and continues the task. */
async function resumeSavedTask(
  checkpoint: TaskCheckpoint,
  fallbackTabId?: number,
  answer?: { response: string; secrets: string[]; files?: unknown },
): Promise<void> {
  const savedTab = checkpoint.tabId ? await chrome.tabs.get(checkpoint.tabId).catch(() => null) : null;
  const tabId = savedTab?.id ?? fallbackTabId;
  if (!tabId) throw new Error(t('bg_errors_noTabId'));
  browserContext.updateCurrentTabId(tabId);
  const executor = await setupExecutor(checkpoint.taskId, checkpoint.task, browserContext);
  currentExecutor = executor;
  subscribeToExecutorEvents(executor);
  if (answer) {
    attachFiles(executor, answer.files);
    executor.setPendingAnswer(answer.response, answer.secrets);
  }
  await runExecutor(executor, tabId, () => executor.execute());
}

/**
 * One text answer from the planner's model. It is what splits a task into parts and what re-checks the claims at the
 * end — never a call a worker made, so no answer is ever confirmed by the conversation that produced it.
 */
async function createAsk() {
  const providers = await llmProviderStore.getAllProviders();
  const agentModels = await agentModelStore.getAllAgentModels();
  const generalSettings = await generalSettingsStore.getSettings();
  const model = agentModels[AgentNameEnum.Planner] ?? agentModels[AgentNameEnum.Navigator];
  if (!model || !providers[model.provider]) throw new Error(t('bg_setup_noApiKeys'));
  const llm = createChatModel(providers[model.provider], model, generalSettings);
  const capabilities = getLlmCapabilities(providers[model.provider].type ?? model.provider, model.modelName);
  // The one path every model call takes: time limits, hedging, rate-limit waits, the trace record and token counts. A
  // call that asks for data is one forced tool call validated against its schema and re-asked when it does not fit,
  // exactly like a planner call; the answer is that object as JSON text.
  return async (prompt: string, signal?: AbortSignal, shape?: AnswerShape): Promise<string> => {
    if (shape) {
      const { calls } = await invokeTools({
        chatModel: llm,
        messages: [new HumanMessage(prompt)],
        tools: [{ type: 'function', function: { name: shape.name, description: shape.description, parameters: zodToToolParameters(shape.schema) } }],
        validators: { [shape.name]: shape.schema },
        native: capabilities.nativeTools && typeof llm.bindTools === 'function',
        forceToolChoice: capabilities.forceToolChoice,
        component: 'orchestrator',
        model: model.modelName,
        provider: capabilities.provider,
        timeoutMs: capabilities.callTimeoutMs,
        hedge: capabilities.hedge,
        signal,
      });
      return JSON.stringify(calls[0]?.args ?? {});
    }
    const reply = await invokeLLM(llm, [new HumanMessage(prompt)], {
      component: 'orchestrator',
      model: model.modelName,
      provider: capabilities.provider,
      timeoutMs: capabilities.callTimeoutMs,
      hedge: capabilities.hedge,
      signal,
    });
    return typeof reply.content === 'string' ? reply.content : JSON.stringify(reply.content);
  };
}

/**
 * The split or research run in progress: its cancel signal and the promise of its end. Stopping, cancelling and closing
 * the panel abort it and wait for it, so a new task never starts while the old run's workers are still shutting down.
 */
let splitRun: { controller: AbortController; done: Promise<unknown> } | null = null;

/** Runs `body` as the current split or research run; nothing it posts after a cancel reaches the panel. */
async function asSplitRun<T>(body: (signal: AbortSignal) => Promise<T>): Promise<T> {
  const controller = new AbortController();
  const done = body(controller.signal);
  const run = { controller, done: done.catch(() => {}) };
  splitRun = run;
  try {
    return await done;
  } finally {
    if (splitRun === run) splitRun = null;
  }
}

/** Stops the split or research run in progress, if any, and waits for its workers to end. */
async function stopSplitRun(): Promise<void> {
  const run = splitRun;
  if (!run) return;
  run.controller.abort();
  currentOrchestrator?.stop();
  await run.done;
  askingPart = null;
  askQueue.length = 0;
}

/** The running split task's workers by part, so the panel's answers, pauses and steering reach them. */
const swarmWorkers = new Map<string, { executor: Executor; label: string }>();
/** Worker questions are shown one at a time: the part whose question is on screen, and the ones waiting behind it. */
let askingPart: string | null = null;
const askQueue: { partId: string; event: Record<string, unknown> }[] = [];

/** An agent event as a plain object, safe to post over the port. */
function plainEvent(event: AgentEvent, details?: string) {
  return {
    actor: event.actor,
    state: event.state,
    data: details === undefined ? event.data : { ...event.data, details },
    timestamp: event.timestamp,
    type: event.type,
    screenshot: event.screenshot,
  };
}

/** A run-level event in the shape the panel already shows for a single task (start, answer, failure, cancel). */
function runEvent(taskId: string, state: ExecutionState, details: string) {
  return { actor: Actors.SYSTEM, state, data: { taskId, step: 0, maxSteps: 0, details }, timestamp: Date.now(), type: EventType.EXECUTION };
}

/** A run's last event: to the panel, and to the tab orchestrator, which finishes the run's tabs as Settings say. */
function endRun(runId: string, state: ExecutionState, details: string): void {
  const event = runEvent(runId, state, details);
  currentPort?.postMessage(event);
  void tabOrchestrator.onAgentEvent(event as AgentEvent).catch(() => {});
}

function showNextQuestion(): void {
  if (askingPart) return;
  const next = askQueue.shift();
  if (!next) return;
  askingPart = next.partId;
  currentPort?.postMessage(next.event);
}

/** One worker event: progress becomes a part row in the panel; a question joins the queue, labelled with its part. */
function forwardWorkerEvent(brief: WorkerBrief, label: string, event: AgentEvent): void {
  if (event.state === ExecutionState.ACT_ASK_HUMAN) {
    const shown = plainEvent(event, `${label}: ${event.data.details ?? ''}`);
    if (askingPart === brief.nodeId) currentPort?.postMessage(shown);
    else if (!askQueue.some(item => item.partId === brief.nodeId)) askQueue.push({ partId: brief.nodeId, event: shown });
    showNextQuestion();
    return;
  }
  // A worker that ended takes its unanswered question with it; a paused one keeps it for when it resumes.
  if (event.state === ExecutionState.TASK_OK || event.state === ExecutionState.TASK_FAIL || event.state === ExecutionState.TASK_CANCEL) {
    for (let i = askQueue.length - 1; i >= 0; i--) if (askQueue[i].partId === brief.nodeId) askQueue.splice(i, 1);
    if (askingPart === brief.nodeId) {
      askingPart = null;
      showNextQuestion();
    }
  }
  currentPort?.postMessage({ type: 'swarm_event', runId: brief.runId, partId: brief.nodeId, partLabel: label, event: plainEvent(event) });
}

/**
 * Runs one task as a plan of parts: the planner splits it, each part gets a worker with its own tab, its own
 * `<runId>:<nodeId>` storage namespace and a brief holding only what that part needs, and a separate call checks the
 * claims against the run's blackboard at the end. A task that does not split runs as one worker, exactly as `new_task`
 * runs it. Everything is in this one service worker: the isolation is per tab and per namespace, nothing more.
 */
async function makeOrchestrator(concurrency?: number, labels: Record<string, string> = {}, mode: { research?: boolean; sources?: number } = {}) {
  const ask = await createAsk();
  const labelOf = (brief: WorkerBrief) => labels[brief.nodeId] ?? brief.nodeId;
  const runner = createWorkerRunner({
    openWorkspace: async (brief: WorkerBrief) => {
      // A BrowserContext of its own: one current tab per worker, one debugger session per tab. The firewall applies
      // before the first tab opens, not only once the executor is set up.
      const firewall = await firewallStore.getFirewall();
      const workerBrowser = new BrowserContext(
        firewall.enabled ? { allowedUrls: firewall.allowList, deniedUrls: firewall.denyList } : {},
        browserAdapter,
        storageProvider,
      );
      const page = await workerBrowser.openTab(brief.startUrl ?? 'about:blank');
      // Into the run's tab group, so the user sees every worker's tab together.
      if (page.tabId !== null) await tabOrchestrator.updateActiveTab(page.tabId).catch(() => {});
      return {
        browserContext: workerBrowser,
        tabId: page.tabId,
        close: async () => {
          await workerBrowser.closeTab(page.tabId).catch(() => {});
          await workerBrowser.cleanup().catch(() => {});
        },
      };
    },
    createExecutor: ({ taskId, brief, workspace }) =>
      setupExecutor(taskId, brief.task, workspace.browserContext, {
        maxSteps: brief.maxSteps,
        useVision: brief.useVision,
        tier: brief.model,
        research: mode.research,
        researchSources: mode.sources,
      }),
    onExecutor: (brief, executor) => {
      if (executor) swarmWorkers.set(brief.nodeId, { executor, label: labelOf(brief) });
      else swarmWorkers.delete(brief.nodeId);
    },
    onEvent: (brief, event) => forwardWorkerEvent(brief, labelOf(brief), event),
  });

  const orchestrator = new Orchestrator({
    runner,
    storage: storageProvider,
    ask,
    concurrency: concurrency ?? 3,
    onEvent: event => currentPort?.postMessage({ type: 'orchestration_event', event }),
    // A research run writes its own cited report from the findings; a plain split combines the parts' answers.
    combine: !mode.research,
  });
  return { orchestrator, ask };
}

/** Runs an orchestrated run to its end with keep-alive on, and reports the outcome to the side panel. */
async function driveRun(orchestrator: Orchestrator, start: () => Promise<RunOutcome>): Promise<void> {
  currentOrchestrator = orchestrator;
  await keepAliveManager.startKeepAlive();
  try {
    const outcome = await start();
    currentPort?.postMessage({ type: 'orchestration_done', outcome });
  } finally {
    if (currentOrchestrator === orchestrator) currentOrchestrator = null;
    await keepAliveManager.stopKeepAlive().catch(() => {});
  }
}

/** A part's label as the panel shows it: "Part 2 · booking.com". */
function partLabels(dag: PlanDag): Record<string, string> {
  return Object.fromEntries(
    dag.nodes.map((node, i) => {
      const host = node.startUrl ? (() => { try { return new URL(node.startUrl).hostname.replace(/^www\./, ''); } catch { return ''; } })() : '';
      return [node.id, `Part ${i + 1}${host ? ` · ${host}` : ''}`];
    }),
  );
}

/**
 * A task in Auto or Swarm mode. One call decides whether it splits; anything short of clearly independent parts on
 * different sites runs as the ordinary single agent in the user's tab, and so does a run whose parts did not all finish
 * or could not be confirmed. Returns false when the task should run as a single agent instead.
 */
function runSplitTask(task: string, runId: string, tabId: number, explicit: boolean): Promise<boolean> {
  return asSplitRun(signal => splitTask(task, runId, tabId, explicit, signal));
}

async function splitTask(task: string, runId: string, tabId: number, explicit: boolean, signal: AbortSignal): Promise<boolean> {
  const generalSettings = await generalSettingsStore.getSettings();
  let ask: AskFn;
  try {
    ask = await createAsk();
  } catch {
    return false;
  }
  const startUrl = (await chrome.tabs.get(tabId).catch(() => null))?.url || undefined;
  const dag = await decomposeTask({ runId, task, ask, startUrl, steps: generalSettings.maxSteps, budgetTokens: DEFAULT_RUN_BUDGET_TOKENS, signal });
  // Cancelled while deciding: the task is over, and it does not fall back to the single agent either.
  if (signal.aborted) {
    currentPort?.postMessage(runEvent(runId, ExecutionState.TASK_CANCEL, t('exec_task_cancel')));
    return true;
  }
  if (dag.splitRefused || isSingleNode(dag)) {
    if (explicit) currentPort?.postMessage({ type: 'swarm_note', runId, note: t('swarm_runsAsOne', [dag.splitRefused ?? '']) });
    return false;
  }
  const labels = partLabels(dag);
  const workers = Math.max(1, Math.min(5, generalSettings.maxParallelWorkers ?? 3));
  const { orchestrator } = await makeOrchestrator(workers, labels);
  currentPort?.postMessage({ type: 'swarm_plan', runId, parts: dag.nodes.map(node => ({ id: node.id, label: labels[node.id], goal: node.goal })) });
  await tabOrchestrator.beginTask(runId, task, generalSettings, tabId);
  askingPart = null;
  askQueue.length = 0;
  let outcome: RunOutcome | null = null;
  if (!signal.aborted) await driveRun(orchestrator, async () => (outcome = await orchestrator.run(dag)));
  const result = outcome as RunOutcome | null;
  if (!result || result.status === 'stopped' || signal.aborted) {
    endRun(runId, ExecutionState.TASK_CANCEL, t('exec_task_cancel'));
    return true;
  }
  if (result.needsSingleAgent) {
    currentPort?.postMessage({ type: 'swarm_note', runId, note: t('swarm_checkingWithOne') });
    return false;
  }
  endRun(runId, ExecutionState.TASK_OK, result.answer);
  return true;
}

const DEPTHS = new Set<ResearchDepth>(['quick', 'standard', 'deep']);
const depthOf = (value: unknown): ResearchDepth => (DEPTHS.has(value as ResearchDepth) ? (value as ResearchDepth) : 'standard');

/** Research, first step: the sub-questions, shown to the user to edit before anything is spent on reading. */
/**
 * A follow-up as a request that stands alone: the user's earlier requests in this chat, then the new message. Only the
 * user's own words: an earlier answer may be wrong, and research must not start from it.
 */
async function standaloneRequest(sessionId: string | undefined, message: string): Promise<string> {
  const session = sessionId ? await chatHistoryStore.getSession(sessionId).catch(() => null) : null;
  const earlier = (session?.messages ?? [])
    .filter(entry => String(entry.actor) === Actors.USER && entry.content.trim() && entry.content.trim() !== message.trim())
    .map(entry => entry.content.trim())
    .slice(-4);
  return earlier.length > 0 ? `${earlier.map(text => `Earlier request: ${text}`).join('\n')}\nNow: ${message}` : message;
}

function planResearch(task: string, runId: string, depth: ResearchDepth): Promise<string[] | null> {
  return asSplitRun(async signal => {
    const ask = await createAsk();
    const questions = parseResearchPlan(await ask(researchPlanPrompt(task, depth), signal, RESEARCH_PLAN_SHAPE).catch(() => ''), task, depth);
    if (signal.aborted) return null;
    currentPort?.postMessage({ type: 'research_plan', runId, task, depth, questions, minutes: RESEARCH_DEPTHS[depth].minutes });
    return questions;
  });
}

/**
 * Research, second step: a read-only worker per question, then one writer call over every sourced finding, then each
 * citation checked against the sources the workers read. A report is given only when it rests on sourced findings.
 */
function runResearch(task: string, runId: string, tabId: number, questions: string[], depth: ResearchDepth): Promise<void> {
  return asSplitRun(signal => research(task, runId, tabId, questions, depth, signal));
}

async function research(task: string, runId: string, tabId: number, questions: string[], depth: ResearchDepth, signal: AbortSignal): Promise<void> {
  const generalSettings = await generalSettingsStore.getSettings();
  const dag = researchDag(runId, task, questions.map(q => String(q).trim()).filter(Boolean).slice(0, RESEARCH_DEPTHS[depth].questions), depth);
  const labels = Object.fromEntries(dag.nodes.map((node, i) => [node.id, `Question ${i + 1}`]));
  const workers = Math.max(1, Math.min(5, generalSettings.maxParallelWorkers ?? 3));
  const { orchestrator, ask } = await makeOrchestrator(workers, labels, { research: true, sources: RESEARCH_DEPTHS[depth].sources });
  currentPort?.postMessage(runEvent(runId, ExecutionState.TASK_START, runId));
  currentPort?.postMessage({ type: 'swarm_plan', runId, parts: dag.nodes.map(node => ({ id: node.id, label: labels[node.id], goal: node.goal })) });
  await tabOrchestrator.beginTask(runId, task, generalSettings, tabId);
  askingPart = null;
  askQueue.length = 0;
  let outcome: RunOutcome | null = null;
  if (!signal.aborted) await driveRun(orchestrator, async () => (outcome = await orchestrator.run(dag)));
  const result = outcome as RunOutcome | null;
  if (!result || result.status === 'stopped' || signal.aborted) {
    endRun(runId, ExecutionState.TASK_CANCEL, t('exec_task_cancel'));
    return;
  }
  // A question is unanswered only when its worker found nothing: one that ran out of steps after saving facts was answered.
  const answeredBy = new Set(result.factNodes ?? []);
  const unanswered = dag.nodes.filter(node => result.nodes[node.id]?.status !== 'done' && !answeredBy.has(node.id)).map(node => node.goal);
  const facts = (result.facts ?? []).map(parseFact).filter((fact): fact is SourcedFact => fact !== null);
  const answers = dag.nodes.filter(node => result.nodes[node.id]?.answer).map(node => ({ question: node.goal, answer: result.nodes[node.id].answer ?? '' }));
  if (facts.length === 0) {
    endRun(runId, ExecutionState.TASK_FAIL, t('research_noSources'));
    return;
  }
  const sources = [...new Set(facts.map(fact => fact.url))];
  let report: string;
  try {
    report = await ask(reportPrompt(task, answers, facts, depth), signal);
  } catch {
    // The writer call failed: the findings themselves, with their sources, are still the answer.
    report = facts.map(fact => `- ${fact.text} [${sources.indexOf(fact.url) + 1}]`).join('\n');
  }
  if (signal.aborted) {
    endRun(runId, ExecutionState.TASK_CANCEL, t('exec_task_cancel'));
    return;
  }
  // A report built from some of the questions says which ones it could not answer.
  if (unanswered.length > 0) report = `${report.trim()}\n\n${t('research_unanswered')}\n${unanswered.map(q => `- ${q}`).join('\n')}`;
  const checked = checkCitations(report, sources);
  record({ level: 'info', kind: 'span', component: 'Research', msg: 'report', data: { runId, questions: dag.nodes.length, facts: facts.length, sources: sources.length, cited: checked.cited.length, removedCitations: checked.removed } });
  endRun(runId, ExecutionState.TASK_OK, checked.report);
}

/** A new task as one agent in the user's tab: the ordinary path, and the fallback whenever a split does not happen. */
async function runSingleTask(message: { task: string; taskId: string; tabId: number; files?: unknown }): Promise<void> {
  browserContext.updateCurrentTabId(message.tabId);
  const executor = await setupExecutor(message.taskId, message.task, browserContext);
  attachFiles(executor, message.files);
  currentExecutor = executor;
  subscribeToExecutorEvents(executor);
  // Begin task in orchestrator (creates tab group, registers tab)
  const taskSettings = await generalSettingsStore.getSettings();
  await tabOrchestrator.beginTask(message.taskId, message.task, taskSettings, message.tabId);
  await runExecutor(executor, message.tabId, () => executor.execute());
}

/** Picks a checkpointed run back up: the plan, the blackboard and every finished part come back, the rest runs again. */
async function resumeOrchestratedRun(runId: string, concurrency?: number): Promise<void> {
  const { orchestrator } = await makeOrchestrator(concurrency);
  await driveRun(orchestrator, () => orchestrator.resume(runId));
}

logger.info('background loaded');

// Initialize analytics
analytics.init().catch(error => {
  logger.error('Failed to initialize analytics:', error);
});

// Listen for analytics settings changes
analyticsSettingsStore.subscribe(() => {
  analytics.updateSettings().catch(error => {
    logger.error('Failed to update analytics settings:', error);
  });
});

// Listen for simple messages (e.g., from options page)
chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
  // Only this extension's own contexts. Two of 2026's three biggest browser-agent incidents were another extension
  // reaching the agent through a message path that checked nothing about who was talking. Messages from other
  // extensions arrive on onMessageExternal, which this extension does not listen to and does not declare, so this is
  // belt and braces — but each of the handlers below is stronger than it looks only while this holds.
  if (sender.id !== chrome.runtime.id) return false;

  // The diagnostic handlers at the end of this listener return page state and the agent's working memory. They are
  // development tools and have no business answering in a published build.
  if (!import.meta.env.DEV && typeof message?.type === 'string' && message.type.startsWith('TEST_')) return false;

  // Text of a tab the user @-mentioned in the side panel. A script injection is enough; no debugger attach.
  if (message?.type === 'get_tab_content' && typeof message.tabId === 'number') {
    if (!sender.url?.startsWith(chrome.runtime.getURL(''))) return false;
    chrome.scripting
      .executeScript({
        target: { tabId: message.tabId },
        func: () => (document.querySelector('main') ?? document.body)?.innerText ?? '',
      })
      .then(([injection]) => sendResponse({ content: String(injection?.result ?? '').slice(0, 12_000) }))
      .catch(error => sendResponse({ content: '', error: error instanceof Error ? error.message : String(error) }));
    return true;
  }

  // "Forget site memory" in the options page: everything the agent remembers across tasks, from every global store.
  if (message?.type === 'forget_site_memory') {
    if (!sender.url?.startsWith(chrome.runtime.getURL(''))) return false;
    clearAllMemory()
      .then(removed => sendResponse({ ok: true, removed }))
      .catch(error => sendResponse({ ok: false, error: error instanceof Error ? error.message : String(error) }));
    return true;
  }

  // Personal memory in the options page: add a fact the user typed (secrets still refused), delete one, or all.
  if (message?.type === 'personal_memory') {
    if (!sender.url?.startsWith(chrome.runtime.getURL(''))) return false;
    (async () => {
      if (message.action === 'add') return { ok: true, refused: await PersonalMemory.addFromSettings(String(message.text ?? '')) };
      if (message.action === 'remove') await PersonalMemory.remove(String(message.id));
      if (message.action === 'clear') await PersonalMemory.clear();
      return { ok: true };
    })()
      .then(sendResponse)
      .catch(error => sendResponse({ ok: false, error: error instanceof Error ? error.message : String(error) }));
    return true;
  }

  // TEST LOGGING HANDLERS - START
  if (message.type === 'TEST_GET_LLM_PAGE_STATE') {
    (async () => {
      try {
        let state = await browserContext.getState(false);

        // If the current tab has a blank or system URL (non-http), try to fall back
        // to the first valid http/https tab in the active window
        if (!state.url || (!state.url.startsWith('http') && !state.url.startsWith('https'))) {
          const tabs = await chrome.tabs.query({ currentWindow: true });
          const firstValidTab = tabs.find(t => t.id && t.url && (t.url.startsWith('http') || t.url.startsWith('https')));
          if (firstValidTab && firstValidTab.id) {
            logger.info(`TEST_GET_LLM_PAGE_STATE: Fallback from invalid/empty tab to valid tabId=${firstValidTab.id} (${firstValidTab.url})`);
            browserContext.updateCurrentTabId(firstValidTab.id);
            state = await browserContext.getState(false);
          } else {
            // No valid tab found in the current window
            const currentTab = `{id: ${state.tabId}, url: "${state.url || ''}", title: "${state.title || ''}"}`;
            const otherTabs = state.tabs
              .filter(tab => tab.id !== state.tabId)
              .map(tab => `- {id: ${tab.id}, url: "${tab.url || ''}", title: "${tab.title || ''}"}`);
            const stateDescription = `
[Current state starts here]
Current tab: ${currentTab}
Other available tabs:
  ${otherTabs.join('\n')}

[Notice: The active tab and all other open tabs are internal or blank. Playwright cannot inspect DOM elements of non-HTTP pages.]
            `.trim();
            const rawStateSummary = {
              tabId: state.tabId,
              url: state.url,
              title: state.title,
              scrollY: state.scrollY,
              scrollHeight: state.scrollHeight,
              visualViewportHeight: state.visualViewportHeight,
              clickableElementsCount: 0
            };
            sendResponse({ success: true, stateDescription, rawState: rawStateSummary });
            return;
          }
        }

        const rawElementsText = state.elementTree
          ? state.elementTree.clickableElementsToString(DEFAULT_AGENT_OPTIONS.includeAttributes)
          : '(No interactive elements found / page error)';
        const scrollInfo = `[Scroll info of current page] window.scrollY: ${state.scrollY}, document.body.scrollHeight: ${state.scrollHeight}, window.visualViewport.height: ${state.visualViewportHeight}, visual viewport height as percentage of scrollable distance: ${Math.round((state.visualViewportHeight / (state.scrollHeight - state.visualViewportHeight)) * 100)}%\n`;
        const currentTab = `{id: ${state.tabId}, url: ${state.url}, title: ${state.title}}`;
        const otherTabs = state.tabs
          .filter(tab => tab.id !== state.tabId)
          .map(tab => `- {id: ${tab.id}, url: ${tab.url}, title: ${tab.title}}`);
        const stateDescription = `
[Current state starts here]
The following is one-time information - if you need to remember it write it to memory:
Current tab: ${currentTab}
Other available tabs:
  ${otherTabs.join('\n')}
Interactive elements from top layer of the current page inside the viewport:
${scrollInfo}[Start of page]
${rawElementsText}
[End of page]
        `.trim();
        const rawStateSummary = {
          tabId: state.tabId,
          url: state.url,
          title: state.title,
          scrollY: state.scrollY,
          scrollHeight: state.scrollHeight,
          visualViewportHeight: state.visualViewportHeight,
          clickableElementsCount: state.selectorMap ? state.selectorMap.size : 0
        };
        sendResponse({ success: true, stateDescription, rawState: rawStateSummary });
      } catch (err) {
        sendResponse({ success: false, error: String(err) });
      }
    })();
    return true; // asynchronous response
  }

  if (message.type === 'TEST_GET_ALL_TOOLS') {
    try {
      const tools = Object.values(allSchemas)
        .filter((val): val is ActionSchema =>
          Boolean(val && typeof val === 'object' && 'name' in val && 'description' in val)
        )
        .map((val) => ({
          name: val.name,
          description: val.description,
          schema: val.schema
        }));
      sendResponse({ success: true, tools });
    } catch (err) {
      sendResponse({ success: false, error: String(err) });
    }
    return true;
  }

  if (message.type === 'TEST_GET_SESSION_STATS') {
    try {
      if (currentExecutor) {
        const ctx = currentExecutor.getContext();
        const stats = {
          taskId: ctx.taskId,
          nSteps: ctx.nSteps,
          consecutiveFailures: ctx.consecutiveFailures,
          workingMemory: ctx.messageManager.getWorkingMemory() || '(none)',
          messageCount: ctx.messageManager.length(),
          paused: ctx.paused,
          stopped: ctx.stopped
        };
        sendResponse({ success: true, stats });
      } else {
        sendResponse({ success: true, stats: null, message: "No active executor task running." });
      }
    } catch (err) {
      sendResponse({ success: false, error: String(err) });
    }
    return true;
  }

  // TEST LOGGING HANDLERS - END

  return false;
});

// Setup connection listener for long-lived connections (e.g., side panel)
chrome.runtime.onConnect.addListener(port => {
  if (port.name === 'side-panel-connection') {
    const senderUrl = port.sender?.url;
    const senderId = port.sender?.id;

    if (!senderUrl || senderId !== chrome.runtime.id || senderUrl !== SIDE_PANEL_URL) {
      logger.warning('Blocked unauthorized side-panel-connection', senderId, senderUrl);
      port.disconnect();
      return;
    }

    currentPort = port;

    port.onMessage.addListener(async message => {
      try {
        switch (message.type) {
          case 'heartbeat':
            // Acknowledge heartbeat
            port.postMessage({ type: 'heartbeat_ack' });
            break;

          case 'new_task': {
            if (!message.task) return port.postMessage({ type: 'error', error: t('bg_cmd_newTask_noTask') });
            if (!message.tabId) return port.postMessage({ type: 'error', error: t('bg_errors_noTabId') });

            if (!(await disclosureAccepted())) return port.postMessage({ type: 'error', error: t('bg_errors_disclosureRequired') });
            logger.info('new_task', message.tabId, message.task, message.mode ?? 'normal');
            await stopRunningTask();
            if (message.mode === 'research') {
              const depth = depthOf(message.depth);
              const questions = await planResearch(message.task, message.taskId, depth);
              // The panel shows the plan and starts it with research_start; a caller without a panel can start at once.
              if (questions && message.autoStart) await runResearch(message.task, message.taskId, message.tabId, questions, depth);
              break;
            }
            if (message.mode === 'swarm' || message.mode === 'auto') {
              if (await runSplitTask(message.task, message.taskId, message.tabId, message.mode === 'swarm')) break;
            }
            await runSingleTask(message);
            break;
          }

          case 'follow_up_task': {
            if (!message.task) return port.postMessage({ type: 'error', error: t('bg_cmd_followUpTask_noTask') });
            if (!message.tabId) return port.postMessage({ type: 'error', error: t('bg_errors_noTabId') });

            if (!(await disclosureAccepted())) return port.postMessage({ type: 'error', error: t('bg_errors_disclosureRequired') });
            logger.info('follow_up_task', message.tabId, message.task, message.mode ?? 'normal');
            await stopRunningTask();
            // Research, Auto and Parallel run on a request that stands alone: the conversation's earlier requests and
            // this message, so "do it as research" researches the earlier subject. A live follow-up in Research mode
            // went to the single agent, which rewrote its last answer as a "report" in one step with no sources.
            if (message.mode === 'research' || message.mode === 'swarm' || message.mode === 'auto') {
              const request = await standaloneRequest(message.taskId, message.task);
              if (message.mode === 'research') {
                const depth = depthOf(message.depth);
                const questions = await planResearch(request, message.taskId, depth);
                if (questions && message.autoStart) await runResearch(request, message.taskId, message.tabId, questions, depth);
                break;
              }
              if (await runSplitTask(request, message.taskId, message.tabId, message.mode === 'swarm')) break;
            }
            browserContext.updateCurrentTabId(message.tabId);
            // A finished task's executor is gone; the new one reads the conversation from session storage.
            const executor = currentExecutor ?? (await setupExecutor(message.taskId, message.task, browserContext));
            if (executor === currentExecutor) executor.addFollowUpTask(message.task);
            attachFiles(executor, message.files);
            currentExecutor = executor;
            subscribeToExecutorEvents(executor);

            const followUpSettings = await generalSettingsStore.getSettings();
            await tabOrchestrator.beginTask(message.taskId ?? (await executor.getCurrentTaskId()), message.task, followUpSettings, message.tabId);

            await runExecutor(executor, message.tabId, () => executor.execute());
            break;
          }

          case 'steer_task': {
            if (!message.task) return port.postMessage({ type: 'error', error: t('bg_cmd_followUpTask_noTask') });
            if (swarmWorkers.size > 0) {
              for (const { executor } of swarmWorkers.values()) executor.steer(message.task);
              break;
            }
            // Only a task that is running can be steered; otherwise the panel treats the message as a follow-up.
            if (!currentExecutor || !runningTask) return port.postMessage({ type: 'error', error: 'No task is running to steer.' });
            logger.info('steer_task', message.task);
            currentExecutor.steer(message.task);
            break;
          }

          case 'parallel_task': {
            if (!message.task) return port.postMessage({ type: 'error', error: t('bg_cmd_newTask_noTask') });
            if (!message.tabId) return port.postMessage({ type: 'error', error: t('bg_errors_noTabId') });

            if (!(await disclosureAccepted())) return port.postMessage({ type: 'error', error: t('bg_errors_disclosureRequired') });
            logger.info('parallel_task', message.tabId, message.task);
            await stopRunningTask();
            const runId = message.taskId ?? `run_${Date.now()}`;
            if (!(await runSplitTask(message.task, runId, message.tabId, true))) await runSingleTask({ ...message, taskId: runId });
            break;
          }

          case 'research_start': {
            if (!message.task || !message.tabId || !Array.isArray(message.questions)) return port.postMessage({ type: 'error', error: t('bg_cmd_newTask_noTask') });
            if (!(await disclosureAccepted())) return port.postMessage({ type: 'error', error: t('bg_errors_disclosureRequired') });
            await stopRunningTask();
            await runResearch(message.task, message.taskId ?? `run_${Date.now()}`, message.tabId, message.questions, depthOf(message.depth));
            break;
          }

          case 'resume_parallel_task': {
            if (!(await disclosureAccepted())) return port.postMessage({ type: 'error', error: t('bg_errors_disclosureRequired') });
            if (!message.runId || currentOrchestrator) {
              return port.postMessage({ type: 'error', error: t('bg_errors_noRunningTask') });
            }
            await stopRunningTask();
            await resumeOrchestratedRun(message.runId, message.concurrency);
            break;
          }

          case 'cancel_task': {
            if (splitRun) {
              splitRun.controller.abort();
              currentOrchestrator?.stop();
              return port.postMessage({ type: 'success' });
            }
            if (!currentExecutor) return port.postMessage({ type: 'error', error: t('bg_errors_noRunningTask') });
            await currentExecutor.cancel();
            break;
          }

          case 'resume_task': {
            if (swarmWorkers.size > 0) {
              for (const { executor } of swarmWorkers.values()) await executor.resume();
              if (askingPart) swarmWorkers.get(askingPart)?.executor.reemitQuestion();
              return port.postMessage({ type: 'success' });
            }
            if (!currentExecutor) return port.postMessage({ type: 'error', error: t('bg_cmd_resumeTask_noTask') });
            await currentExecutor.resume();
            return port.postMessage({ type: 'success' });
          }

          case 'pause_task': {
            if (swarmWorkers.size > 0) {
              for (const { executor } of swarmWorkers.values()) await executor.pause();
              return port.postMessage({ type: 'success' });
            }
            if (!currentExecutor) return port.postMessage({ type: 'error', error: t('bg_errors_noRunningTask') });
            await currentExecutor.pause();
            return port.postMessage({ type: 'success' });
          }

          case 'human_response': {
            const secrets = Array.isArray(message.secrets) ? message.secrets : [];
            // A split task's question goes back to the part that asked it; the next part's question is shown after.
            if (askingPart && swarmWorkers.has(askingPart)) {
              const worker = swarmWorkers.get(askingPart)!;
              askingPart = null;
              attachFiles(worker.executor, message.files);
              await worker.executor.submitHumanResponse(message.response, secrets);
              showNextQuestion();
              return port.postMessage({ type: 'success' });
            }
            if (currentExecutor && runningTask && !currentExecutor.getContext().stopped) {
              attachFiles(currentExecutor, message.files);
              await currentExecutor.submitHumanResponse(message.response, secrets);
              return port.postMessage({ type: 'success' });
            }
            // The task stopped waiting (the deadline passed, it was interrupted, the worker restarted). A run that is
            // still ending would swallow the answer: let it end, then resume the saved task with it.
            await runningTask?.catch(() => {});
            const saved = await loadSavedTask(message.taskId);
            if (!saved) return port.postMessage({ type: 'error', error: t('bg_errors_noRunningTask') });
            await resumeSavedTask(saved, message.tabId, { response: message.response, secrets, files: message.files });
            break;
          }

          case 'reattach': {
            if (currentExecutor && runningTask && (await currentExecutor.getCurrentTaskId()) === message.taskId) {
              currentExecutor.reemitQuestion();
              break;
            }
            const saved = await loadSavedTask(message.taskId);
            if (saved?.status === 'running') {
              // Still marked running: the worker stopped mid-task. Carry on from the checkpoint.
              await resumeSavedTask(saved, message.tabId);
            } else if (saved) {
              port.postMessage({ type: 'task_resumable', taskId: saved.taskId, task: saved.task, status: saved.status, question: saved.pendingQuestion?.question });
            } else {
              port.postMessage({ type: 'reattach_none', taskId: message.taskId });
            }
            break;
          }

          case 'resume_saved_task': {
            const saved = await loadSavedTask(message.taskId);
            if (!saved) return port.postMessage({ type: 'reattach_none', taskId: message.taskId });
            await stopRunningTask();
            await resumeSavedTask(saved, message.tabId);
            break;
          }

          case 'discard_saved_task': {
            if (message.taskId) await checkpointStore.clear(message.taskId);
            await chrome.storage.session.remove(ACTIVE_TASK_KEY);
            return port.postMessage({ type: 'success' });
          }

          case 'screenshot': {
            if (!message.tabId) return port.postMessage({ type: 'error', error: t('bg_errors_noTabId') });
            const page = await browserContext.switchTab(message.tabId);
            const screenshot = await page.takeScreenshot();
            logger.info('screenshot', message.tabId, screenshot);
            return port.postMessage({ type: 'success', screenshot });
          }

          case 'state': {
            try {
              const browserState = await browserContext.getState(true);
              const elementsText = browserState.elementTree.clickableElementsToString(
                DEFAULT_AGENT_OPTIONS.includeAttributes,
              );

              logger.info('state', browserState);
              logger.info('interactive elements', elementsText);
              return port.postMessage({ type: 'success', msg: t('bg_cmd_state_printed') });
            } catch (error) {
              logger.error('Failed to get state:', error);
              return port.postMessage({ type: 'error', error: t('bg_cmd_state_failed') });
            }
          }

          case 'nohighlight': {
            const page = await browserContext.getCurrentPage();
            await page.removeHighlight();
            return port.postMessage({ type: 'success', msg: t('bg_cmd_nohighlight_ok') });
          }

          case 'speech_to_text': {
            try {
              if (!message.audio) {
                return port.postMessage({
                  type: 'speech_to_text_error',
                  error: t('bg_cmd_stt_noAudioData'),
                });
              }

              logger.info('Processing speech-to-text request...');

              const providers = await llmProviderStore.getAllProviders();
              // A data URL carries the recording's MIME type; raw base64 is assumed to be webm.
              const dataUrl = /^data:([^;,]+)[^,]*,([\s\S]*)$/.exec(message.audio);
              const transcribedText = await transcribeAudio(
                providers,
                dataUrl ? dataUrl[2] : message.audio,
                dataUrl?.[1] ?? 'audio/webm',
              );

              logger.info('Speech-to-text completed successfully');
              return port.postMessage({
                type: 'speech_to_text_result',
                text: transcribedText,
              });
            } catch (error) {
              logger.error('Speech-to-text failed:', error);
              return port.postMessage({
                type: 'speech_to_text_error',
                error: error instanceof Error ? error.message : t('bg_cmd_stt_failed'),
              });
            }
          }

          case 'replay': {
            if (!message.tabId) return port.postMessage({ type: 'error', error: t('bg_errors_noTabId') });
            if (!message.taskId) return port.postMessage({ type: 'error', error: t('bg_errors_noTaskId') });
            if (!message.historySessionId)
              return port.postMessage({ type: 'error', error: t('bg_cmd_replay_noHistory') });
            logger.info('replay', message.tabId, message.taskId, message.historySessionId);

            try {
              await stopRunningTask();
              await browserContext.switchTab(message.tabId);
              const executor = await setupExecutor(message.taskId, message.task, browserContext);
              currentExecutor = executor;
              subscribeToExecutorEvents(executor);
              await runExecutor(executor, message.tabId, async () => {
                await executor.replayHistory(message.historySessionId);
              });
            } catch (error) {
              logger.error('Replay failed:', error);
              return port.postMessage({
                type: 'error',
                error: error instanceof Error ? error.message : t('bg_cmd_replay_failed'),
              });
            }
            break;
          }

          default:
            return port.postMessage({ type: 'error', error: t('errors_cmd_unknown', [message.type]) });
        }
      } catch (error) {
        console.error('Error handling port message:', error);
        port.postMessage({
          type: 'error',
          error: error instanceof Error ? scrubForDisplay(error.message) : t('errors_unknown'),
        });
      }
    });

    port.onDisconnect.addListener(() => {
      console.log('Side panel disconnected');
      // Only the latest connection is the panel's; an older one closing says nothing about the panel.
      if (currentPort !== port) return;
      currentPort = null;
      // A split or research run has no panel to report to or ask through: it stops (its finished parts are checkpointed).
      if (splitRun) void stopSplitRun();
      // Closing the side panel stops the task, but saved: reopening the panel offers to resume it.
      if (currentExecutor) {
        const tabId = currentExecutor.getCurrentTabId();
        if (tabId) {
          clearHighlightOverlays(tabId, browserAdapter).catch(err => logger.error('Failed to clear overlays on disconnect', err));
        }
        void currentExecutor.interrupt(t('bg_interrupt_panelClosed'));
      }
    });
  } else if (port.name === 'enterprise-keep-alive') {
    logger.info('Enterprise Keep-Alive Port connected.');
    port.onMessage.addListener((message) => {
      if (message.ping) {
        // Keep-alive tick received
      }
    });
    port.onDisconnect.addListener(() => {
      logger.info('Enterprise Keep-Alive Port disconnected.');
    });
  }
});

// Context Menu integration
// A worker that died with a task running leaves the keep-alive document open, and it has no lifetime of its own.
// Startup is the one moment we know no task of ours is in flight.
chrome.runtime.onStartup.addListener(() => {
  void keepAliveManager.sweepOrphan();
});

chrome.runtime.onInstalled.addListener(() => {
  void keepAliveManager.sweepOrphan();
  logger.info('onInstalled fired, creating context menus...');
  chrome.contextMenus.removeAll(() => {
    chrome.contextMenus.create({
      id: 'webgenie-summarize',
      title: 'Ask WebGenie to summarize this page',
      contexts: ['page', 'all']
    }, () => {
      if (chrome.runtime.lastError) logger.error('ContextMenu summarize error:', chrome.runtime.lastError);
      else logger.info('ContextMenu summarize created');
    });
    
    chrome.contextMenus.create({
      id: 'webgenie-explain',
      title: 'Ask WebGenie to explain "%s"',
      contexts: ['selection']
    }, () => {
      if (chrome.runtime.lastError) logger.error('ContextMenu explain error:', chrome.runtime.lastError);
      else logger.info('ContextMenu explain created');
    });
  });
});

chrome.contextMenus.onClicked.addListener((info, tab) => {
  if (!tab || !tab.windowId) return;

  let prompt = '';
  if (info.menuItemId === 'webgenie-summarize') {
    prompt = 'Summarize this page.';
  } else if (info.menuItemId === 'webgenie-explain' && info.selectionText) {
    prompt = `Explain this text: "${info.selectionText}"`;
  }

  if (!prompt) return;

  // Open side panel and save prompt
  chrome.sidePanel.open({ windowId: tab.windowId }).catch(err => {
    logger.error('ContextMenus: failed to open side panel:', err);
  });

  chrome.storage.session
    .set({ [PENDING_OMNIBOX_KEY]: prompt })
    .then(() => {
      logger.info('ContextMenus: saved pending prompt to session storage:', prompt);
    })
    .catch(err => {
      logger.error('ContextMenus: failed to save prompt:', err);
    });
});

// Omnibox integration: typing `genie` + space sends prompt to side panel.
chrome.omnibox.setDefaultSuggestion({
  description: 'WebGenie — run: %s',
});

chrome.omnibox.onInputChanged.addListener((text, suggest) => {
  if (!text.trim()) return;
  suggest([
    {
      content: text,
      description: `Ask WebGenie to: ${text.trim()}`,
    },
  ]);
});

chrome.omnibox.onInputEntered.addListener(text => {
  const prompt = text.trim();
  if (!prompt) return;

  if (lastFocusedWindowId !== undefined) {
    chrome.sidePanel.open({ windowId: lastFocusedWindowId }).catch(err => {
      logger.error('Omnibox: failed to open side panel (windowId):', err);
      chrome.tabs.query({ active: true, currentWindow: true }, tabs => {
        if (tabs[0]?.windowId) {
          chrome.sidePanel.open({ windowId: tabs[0].windowId });
        }
      });
    });
  } else {
    chrome.tabs.query({ active: true, currentWindow: true }, tabs => {
      if (tabs[0]?.windowId) {
        chrome.sidePanel.open({ windowId: tabs[0].windowId });
      }
    });
  }

  chrome.storage.session
    .set({ [PENDING_OMNIBOX_KEY]: prompt })
    .then(() => {
      logger.info('Omnibox: saved pending prompt to session storage:', prompt);
    })
    .catch(err => {
      logger.error('Omnibox: failed to save prompt:', err);
    });
});

/**
 * What a worker of an orchestrated run changes about its executor. `tier` is the cost governor's model choice, mapped
 * onto the two models the user already configured: `strong` runs both roles on the planner's model, `cheap` runs both
 * on the navigator's. Without it nothing changes and the ordinary task path is untouched.
 */
interface ExecutorTuning {
  maxSteps?: number;
  useVision?: boolean;
  tier?: ModelTier;
  /** A research worker: reads and cites, never acts (agent/types.ts `research`). */
  research?: boolean;
  /** How many independent sites its findings must come from. */
  researchSources?: number;
}

async function setupExecutor(taskId: string, task: string, browserContext: BrowserContext, tune?: ExecutorTuning) {
  const providers = await llmProviderStore.getAllProviders();
  // if no providers, need to display the options page
  if (Object.keys(providers).length === 0) {
    throw new Error(t('bg_setup_noApiKeys'));
  }

  // Clean up any legacy validator settings for backward compatibility
  await agentModelStore.cleanupLegacyValidatorSettings();

  const agentModels = await agentModelStore.getAllAgentModels();
  // verify if every provider used in the agent models exists in the providers
  for (const [agent, agentModel] of Object.entries(agentModels)) {
    // A backup model whose provider was removed is simply not used; it never blocks a task.
    if (agent === AgentNameEnum.Fallback) continue;
    if (!providers[agentModel.provider]) {
      throw new Error(t('bg_setup_noProvider', [agentModel.provider]));
    }
  }

  const generalSettings = await generalSettingsStore.getSettings();
  const advancedSettings = await advancedSettingsStore.getSettings();

  const navigatorModel = agentModels[AgentNameEnum.Navigator];
  if (!navigatorModel) {
    throw new Error(t('bg_setup_noNavigatorModel'));
  }
  // Log the provider config being used for the navigator
  const navigatorProviderConfig = providers[navigatorModel.provider];
  const navigatorLLM = createChatModel(navigatorProviderConfig, navigatorModel, generalSettings);

  let plannerLLM: BaseChatModel | null = null;
  const plannerModel = agentModels[AgentNameEnum.Planner];
  if (plannerModel) {
    // Log the provider config being used for the planner
    const plannerProviderConfig = providers[plannerModel.provider];
    plannerLLM = createChatModel(plannerProviderConfig, plannerModel, generalSettings);
  }

  const fallbackModel = agentModels[AgentNameEnum.Fallback];
  const fallbackLLM = fallbackModel && providers[fallbackModel.provider] ? createChatModel(providers[fallbackModel.provider], fallbackModel, generalSettings) : undefined;


  // Apply firewall settings to browser context
  const firewall = await firewallStore.getFirewall();
  if (firewall.enabled) {
    browserContext.updateConfig({
      allowedUrls: firewall.allowList,
      deniedUrls: firewall.denyList,
    });
  } else {
    browserContext.updateConfig({
      allowedUrls: [],
      deniedUrls: [],
    });
  }

  browserContext.updateConfig({
    minimumWaitPageLoadTime: generalSettings.minWaitPageLoad / 1000.0,
    actionSettleTimeoutMs: generalSettings.actionSettleTimeoutMs ?? 2000,
    waitBetweenActions: (generalSettings.actionDelayMs ?? 150) / 1000.0,
    displayHighlights: generalSettings.displayHighlights,
    logDOMSnapshot: advancedSettings.enableDeveloperOptions && advancedSettings.logDOMSnapshot,
  });


  const toolModeOf = (model: typeof navigatorModel) =>
    getLlmCapabilities(providers[model.provider].type ?? model.provider, model.modelName);
  // A downshifted or escalated worker runs both roles on one of the two configured models; every other run is unchanged.
  const roleModel = tune?.tier === 'strong' ? (plannerModel ?? navigatorModel) : tune?.tier === 'cheap' ? navigatorModel : null;
  const roleLLM = !roleModel ? null : roleModel === navigatorModel ? navigatorLLM : (plannerLLM ?? navigatorLLM);
  const executor = new Executor(task, taskId, browserContext, roleLLM ?? navigatorLLM, {
    plannerLLM: roleLLM ?? plannerLLM ?? navigatorLLM,
    navigatorToolMode: toolModeOf(roleModel ?? navigatorModel),
    plannerToolMode: toolModeOf(roleModel ?? plannerModel ?? navigatorModel),
    fallbackLLM,
    fallbackToolMode: fallbackLLM ? toolModeOf(fallbackModel) : undefined,
    agentOptions: {
      // Exhaustive gets the Long allowance unless the user set a longer one.
      maxSteps: tune?.maxSteps ?? (generalSettings.thoroughness === 'exhaustive' ? Math.max(100, generalSettings.maxSteps) : generalSettings.maxSteps),
      maxFailures: generalSettings.maxFailures,
      maxActionsPerStep: generalSettings.maxActionsPerStep,
      // Screenshots go only to models that read images, and only on steps that need one (prompts/base.ts).
      // A worker may only ever drop screenshots, never turn them on against the user's settings.
      useVision: generalSettings.useVision && (tune?.useVision ?? true) && toolModeOf(roleModel ?? navigatorModel).vision,
      useVisionForPlanner:
        generalSettings.useVisionForPlanner && (tune?.useVision ?? true) && toolModeOf(roleModel ?? plannerModel ?? navigatorModel).vision,
      planningInterval: generalSettings.planningInterval,
      enableBrowserDataTools: generalSettings.enableBrowserDataTools,
      askLevel: generalSettings.askLevel ?? 'balanced',
      answerDetail: generalSettings.answerDetail ?? 'detailed',
      thoroughness: generalSettings.thoroughness ?? 'thorough',
      // Only an ordinary task learns about the user: a worker's brief carries text other workers read off pages.
      personalMemory: !tune && (generalSettings.personalMemory ?? true),
      enableAdvancedTools: generalSettings.enableAdvancedTools,
      acceptEvidencedDone: generalSettings.acceptEvidencedDone,
      logDOMSnapshot: advancedSettings.enableDeveloperOptions && advancedSettings.logDOMSnapshot,
      captureSessions: advancedSettings.enableDeveloperOptions && advancedSettings.captureTraces && advancedSettings.captureSessions,
      research: tune?.research ?? false,
      researchSources: tune?.researchSources ?? 2,
    },
    generalSettings: generalSettings,
  });

  return executor;
}

// Update subscribeToExecutorEvents to use port
async function subscribeToExecutorEvents(executor: Executor) {
  // Clear previous event listeners to prevent multiple subscriptions
  executor.clearExecutionEvents();

  // Subscribe to new events
  executor.subscribeExecutionEvents(async event => {
    try {
      if (currentPort) {
        // Map the AgentEvent instance to a plain object to ensure safe serialization over Chrome Port in Manifest V3
        const plainEvent = {
          actor: event.actor,
          state: event.state,
          data: event.data,
          timestamp: event.timestamp,
          type: event.type,
          screenshot: event.screenshot,
        };
        currentPort.postMessage(plainEvent);
      }

      // Sync the current active tab with the orchestrator
      const agentTabId = executor.getCurrentTabId();
      if (agentTabId !== null) {
        await tabOrchestrator.updateActiveTab(agentTabId);
      }

      // Delegate all AGENT_STATUS broadcasting to the ActivityEngine
      // (replaces the old direct chrome.tabs.query + sendMessage loop)
      await tabOrchestrator.onAgentEvent(event);
    } catch (error) {
      logger.error('Failed to send message to side panel:', error);
    }
    // Cleanup happens when the executor's run ends (runExecutor), for that executor only.
  });
}
