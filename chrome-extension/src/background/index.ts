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
  analyticsSettingsStore, getLlmCapabilities, chatHistoryStore, standInModel, type GeneralSettingsConfig, type ModelConfig, type ProviderConfig } from '@extension/storage';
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
  RunCheckpointStore,
  createWorkerRunner,
  workerTaskId,
  isPlainlyOneTask,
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
  type RunCheckpoint,
  type RunOutcome,
  type WorkerBrief,
} from './agent/orchestration';
import { invokeLLM, invokeTools, isUnwell, markUnwell, nameOfModel, shouldUseFallback, type BackupModel, type ToolMode } from './agent/agents/base';
import { zodToToolParameters } from './utils';
import { HumanMessage } from '@langchain/core/messages';
import { Actors, EventType, ExecutionState, type AgentEvent } from './agent/event/types';
import { keepAliveManager } from './services/keepAliveManager';
import { credentialsInTask, record, registerSecret, scrubForDisplay } from './trace';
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
/** The browsers of the parts of a split run, each with a tab of its own. */
const workerBrowsers = new Set<BrowserContext>();
const allBrowsers = () => [browserContext, ...workerBrowsers];
/** The panel the events go to: the one whose task runs. Each browser window can have its own panel open. */
let currentPort: chrome.runtime.Port | null = null;
/** The open panels and the chat each last asked about, so another one can take over when the owner closes. */
const panelChats = new Map<chrome.runtime.Port, string>();
/** Commands that make the panel sending them the one that owns what runs. */
const OWNING_COMMANDS = new Set(['new_task', 'follow_up_task', 'parallel_task', 'research_start', 'resume_task', 'resume_saved_task', 'resume_parallel_task', 'human_response', 'steer_task']);

/** An answer to a question whose own task has ended (saved, waiting) while another chat's task runs: it is not that task's to read. */
const answersEndedTask = (message: { type?: string; taskId?: string }): boolean =>
  message.type === 'human_response' && !!message.taskId && !!slot && !isStopped(slot) && slot.taskId !== message.taskId;

/** Makes `port` the panel that is told what happens. A panel in another window whose task this replaces is told it ended. */
function claimPanel(port: chrome.runtime.Port, message: { type?: string; taskId?: string; take?: boolean }): void {
  if (answersEndedTask(message)) return;
  const owns = OWNING_COMMANDS.has(message.type ?? '') || (message.type === 'reattach' && message.take === true);
  const chat = message.taskId ?? slot?.taskId;
  if (chat && (owns || message.type === 'reattach')) panelChats.set(port, chat);
  // A new window's panel opens on the last chat and asks for its task; the panel already showing that task keeps it.
  if (currentPort === port || (currentPort && !owns && !(message.type === 'reattach' && !slot))) return;
  const previous = currentPort;
  currentPort = port;
  if (!previous || !slot || isStopped(slot)) return;
  // The same chat in another window: its task goes on, shown there from now on.
  tell(previous, slot.taskId === chat ? { type: 'task_elsewhere', taskId: chat } : runEvent(slot.taskId, ExecutionState.TASK_CANCEL, t('exec_task_cancel')));
}

function tell(port: chrome.runtime.Port, message: object): void {
  try {
    port.postMessage(message);
  } catch {
    // That panel is gone.
  }
}

/** Tells the other panels open on this chat that its task runs in another window, or that it has ended there. */
function tellOtherPanels(taskId: string, over: boolean): void {
  for (const [port, chat] of panelChats) if (chat === taskId && port !== currentPort) tell(port, { type: 'task_elsewhere', taskId, over });
}

/** Brings the running task back in a panel that returned to its chat: its controls, its parts and the question it waits on. */
function showRun(port: chrome.runtime.Port, task: TaskSlot): void {
  tell(port, task.paused ? runEvent(task.taskId, ExecutionState.TASK_PAUSE, t('exec_task_pause')) : runEvent(task.taskId, ExecutionState.TASK_RESUME, task.taskId));
  for (const message of task.parts.values()) tell(port, message);
  task.executor?.reemitQuestion();
  if (askingPart) swarmWorkers.get(askingPart)?.executor.reemitQuestion();
}

/** Shows the plan of a split run or what one of its parts does, and keeps the latest of each for a panel that comes back. */
function showPart(message: { type: string; runId: string; partId?: string } & Record<string, unknown>): void {
  if (slot?.taskId === message.runId) slot.parts.set(message.partId ?? '', message);
  currentPort?.postMessage(message);
}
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
  // With no window open Chrome sets lastError and passes none.
  if (!chrome.runtime.lastError) lastFocusedWindowId = window?.id;
});

// Setup side panel behavior
chrome.sidePanel.setPanelBehavior({ openPanelOnActionClick: true }).catch(error => console.error(error));

chrome.webNavigation.onHistoryStateUpdated.addListener(details => {
  if (details.frameId === 0) {
    const tabId = details.tabId;
    const url = details.url;
    logger.info(`History state updated for tab ${tabId}: ${url}`);

    // Update URL of the attached page if it exists
    for (const browser of allBrowsers()) browser.getPageForTab(tabId)?.updateUrl(url);
  }
});

// Listen for debugger detached event
// if canceled_by_user, remove the tab from the browser context
chrome.debugger.onDetach.addListener((source, reason) => {
  logger.info(`Debugger detached from tab ${source.tabId}: ${reason}`);
  // A child session (an iframe) detaching leaves the tab's own session intact.
  if (!source.tabId || (source as { sessionId?: string }).sessionId) return;
  for (const browser of allBrowsers()) browser.getPageForTab(source.tabId)?.markDetached();
  // The banner's Cancel ends every session at once. It stops a split run too, whose parts would otherwise attach again.
  if (reason === 'canceled_by_user' && slot) stopTask(slot, t('bg_interrupt_debuggerDetached'));
});

// Cleanup when tab is closed
chrome.tabs.onRemoved.addListener(tabId => {
  // The agent clears its current tab before closing one itself, so this is someone closing the tab the agent works in.
  if (slot && browserContext.getCurrentTabId() === tabId) stopTask(slot, t('bg_interrupt_tabClosed'));
  // A part whose tab was closed ends this attempt and starts again in a new one; left running, it carried on in
  // whichever tab the user was looking at.
  for (const { executor } of swarmWorkers.values()) {
    if (executor.getCurrentTabId() === tabId) void executor.interrupt(t('bg_interrupt_tabClosed'));
  }
  for (const browser of allBrowsers()) browser.removeAttachedPage(tabId);
});

/** The agent at work, or a split run's workers. */
const runningAgents = (): Executor[] => (slot?.executor ? [slot.executor] : [...swarmWorkers.values()].map(worker => worker.executor));

// Downloads during a task show in the agents' state (the name and whether Chrome saved or held it).
// ponytail: every download while a task runs counts, including one the user starts in another tab.
chrome.downloads.onCreated.addListener(item => {
  for (const executor of runningAgents()) executor.noteDownload(item);
});
chrome.downloads.onChanged.addListener(delta => {
  if (runningAgents().length === 0) return;
  chrome.downloads
    .search({ id: delta.id })
    .then(([item]) => {
      if (item) for (const executor of runningAgents()) executor.noteDownload(item);
    })
    .catch(error => logger.warning('Could not read a download:', error));
});

/** The last task started in this browser session, so a restarted worker or a late answer can find its checkpoint. */
const ACTIVE_TASK_KEY = 'webgenie_active_task';
const checkpointStore = new TaskCheckpointStore();
const runStore = new RunCheckpointStore(storageProvider);

/**
 * The task that owns the browser, from the command that starts it to its last clean-up. There is one: a newer command
 * stops it and waits for `done`, so the old task never tears down the keep-alive, the debugger sessions or the saved-task
 * pointer of the new one. A stop or pause that arrives before the agent runs is kept here and applied when it does.
 */
interface TaskSlot {
  taskId: string;
  controller: AbortController;
  /** Why it was stopped, when it stays resumable (the panel or its tab closed, the debugger was cancelled). */
  interruption?: string;
  paused: boolean;
  /** What the user typed for agents that had not started: to resume a split run, or while its later parts waited. */
  notes: LateAnswer[];
  /** The single agent while it runs, or the run's orchestrator. */
  executor?: Executor;
  orchestrator?: Orchestrator;
  /** What the panel was last told about a split run: its plan (under '') and each part. */
  parts: Map<string, object>;
  done: Promise<void>;
}
let slot: TaskSlot | null = null;
const isStopped = (task: TaskSlot) => task.controller.signal.aborted;

/** Stops a task: for good, or with a reason, saved so it can be resumed. The first stop decides which. */
function stopTask(task: TaskSlot, interruption?: string): void {
  if (isStopped(task)) return;
  task.interruption = interruption;
  task.controller.abort();
  task.orchestrator?.stop();
  void (interruption ? task.executor?.interrupt(interruption) : task.executor?.cancel());
}

/** Runs `body` as the task that owns the browser, after the one before it has been stopped and has ended. */
async function takeSlot(taskId: string, tabId: number | undefined, body: (mine: TaskSlot) => Promise<void>): Promise<void> {
  const previous = slot;
  let release = () => {};
  const mine: TaskSlot = { taskId, controller: new AbortController(), paused: false, notes: [], parts: new Map(), done: new Promise(resolve => (release = resolve)) };
  slot = mine;
  tellOtherPanels(taskId, false);
  try {
    if (previous) {
      stopTask(previous);
      await previous.done;
    }
    if (isStopped(mine)) {
      currentPort?.postMessage(runEvent(taskId, ExecutionState.TASK_CANCEL, t('exec_task_cancel')));
      return;
    }
    await chrome.storage.session.set({ [ACTIVE_TASK_KEY]: { taskId, tabId: tabId ?? null } });
    await keepAliveManager.startKeepAlive();
    await body(mine);
  } finally {
    await keepAliveManager.stopKeepAlive().catch(() => {});
    // An interrupted task keeps the pointer: a reopened panel or a late answer resumes it.
    if (!mine.interruption) await chrome.storage.session.remove(ACTIVE_TASK_KEY).catch(() => {});
    if (slot === mine) {
      slot = null;
      tellOtherPanels(taskId, true);
    }
    release();
  }
}

type LateAnswer = { response: string; secrets: string[]; files?: unknown };

interface SavedTask {
  taskId: string;
  task: string;
  status: 'waiting_human' | 'paused';
  question?: string;
  /** It was running in this browser session and nothing stopped it: the service worker died under it. */
  workerDied: boolean;
  resume: (mine: TaskSlot, tabId?: number, answer?: LateAnswer) => Promise<void>;
}

/** The saved task or split run for this id (without one, the last that ran), or null when there is nothing to resume. */
async function loadSavedTask(taskId?: string): Promise<SavedTask | null> {
  const active = (await chrome.storage.session.get(ACTIVE_TASK_KEY))[ACTIVE_TASK_KEY]?.taskId;
  const id = taskId ?? active;
  if (!id) return null;
  const checkpoint = await checkpointStore.load(id);
  // A store we could not read is not an empty store. Say so, rather than letting the user believe there was
  // nothing to resume.
  if (checkpointStore.loadFailed) logger.error(`Could not read the saved task ${id}; not offering to resume it.`);
  if (isCheckpointResumable(checkpoint)) {
    return {
      taskId: id,
      task: checkpoint.task,
      status: checkpoint.status === 'waiting_human' ? 'waiting_human' : 'paused',
      question: checkpoint.pendingQuestion?.question,
      workerDied: checkpoint.status === 'running' && active === id,
      resume: (mine, tabId, answer) => resumeSavedTask(mine, checkpoint, tabId, answer),
    };
  }
  // A run's checkpoint is removed once its answer is given, so one that is still there has not given it.
  const run = await runStore.load(id).catch(error => {
    logger.error(`Could not read the saved run ${id}; not offering to resume it.`, error);
    return null;
  });
  if (!run) return null;
  return {
    taskId: id,
    task: run.task,
    status: 'paused',
    workerDied: run.status !== 'stopped' && active === id,
    resume: async (mine, tabId, answer) => {
      if (answer) mine.notes.push(answer);
      const tab = await workingTab(tabId);
      if (run.dag.research) await finishResearch(mine, run.dag, run.dag.research, tab, run);
      else if (!(await finishSplit(mine, run.dag, tab, run))) await runSingleTask(mine, { task: run.task, taskId: id, tabId: tab });
    },
  };
}

/** Continues the task an interruption saved; false when there is none. */
async function continueSavedTask(taskId?: string, tabId?: number, answer?: LateAnswer): Promise<boolean> {
  // A task that is still ending would swallow the answer: let it end, then resume it.
  if (slot && isStopped(slot)) await slot.done;
  const saved = await loadSavedTask(taskId);
  if (!saved || slot) return false;
  await takeSlot(saved.taskId, tabId, mine => saved.resume(mine, tabId, answer));
  return true;
}

/** The first of these tabs that is still open, or the tab the user is on. */
async function workingTab(...candidates: (number | null | undefined)[]): Promise<number> {
  for (const id of candidates) if (id && (await chrome.tabs.get(id).catch(() => null))) return id;
  const [active] = await chrome.tabs.query({ active: true, lastFocusedWindow: true });
  if (!active?.id) throw new Error(t('bg_errors_noTabId'));
  return active.id;
}

/**
 * Whether the user has read the notice shown before the first task. The panel hides the composer until they have, but
 * the panel is not the boundary: an omnibox prompt and a message sent from anywhere else arrive here too, so the
 * background checks as well.
 */
async function disclosureAccepted(): Promise<boolean> {
  return (await generalSettingsStore.getSettings()).dataDisclosureAcceptedAt !== null;
}

/** After a command that looked at a page with no task running: the debugger, and its banner, do not stay on the tab. */
async function detachWhenIdle(): Promise<void> {
  if (!slot) await browserContext.cleanup();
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

/** Gives an executor that is about to start what the user has typed since the task began. */
function applyNotes(mine: TaskSlot, executor: Executor): void {
  if (mine.notes.length === 0) return;
  for (const note of mine.notes) attachFiles(executor, note.files);
  executor.setPendingAnswer(mine.notes.map(note => note.response).join('\n'), mine.notes.flatMap(note => note.secrets));
}

/** The same for a writer call. One that came with a password stays out: only an agent keeps it as a placeholder. */
const notesForWriter = (mine: TaskSlot) => mine.notes.filter(note => note.secrets.length === 0).map(note => `The user added: ${note.response}`);

/** Runs an executor to its end, then cleans up after it. */
async function runExecutor(mine: TaskSlot, executor: Executor, start: () => Promise<unknown>): Promise<void> {
  mine.executor = executor;
  try {
    // Cancelled while it was being set up. An interrupted one starts, and stops saved at its first event.
    if (isStopped(mine) && !mine.interruption) {
      endRun(mine.taskId, ExecutionState.TASK_CANCEL, t('exec_task_cancel'));
      return;
    }
    if (mine.paused) await executor.pause();
    await start();
  } finally {
    mine.interruption ??= executor.getContext().interruption ?? undefined;
    mine.executor = undefined;
    await executor.cleanup();
  }
}

/** Rebuilds an executor from a checkpoint (its transcript is in session storage) and continues the task. */
async function resumeSavedTask(mine: TaskSlot, checkpoint: TaskCheckpoint, fallbackTabId?: number, answer?: LateAnswer): Promise<void> {
  browserContext.updateCurrentTabId(await workingTab(checkpoint.tabId, fallbackTabId));
  const executor = await setupExecutor(checkpoint.taskId, checkpoint.task, browserContext);
  subscribeToExecutorEvents(mine, executor);
  if (answer) mine.notes.push(answer);
  applyNotes(mine, executor);
  await tabOrchestrator.resumeTask(checkpoint.taskId, checkpoint.task, await generalSettingsStore.getSettings());
  await runExecutor(mine, executor, () => executor.execute());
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
  type Served = { llm: BaseChatModel; mode: ToolMode; name: string };
  const main: Served = { llm: createChatModel(providers[model.provider], model, generalSettings), mode: getLlmCapabilities(providers[model.provider].type ?? model.provider, model.modelName), name: model.modelName };
  const backup = backupFor(model, agentModels, providers, generalSettings);
  // The one path every model call takes: time limits, hedging, rate-limit waits, the trace record and token counts. A
  // call that asks for data is one forced tool call validated against its schema and re-asked when it does not fit,
  // exactly like a planner call; the answer is that object as JSON text.
  const askOn = async ({ llm, mode, name }: Served, hasBackup: boolean, prompt: string, signal?: AbortSignal, shape?: AnswerShape): Promise<string> => {
    const options = { component: 'orchestrator', model: name, provider: mode.provider, timeoutMs: mode.callTimeoutMs, hedge: mode.hedge, hasBackup, signal };
    if (shape) {
      const { calls } = await invokeTools({
        ...options,
        chatModel: llm,
        messages: [new HumanMessage(prompt)],
        tools: [{ type: 'function', function: { name: shape.name, description: shape.description, parameters: zodToToolParameters(shape.schema) } }],
        validators: { [shape.name]: shape.schema },
        native: mode.nativeTools && typeof llm.bindTools === 'function',
        forceToolChoice: mode.forceToolChoice,
      });
      return JSON.stringify(calls[0]?.args ?? {});
    }
    // `text` leaves out the thinking blocks some models send with their answer.
    return (await invokeLLM(llm, [new HumanMessage(prompt)], options)).text;
  };
  return async (prompt: string, signal?: AbortSignal, shape?: AnswerShape): Promise<string> => {
    const second: Served | null = backup ? { llm: backup.chatLLM, mode: backup.toolMode ?? main.mode, name: nameOfModel(backup.chatLLM) } : null;
    if (second && isUnwell(main.name)) return askOn(second, false, prompt, signal, shape);
    try {
      return await askOn(main, !!second, prompt, signal, shape);
    } catch (error) {
      if (!second || signal?.aborted || !shouldUseFallback(error, backup?.sameService)) throw error;
      markUnwell(main.name);
      return askOn(second, false, prompt, signal, shape);
    }
  };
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
  void tabOrchestrator.onAgentEvent(event as AgentEvent, true).catch(() => {});
}

function showNextQuestion(): void {
  if (askingPart) return;
  const next = askQueue.shift();
  if (!next) return;
  askingPart = next.partId;
  currentPort?.postMessage(next.event);
}

/** A worker that ended takes its unanswered question with it; kept, it hid every other part's questions. */
function dropQuestion(partId: string): void {
  for (let i = askQueue.length - 1; i >= 0; i--) if (askQueue[i].partId === partId) askQueue.splice(i, 1);
  if (askingPart !== partId) return;
  askingPart = null;
  showNextQuestion();
}

/** Removes what a part's attempt left behind: nothing reads it again, and the next run in this chat reuses its id. */
async function forgetWorker(taskId: string): Promise<void> {
  await chrome.storage.session.remove([taskId, `${taskId}:wm`]).catch(() => {});
  await checkpointStore.clear(taskId);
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
  showPart({ type: 'swarm_event', runId: brief.runId, partId: brief.nodeId, partLabel: label, event: plainEvent(event) });
}

/**
 * Runs one task as a plan of parts: the planner splits it, each part gets a worker with its own tab, its own
 * `<runId>:<nodeId>` storage namespace and a brief holding only what that part needs, and a separate call checks the
 * claims against the run's blackboard at the end. A task that does not split runs as one worker, exactly as `new_task`
 * runs it. Everything is in this one service worker: the isolation is per tab and per namespace, nothing more.
 */
async function makeOrchestrator(mine: TaskSlot, concurrency: number, labels: Record<string, string>, depth?: ResearchDepth) {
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
      workerBrowsers.add(workerBrowser);
      const page = await workerBrowser.openTab(brief.startUrl ?? 'about:blank').catch(async error => {
        workerBrowsers.delete(workerBrowser);
        await workerBrowser.cleanup().catch(() => {});
        throw error;
      });
      // Into the run's tab group, so the user sees every worker's tab together.
      if (page.tabId !== null) await tabOrchestrator.updateActiveTab(page.tabId).catch(() => {});
      return {
        browserContext: workerBrowser,
        tabId: page.tabId,
        close: async () => {
          await workerBrowser.closeTab(page.tabId).catch(() => {});
          await workerBrowser.cleanup().catch(() => {});
          workerBrowsers.delete(workerBrowser);
          await forgetWorker(workerTaskId(brief));
        },
      };
    },
    createExecutor: async ({ taskId, brief, workspace }) => {
      // Left by a worker the service worker died under: a part of an earlier run in this chat has the same id.
      await forgetWorker(taskId);
      return setupExecutor(taskId, brief.task, workspace.browserContext, {
        maxSteps: brief.maxSteps,
        useVision: brief.useVision,
        tier: brief.model,
        research: Boolean(depth),
        researchSources: depth && RESEARCH_DEPTHS[depth].sources,
      });
    },
    onExecutor: (brief, executor) => {
      if (executor) {
        swarmWorkers.set(brief.nodeId, { executor, label: labelOf(brief) });
        applyNotes(mine, executor);
        // A part that starts, or starts again, while the run is paused waits with the others.
        if (mine.paused) void executor.pause();
      } else {
        swarmWorkers.delete(brief.nodeId);
        dropQuestion(brief.nodeId);
      }
    },
    onEvent: (brief, event) => {
      // Tabs a part opens join the run's, so they are tidied up with it.
      if (event.state === ExecutionState.ACT_OK) {
        const tabId = swarmWorkers.get(brief.nodeId)?.executor.getCurrentTabId() ?? null;
        void tabOrchestrator.updateActiveTab(tabId).catch(() => {});
      }
      forwardWorkerEvent(brief, labelOf(brief), event);
    },
  });

  const orchestrator = new Orchestrator({
    runner,
    storage: storageProvider,
    ask,
    concurrency,
    onEvent: event => currentPort?.postMessage({ type: 'orchestration_event', event }),
    // A research run writes its own cited report from the findings; a plain split combines the parts' answers.
    combine: !depth,
    onWaiting: reason => stopTask(mine, reason),
    notes: () => notesForWriter(mine),
  });
  return { orchestrator, ask };
}

/** A part's label as the panel shows it: "Part 2 · booking.com", or "Question 2" in research. */
function partLabels(dag: PlanDag): Record<string, string> {
  return Object.fromEntries(
    dag.nodes.map((node, i) => {
      if (dag.research) return [node.id, t('part_question', [String(i + 1)])];
      const host = node.startUrl ? (() => { try { return new URL(node.startUrl).hostname.replace(/^www\./, ''); } catch { return ''; } })() : '';
      return [node.id, `${t('part_part', [String(i + 1)])}${host ? ` · ${host}` : ''}`];
    }),
  );
}

/**
 * Runs a plan's parts, or with `saved` only the ones its checkpoint does not have, and answers with the outcome; null
 * when the run was stopped, which has then been reported.
 */
async function runPlan(mine: TaskSlot, dag: PlanDag, tabId: number, saved?: RunCheckpoint): Promise<{ result: RunOutcome; ask: AskFn } | null> {
  const generalSettings = await generalSettingsStore.getSettings();
  const labels = partLabels(dag);
  const workers = Math.max(1, Math.min(5, generalSettings.maxParallelWorkers ?? 3));
  const { orchestrator, ask } = await makeOrchestrator(mine, workers, labels, dag.research);
  showPart({ type: 'swarm_plan', runId: dag.runId, parts: dag.nodes.map(node => ({ id: node.id, label: labels[node.id], goal: node.goal })) });
  for (const [id, state] of Object.entries(saved?.nodes ?? {})) {
    if (state.status !== 'done') continue;
    showPart({ type: 'swarm_event', runId: dag.runId, partId: id, partLabel: labels[id], event: runEvent(dag.runId, ExecutionState.TASK_OK, state.answer ?? '') });
  }
  await tabOrchestrator.beginTask(dag.runId, dag.task, generalSettings, tabId);
  askingPart = null;
  askQueue.length = 0;
  let result: RunOutcome | null = null;
  if (!isStopped(mine)) {
    mine.orchestrator = orchestrator;
    try {
      result = await (saved ? orchestrator.resume(dag.runId) : orchestrator.run(dag));
      currentPort?.postMessage({ type: 'orchestration_done', outcome: result });
    } finally {
      mine.orchestrator = undefined;
    }
  }
  if (result && !isStopped(mine)) return { result, ask };
  await endStoppedRun(mine, dag.runId);
  return null;
}

/** A stopped run: interrupted, it stays saved and the panel offers to resume it; cancelled, it is over. */
async function endStoppedRun(mine: TaskSlot, runId: string): Promise<void> {
  if (mine.interruption) return endRun(runId, ExecutionState.TASK_PAUSE, mine.interruption);
  await runStore.clear(runId);
  endRun(runId, ExecutionState.TASK_CANCEL, t('exec_task_cancel'));
}

/**
 * A task in Auto or Swarm mode. One call decides whether it splits; anything short of clearly independent parts on
 * different sites runs as the ordinary single agent in the user's tab, and so does a run whose parts did not all finish
 * or could not be confirmed. Returns false when the task should run as a single agent instead.
 */
async function splitTask(mine: TaskSlot, task: string, tabId: number, explicit: boolean): Promise<boolean> {
  // Auto does not spend a model call (4-5 s) on a request that could never be split; Parallel was asked for.
  if (!explicit && isPlainlyOneTask(task)) return false;
  const { taskId: runId } = mine;
  const generalSettings = await generalSettingsStore.getSettings();
  let ask: AskFn;
  try {
    ask = await createAsk();
  } catch {
    return false;
  }
  const startUrl = (await chrome.tabs.get(tabId).catch(() => null))?.url || undefined;
  const dag = await decomposeTask({ runId, task, ask, startUrl, steps: generalSettings.maxSteps, budgetTokens: DEFAULT_RUN_BUDGET_TOKENS, signal: mine.controller.signal });
  // Cancelled while deciding: the task is over, and it does not fall back to the single agent either.
  if (isStopped(mine)) {
    currentPort?.postMessage(runEvent(runId, ExecutionState.TASK_CANCEL, t('exec_task_cancel')));
    return true;
  }
  if (dag.splitRefused || isSingleNode(dag)) {
    if (explicit) currentPort?.postMessage({ type: 'swarm_note', runId, note: t('swarm_runsAsOne', [dag.splitRefused ?? '']) });
    return false;
  }
  await checkpointStore.clear(runId);
  return finishSplit(mine, dag, tabId);
}

async function finishSplit(mine: TaskSlot, dag: PlanDag, tabId: number, saved?: RunCheckpoint): Promise<boolean> {
  const run = await runPlan(mine, dag, tabId, saved);
  if (!run) return true;
  if (run.result.needsSingleAgent) {
    currentPort?.postMessage({ type: 'swarm_note', runId: dag.runId, note: t('swarm_checkingWithOne') });
    return false;
  }
  endRun(dag.runId, ExecutionState.TASK_OK, run.result.answer);
  await runStore.clear(dag.runId);
  return true;
}

const DEPTHS = new Set<ResearchDepth>(['quick', 'standard', 'deep']);
const depthOf = (value: unknown): ResearchDepth => (DEPTHS.has(value as ResearchDepth) ? (value as ResearchDepth) : 'standard');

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

/** Research, first step: the sub-questions, shown to the user to edit before anything is spent on reading. */
async function planResearch(mine: TaskSlot, task: string, depth: ResearchDepth): Promise<string[] | null> {
  const ask = await createAsk();
  const plan = await ask(researchPlanPrompt(task, depth), mine.controller.signal, RESEARCH_PLAN_SHAPE).catch(() => '');
  if (isStopped(mine)) return null;
  const questions = parseResearchPlan(plan, task, depth);
  currentPort?.postMessage({ type: 'research_plan', runId: mine.taskId, task, depth, questions, minutes: RESEARCH_DEPTHS[depth].minutes });
  return questions;
}

/**
 * Research, second step: a read-only worker per question, then one writer call over every sourced finding, then each
 * citation checked against the sources the workers read. A report is given only when it rests on sourced findings.
 */
async function runResearch(mine: TaskSlot, task: string, tabId: number, questions: string[], depth: ResearchDepth): Promise<void> {
  const dag = researchDag(mine.taskId, task, questions.map(q => String(q).trim()).filter(Boolean).slice(0, RESEARCH_DEPTHS[depth].questions), depth);
  await checkpointStore.clear(dag.runId);
  await finishResearch(mine, dag, depth, tabId);
}

async function finishResearch(mine: TaskSlot, dag: PlanDag, depth: ResearchDepth, tabId: number, saved?: RunCheckpoint): Promise<void> {
  const { runId, task } = dag;
  const { signal } = mine.controller;
  currentPort?.postMessage(runEvent(runId, ExecutionState.TASK_START, runId));
  const run = await runPlan(mine, dag, tabId, saved);
  if (!run) return;
  const { result, ask } = run;
  // A question is unanswered only when its worker found nothing: one that ran out of steps after saving facts was answered.
  const answeredBy = new Set(result.factNodes ?? []);
  const unanswered = dag.nodes.filter(node => result.nodes[node.id]?.status !== 'done' && !answeredBy.has(node.id)).map(node => node.goal);
  const facts = (result.facts ?? []).map(parseFact).filter((fact): fact is SourcedFact => fact !== null);
  const answers = dag.nodes.filter(node => result.nodes[node.id]?.answer).map(node => ({ question: node.goal, answer: result.nodes[node.id].answer ?? '' }));
  if (facts.length === 0) {
    // Every worker failing the same way (a refused key, no credit) is the reason, not a lack of sources.
    const errors = new Set(dag.nodes.map(node => result.nodes[node.id]?.lastError).filter(Boolean));
    const failedAlike = errors.size === 1 && dag.nodes.every(node => result.nodes[node.id]?.status === 'failed');
    endRun(runId, ExecutionState.TASK_FAIL, `${t('research_noSources')}${failedAlike ? ` ${[...errors][0]}` : ''}`);
    await runStore.clear(runId);
    return;
  }
  const sources = [...new Set(facts.map(fact => fact.url))];
  let report: string;
  try {
    report = await ask(reportPrompt([task, ...notesForWriter(mine)].join('\n'), answers, facts, depth), signal);
  } catch {
    // The writer call failed: the findings themselves, with their sources, are still the answer.
    report = facts.map(fact => `- ${fact.text} [${sources.indexOf(fact.url) + 1}]`).join('\n');
  }
  if (signal.aborted) return endStoppedRun(mine, runId);
  // A report built from some of the questions says which ones it could not answer.
  if (unanswered.length > 0) report = `${report.trim()}\n\n${t('research_unanswered')}\n${unanswered.map(q => `- ${q}`).join('\n')}`;
  const checked = checkCitations(report, sources);
  record({ level: 'info', kind: 'span', component: 'Research', msg: 'report', data: { runId, questions: dag.nodes.length, facts: facts.length, sources: sources.length, cited: checked.cited.length, removedCitations: checked.removed } });
  endRun(runId, ExecutionState.TASK_OK, checked.report);
  await runStore.clear(runId);
}

/** A new task as one agent in the user's tab: the ordinary path, and the fallback whenever a split does not happen. */
/** Chats whose conversation is kept for a follow-up; session storage holds 10 MB, and once full no task can be saved. */
const TRANSCRIPTS_KEPT = 30;
const TRANSCRIPTS_KEY = 'webgenie_transcripts';

/** Notes the chat as the latest used and lets go of the conversations of the oldest ones. */
async function keepTranscript(taskId: string): Promise<void> {
  const known: string[] = (await chrome.storage.session.get(TRANSCRIPTS_KEY))[TRANSCRIPTS_KEY] ?? [];
  const recent = [taskId, ...known.filter(id => id !== taskId)];
  const old = recent.slice(TRANSCRIPTS_KEPT);
  if (old.length > 0) await chrome.storage.session.remove(old.flatMap(id => [id, `${id}:wm`]));
  await chrome.storage.session.set({ [TRANSCRIPTS_KEY]: recent.slice(0, TRANSCRIPTS_KEPT) });
}

async function runSingleTask(mine: TaskSlot, message: { task: string; taskId: string; tabId: number; files?: unknown }): Promise<void> {
  // A split run saved under this chat is over: this task takes its place.
  await runStore.clear(message.taskId);
  await keepTranscript(message.taskId).catch(error => logger.warning('Could not tidy old conversations:', error));
  browserContext.updateCurrentTabId(message.tabId);
  // A follow-up's executor is new too; it reads the conversation from session storage.
  const executor = await setupExecutor(message.taskId, message.task, browserContext);
  attachFiles(executor, message.files);
  applyNotes(mine, executor);
  subscribeToExecutorEvents(mine, executor);
  // Begin task in orchestrator (creates tab group, registers tab)
  const taskSettings = await generalSettingsStore.getSettings();
  await tabOrchestrator.beginTask(message.taskId, message.task, taskSettings, message.tabId);
  await runExecutor(mine, executor, () => executor.execute());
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

  // "Forget site memory" in the options page: every route and site playbook; personal memory has its own button.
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
      if (slot?.executor) {
        const ctx = slot.executor.getContext();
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

    // A second window's panel must not take the events of the task the first one is showing: it left that panel frozen, and
    // closing it paused the task.
    if (!currentPort || !slot) currentPort = port;
    let closed = false;

    port.onMessage.addListener(async message => {
      try {
        claimPanel(port, message);
        // A password written in the task is scrubbed from every record, the ones made before an agent exists included.
        if (typeof message.task === 'string') for (const value of credentialsInTask(message.task)) registerSecret(value);
        switch (message.type) {
          case 'heartbeat':
            // Acknowledge heartbeat
            port.postMessage({ type: 'heartbeat_ack' });
            break;

          case 'new_task':
          case 'follow_up_task':
          case 'parallel_task': {
            const followUp = message.type === 'follow_up_task';
            const mode = message.type === 'parallel_task' ? 'swarm' : message.mode;
            const { task, tabId } = message;
            if (!task) return port.postMessage({ type: 'error', error: t(followUp ? 'bg_cmd_followUpTask_noTask' : 'bg_cmd_newTask_noTask') });
            if (!tabId) return port.postMessage({ type: 'error', error: t('bg_errors_noTabId') });

            logger.info(message.type, tabId, task, mode ?? 'normal');
            const taskId = message.taskId ?? `task_${Date.now()}`;
            await takeSlot(taskId, tabId, async mine => {
              if (!(await disclosureAccepted())) throw new Error(t('bg_errors_disclosureRequired'));
              if (mode === 'research' || mode === 'swarm' || mode === 'auto') {
                // Research, Auto and Parallel run on a request that stands alone: the conversation's earlier requests and
                // this message, so "do it as research" researches the earlier subject. A live follow-up in Research mode
                // went to the single agent, which rewrote its last answer as a "report" in one step with no sources.
                const request = followUp ? await standaloneRequest(taskId, task) : task;
                const hasFiles = Array.isArray(message.files) && message.files.length > 0;
                const note = !hasFiles ? '' : mode === 'research' ? t('research_filesNotUsed') : mode === 'swarm' ? t('swarm_filesRunAsOne') : '';
                if (note) currentPort?.postMessage({ type: 'swarm_note', runId: taskId, note });
                if (mode === 'research') {
                  const depth = depthOf(message.depth);
                  const questions = await planResearch(mine, request, depth);
                  // The panel shows the plan and starts it with research_start; a caller without a panel can start at once.
                  if (questions && message.autoStart) await runResearch(mine, request, tabId, questions, depth);
                  return;
                }
                // The parts never see an attached file, so a task that comes with one stays with the one agent that does.
                if (!hasFiles && (await splitTask(mine, request, tabId, mode === 'swarm'))) return;
              }
              // An earlier split or research run, or a browser restart, leaves no transcript to follow up on: the earlier
              // requests go with the new one.
              const known = followUp ? (await chrome.storage.session.get(taskId))[taskId] : true;
              await runSingleTask(mine, { task: known ? task : await standaloneRequest(taskId, task), taskId, tabId, files: message.files });
            });
            break;
          }

          case 'research_start': {
            const { task, tabId, questions } = message;
            if (!task || !tabId || !Array.isArray(questions)) return port.postMessage({ type: 'error', error: t('bg_cmd_newTask_noTask') });
            await takeSlot(message.taskId ?? `run_${Date.now()}`, tabId, async mine => {
              if (!(await disclosureAccepted())) throw new Error(t('bg_errors_disclosureRequired'));
              await runResearch(mine, task, tabId, questions, depthOf(message.depth));
            });
            break;
          }

          case 'steer_task': {
            if (!message.task) return port.postMessage({ type: 'error', error: t('bg_cmd_followUpTask_noTask') });
            const note: LateAnswer = { response: message.task, secrets: [], files: message.files };
            if (slot && !isStopped(slot)) {
              logger.info('steer_task', message.task);
              // Kept for the parts still to start, and for the single agent a split run may end with.
              if (!slot.executor) slot.notes.push(note);
              for (const executor of slot.executor ? [slot.executor] : [...swarmWorkers.values()].map(worker => worker.executor)) {
                attachFiles(executor, note.files);
                executor.steer(message.task);
              }
              break;
            }
            // The panel still shows a task that an interruption saved: the message continues it. Without one the panel
            // treats the message as a follow-up.
            if (!(await continueSavedTask(undefined, message.tabId, note))) {
              return port.postMessage({ type: 'error', error: t('bg_errors_noRunningTask') });
            }
            break;
          }

          case 'cancel_task': {
            if (slot) {
              stopTask(slot);
              return port.postMessage({ type: 'success' });
            }
            // Stop on a task an interruption saved: nothing runs, and it can still be resumed from its chat.
            const active = (await chrome.storage.session.get(ACTIVE_TASK_KEY))[ACTIVE_TASK_KEY];
            if (!active) return port.postMessage({ type: 'error', error: t('bg_errors_noRunningTask') });
            await chrome.storage.session.remove(ACTIVE_TASK_KEY);
            return port.postMessage({ type: 'success' });
          }

          case 'resume_task': {
            if (slot && !isStopped(slot)) {
              slot.paused = false;
              for (const { executor } of swarmWorkers.values()) await executor.resume();
              if (askingPart) swarmWorkers.get(askingPart)?.executor.reemitQuestion();
              await slot?.executor?.resume();
              return port.postMessage({ type: 'success' });
            }
            // Paused by an interruption (its tab closed, the provider's rate limit): the task has ended and is saved.
            if (!(await continueSavedTask(undefined, message.tabId))) return port.postMessage({ type: 'error', error: t('bg_cmd_resumeTask_noTask') });
            break;
          }

          case 'pause_task': {
            if (!slot || isStopped(slot)) return port.postMessage({ type: 'error', error: t('bg_errors_noRunningTask') });
            slot.paused = true;
            for (const { executor } of swarmWorkers.values()) await executor.pause();
            await slot?.executor?.pause();
            return port.postMessage({ type: 'success' });
          }

          case 'human_response': {
            if (answersEndedTask(message)) {
              port.postMessage({ type: 'error', error: t('bg_errors_otherTaskRunning') });
              const waiting = await loadSavedTask(message.taskId);
              if (waiting) port.postMessage({ type: 'task_resumable', taskId: waiting.taskId, task: waiting.task, status: waiting.status, question: waiting.question });
              break;
            }
            const secrets = Array.isArray(message.secrets) ? message.secrets : [];
            // A split task's question goes back to the part that asked it; the next part's question is shown after.
            const worker = askingPart ? swarmWorkers.get(askingPart)?.executor : undefined;
            const executor = worker ?? slot?.executor;
            if (executor && !executor.getContext().stopped) {
              if (worker) askingPart = null;
              attachFiles(executor, message.files);
              await executor.submitHumanResponse(message.response, secrets);
              if (worker) showNextQuestion();
              return port.postMessage({ type: 'success' });
            }
            // The part that asked has ended, and the run goes on without the answer.
            if (slot?.orchestrator && !isStopped(slot)) return port.postMessage({ type: 'success' });
            // The task stopped waiting (the deadline passed, it was interrupted, the worker restarted): resume it.
            if (!(await continueSavedTask(message.taskId, message.tabId, { response: message.response, secrets, files: message.files }))) {
              return port.postMessage({ type: 'error', error: t('bg_errors_noRunningTask') });
            }
            break;
          }

          case 'reattach': {
            const { taskId } = message;
            if (slot && isStopped(slot)) await slot.done;
            const saved = await loadSavedTask(taskId);
            // Read after the wait: a second reattach must find the task the first one is resuming.
            const owner = slot;
            if (owner && owner.taskId === taskId) {
              if (currentPort === port) showRun(port, owner);
              else port.postMessage({ type: 'task_elsewhere', taskId });
            } else if (saved?.workerDied && !owner) {
              // Nothing stopped it but the end of the service worker: carry on from the checkpoint. One left running by
              // an earlier browser session is offered instead; opening an old chat must not start an agent.
              await takeSlot(saved.taskId, message.tabId, mine => saved.resume(mine, message.tabId));
            } else if (saved) {
              port.postMessage({ type: 'task_resumable', taskId: saved.taskId, task: saved.task, status: saved.status, question: saved.question });
            } else {
              port.postMessage({ type: 'reattach_none', taskId });
            }
            // Its own task goes on in another chat: said now, not at that task's next step.
            if (owner && owner.taskId !== taskId && currentPort === port) showRun(port, owner);
            break;
          }

          case 'resume_parallel_task':
          case 'resume_saved_task': {
            if (!(await disclosureAccepted())) return port.postMessage({ type: 'error', error: t('bg_errors_disclosureRequired') });
            const taskId = message.taskId ?? message.runId;
            const saved = await loadSavedTask(taskId);
            if (!saved) return port.postMessage({ type: 'reattach_none', taskId });
            // Already being resumed (a second click): stopping it to start it again would lose the checkpoint.
            if (slot && slot.taskId === saved.taskId && !isStopped(slot)) {
              showRun(port, slot);
              break;
            }
            await takeSlot(saved.taskId, message.tabId, mine => saved.resume(mine, message.tabId));
            break;
          }

          case 'leave_chat':
            // New chat was pressed: nothing that happens in the old one is this panel's any more.
            panelChats.delete(port);
            break;

          case 'discard_saved_task': {
            if (message.taskId) {
              // Its chat was deleted, perhaps from another one: nothing could stop it any more.
              const running = slot as TaskSlot | null;
              if (running && running.taskId === message.taskId) {
                stopTask(running);
                await running.done;
              }
              await checkpointStore.clear(message.taskId);
              await runStore.clear(message.taskId);
            }
            if (!slot) await chrome.storage.session.remove(ACTIVE_TASK_KEY);
            return port.postMessage({ type: 'success' });
          }

          case 'screenshot': {
            if (!message.tabId) return port.postMessage({ type: 'error', error: t('bg_errors_noTabId') });
            const page = await browserContext.switchTab(message.tabId);
            const screenshot = await page.takeScreenshot();
            await detachWhenIdle();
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
            } finally {
              await detachWhenIdle();
            }
          }

          case 'nohighlight': {
            const page = await browserContext.getCurrentPage();
            await page.removeHighlight();
            await detachWhenIdle();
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
              await takeSlot(message.taskId, message.tabId, async mine => {
                await browserContext.switchTab(message.tabId);
                const executor = await setupExecutor(message.taskId, message.task, browserContext);
                subscribeToExecutorEvents(mine, executor);
                await runExecutor(mine, executor, () => executor.replayHistory(message.historySessionId));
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
        // The panel may have reconnected since it sent the command, or be gone: a closed port throws.
        try {
          (closed ? (currentPort ?? port) : port).postMessage({
            type: 'error',
            error: error instanceof Error ? scrubForDisplay(error.message) : t('errors_unknown'),
          });
        } catch {
          // Nobody is listening.
        }
      }
    });

    port.onDisconnect.addListener(() => {
      closed = true;
      panelChats.delete(port);
      // Only the panel that shows the task decides about it.
      if (currentPort !== port) return;
      currentPort = null;
      if (!slot) return;
      const heir = [...panelChats].find(([, chat]) => chat === slot?.taskId)?.[0];
      if (heir) {
        currentPort = heir;
        showRun(heir, slot);
        return;
      }
      const tabId = slot.executor?.getCurrentTabId();
      if (tabId) {
        clearHighlightOverlays(tabId, browserAdapter).catch(err => logger.error('Failed to clear overlays on disconnect', err));
      }
      // Closing the side panel stops the task, a split run included, but saved: reopening the panel offers to resume it.
      stopTask(slot, t('bg_interrupt_panelClosed'));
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

// A worker that died with a task running leaves the keep-alive document open, with no lifetime of its own. No task of
// this worker is in flight while it loads.
void keepAliveManager.sweepOrphan();

chrome.runtime.onStartup.addListener(() => {
  void storageProvider.prune();
});

// Context Menu integration
chrome.runtime.onInstalled.addListener(() => {
  logger.info('onInstalled fired, creating context menus...');
  chrome.contextMenus.removeAll(() => {
    chrome.contextMenus.create({
      id: 'webgenie-summarize',
      title: t('menu_summarize'),
      contexts: ['page', 'all']
    }, () => {
      if (chrome.runtime.lastError) logger.error('ContextMenu summarize error:', chrome.runtime.lastError);
      else logger.info('ContextMenu summarize created');
    });
    
    chrome.contextMenus.create({
      id: 'webgenie-explain',
      title: t('menu_explain'),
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

  // A selection is the page's words, not the user's: it is put in the box for them to read and send, never sent for them.
  chrome.storage.session
    .set({ [PENDING_OMNIBOX_KEY]: { [info.menuItemId === 'webgenie-explain' ? 'draft' : 'prompt']: prompt, windowId: tab.windowId } })
    .then(() => {
      logger.info('ContextMenus: saved pending prompt to session storage');
    })
    .catch(err => {
      logger.error('ContextMenus: failed to save prompt:', err);
    });
});

// Omnibox integration: typing `genie` + space sends prompt to side panel.
chrome.omnibox.setDefaultSuggestion({
  description: t('omnibox_run'),
});

chrome.omnibox.onInputChanged.addListener((text, suggest) => {
  if (!text.trim()) return;
  suggest([
    {
      content: text,
      // The description is markup: an ampersand or a bracket in the request made Chrome drop the suggestion.
      description: t('omnibox_ask', [text.trim().replace(/[&<>"']/g, c => `&#${c.charCodeAt(0)};`)]),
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
    .set({ [PENDING_OMNIBOX_KEY]: { prompt, windowId: lastFocusedWindowId } })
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

/** The model that takes over from `main` when it is down: the user's backup, or else the next one at the same service. */
function backupFor(
  main: ModelConfig,
  agentModels: Partial<Record<AgentNameEnum, ModelConfig>>,
  providers: Record<string, ProviderConfig>,
  generalSettings: GeneralSettingsConfig,
): BackupModel | undefined {
  const chosen = agentModels[AgentNameEnum.Fallback];
  const usable = chosen && providers[chosen.provider] && !(chosen.provider === main.provider && chosen.modelName === main.modelName) ? chosen : null;
  const backup = usable ?? standInModel(main, providers[main.provider]);
  if (!backup) return undefined;
  const provider = providers[backup.provider];
  return { chatLLM: createChatModel(provider, backup, generalSettings), toolMode: getLlmCapabilities(provider.type ?? backup.provider, backup.modelName), sameService: !usable };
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
  let plannerDeepLLM: BaseChatModel | undefined;
  const plannerModel = agentModels[AgentNameEnum.Planner];
  if (plannerModel) {
    // Log the provider config being used for the planner
    const plannerProviderConfig = providers[plannerModel.provider];
    // Planning decides what the task needs and when it is done, so it thinks more than the clicking does unless told otherwise.
    plannerLLM = createChatModel(plannerProviderConfig, { ...plannerModel, reasoningEffort: plannerModel.reasoningEffort ?? 'medium' }, generalSettings);
    if (plannerModel.reasoningEffort !== 'high' && getLlmCapabilities(plannerProviderConfig.type ?? plannerModel.provider, plannerModel.modelName).reasoning !== 'none') {
      plannerDeepLLM = createChatModel(plannerProviderConfig, { ...plannerModel, reasoningEffort: 'high' }, generalSettings);
    }
  }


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
    plannerDeepLLM: !roleLLM || roleLLM === plannerLLM ? plannerDeepLLM : undefined,
    navigatorToolMode: toolModeOf(roleModel ?? navigatorModel),
    plannerToolMode: toolModeOf(roleModel ?? plannerModel ?? navigatorModel),
    navigatorBackup: backupFor(roleModel ?? navigatorModel, agentModels, providers, generalSettings),
    plannerBackup: backupFor(roleModel ?? plannerModel ?? navigatorModel, agentModels, providers, generalSettings),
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

/** Sends an executor's events to the panel and the tab orchestrator. */
function subscribeToExecutorEvents(mine: TaskSlot, executor: Executor): void {
  executor.subscribeExecutionEvents(async event => {
    // The start of a run clears an earlier stop, so one that landed just before it is repeated at its first event.
    if (isStopped(mine) && !executor.getContext().stopped) {
      void (mine.interruption ? executor.interrupt(mine.interruption) : executor.cancel());
    }
    try {
      if (currentPort) currentPort.postMessage(plainEvent(event));
      // The panel writes the chat. Closed in the last seconds, as the answer was shown on the page, it cannot, so the answer is kept here.
      else if (event.state === ExecutionState.TASK_OK && event.data?.details) {
        await chatHistoryStore.addMessage(mine.taskId, { actor: Actors.SYSTEM, content: event.data.details, timestamp: event.timestamp }).catch(error => logger.error('Failed to keep the answer:', error));
      }

      // Sync the current active tab with the orchestrator
      const agentTabId = executor.getCurrentTabId();
      if (agentTabId !== null) {
        await tabOrchestrator.updateActiveTab(agentTabId);
      }

      // Delegate all AGENT_STATUS broadcasting to the ActivityEngine
      // (replaces the old direct chrome.tabs.query + sendMessage loop)
      await tabOrchestrator.onAgentEvent(event, executor.getContext().stopped);
    } catch (error) {
      logger.error('Failed to send message to side panel:', error);
    }
    // Cleanup happens when the executor's run ends (runExecutor), for that executor only.
  });
}
