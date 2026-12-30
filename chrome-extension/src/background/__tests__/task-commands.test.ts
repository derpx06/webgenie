/**
 * The side panel's commands against the real `index.ts`: one task at a time, stops and pauses that land at any moment,
 * interruptions that can be resumed, a service worker that dies. The executor, the browser and the model calls are
 * scripted; the port, the task slot, the checkpoints and the orchestrator are the real ones. `boot()` loads a fresh
 * service worker over the same storage, which is what a restart is.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ExecutionState } from '../agent/event/types';
import { stubChrome } from '../agent/__tests__/fakes';

vi.mock('webextension-polyfill', () => ({}));
vi.mock('@extension/i18n', () => ({ t: (key: string) => key }));

type Listener = (...args: never[]) => unknown;
interface Agent {
  task: string;
  taskId: string;
  runs: number;
  running: boolean;
  answers: string[];
  context: Record<string, unknown> & { stopped: boolean; paused: boolean; interruption: string | null };
  finish: (answer?: string) => void;
  ask: (question: string) => void;
  /** Ends by itself, saved, the way an expired answer deadline does. */
  giveUp: () => void;
  getCurrentTabId: () => number | null;
}

/** Survives a worker restart: IndexedDB, the agents ever made, and what the model calls were. */
const world = vi.hoisted(() => ({
  store: new Map<string, unknown>(),
  agents: [] as unknown[],
  toolCalls: [] as string[],
  parts: [] as Record<string, unknown>[],
  duringPlan: null as null | (() => void | Promise<void>),
  setupMs: 0,
  nextTab: 100,
  detached: [] as number[],
  kept: [] as string[],
}));
const agents = world.agents as Agent[];

vi.mock('../adapters/IndexedDBStorageProvider', () => ({
  IndexedDBStorageProvider: class {
    get = async (key: string) => (world.store.has(key) ? structuredClone(world.store.get(key)) : null);
    set = async (key: string, value: unknown) => void world.store.set(key, structuredClone(value));
    remove = async (key: string) => void world.store.delete(key);
    prune = async () => {};
  },
}));

vi.mock('@extension/storage', async importOriginal => ({
  ...(await importOriginal<Record<string, unknown>>()),
  generalSettingsStore: { getSettings: async () => ({ dataDisclosureAcceptedAt: 1, maxSteps: 20, maxParallelWorkers: 2 }) },
  llmProviderStore: {
    getAllProviders: async () => {
      await new Promise(resolve => setTimeout(resolve, world.setupMs));
      return { p: { type: 'openai' } };
    },
  },
  agentModelStore: { cleanupLegacyValidatorSettings: async () => {}, getAllAgentModels: async () => ({ navigator: { provider: 'p', modelName: 'm' } }) },
  chatHistoryStore: { getSession: async () => null, addMessage: async (chat: string, message: { content: string }) => void world.kept.push(`${chat}: ${message.content}`) },
}));

vi.mock('../dev-seed', () => ({ applyDevSeed: async () => {} }));
vi.mock('../services/analytics', () => ({ analytics: { init: async () => {}, updateSettings: async () => {} } }));
vi.mock('../browser/dom/service', () => ({ clearHighlightOverlays: async () => {} }));
vi.mock('../agent/helper', () => ({ createChatModel: () => ({}) }));
vi.mock('../core/tab-orchestrator/index', () => {
  const instance = { init: async () => {}, beginTask: async () => {}, resumeTask: async () => {}, onAgentEvent: async () => {}, updateActiveTab: async () => {} };
  return { TabOrchestrator: { getInstance: () => instance } };
});
vi.mock('../agent/agents/base', () => ({
  RATE_LIMIT_BUDGET_MS: 180_000,
  invokeLLM: async () => ({ content: 'combined' }),
  invokeTools: async ({ validators }: { validators: Record<string, unknown> }) => {
    const [name] = Object.keys(validators);
    world.toolCalls.push(name);
    if (name !== 'plan_parts') return { calls: [{ args: { verdicts: [] } }] };
    await world.duringPlan?.();
    return { calls: [{ args: { independent: true, confidence: 1, parts: world.parts } }] };
  },
}));

vi.mock('../browser/context', () => ({
  default: class {
    current: number | null = null;
    updateConfig() {}
    updateCurrentTabId = (id: number) => void (this.current = id);
    getCurrentTabId = () => this.current;
    getPageForTab = (id: number) => (this.current === id ? { markDetached: () => void world.detached.push(id), updateUrl() {} } : undefined);
    removeAttachedPage = (id: number) => void (this.current === id && (this.current = null));
    openTab = async () => ({ tabId: (this.current = world.nextTab++) });
    closeTab = async () => void (this.current = null);
    cleanup = async () => {
      await new Promise(resolve => setTimeout(resolve, 5));
      this.current = null;
    };
  },
}));

vi.mock('../agent/executor', () => ({
  Executor: class {
    runs = 0;
    running = false;
    answers: string[] = [];
    context: Agent['context'] = {
      stopped: false, paused: false, interruption: null, files: new Map(), pendingQuestion: null, waitingForHuman: false, finalAnswer: null,
      assertions: [], findings: [], visitedUrls: new Set(), promptState: null, messageManager: { cumulativeInputTokens: 0, cumulativeCachedTokens: 0 },
    };
    private listeners: ((event: unknown) => Promise<void>)[] = [];
    private outcome: string | null = null;
    constructor(readonly task: string, readonly taskId: string, private readonly browser: { getCurrentTabId: () => number | null }) {
      world.agents.push(this);
    }
    subscribeExecutionEvents = (listener: (event: unknown) => Promise<void>) => void this.listeners.push(listener);
    getContext = () => this.context;
    getCurrentTabId = () => this.browser.getCurrentTabId();
    emit = (state: string, details = '') =>
      Promise.all(this.listeners.map(listen => listen({ actor: 'system', state, data: { taskId: this.taskId, details }, timestamp: 0, type: 'execution' })));
    finish = (answer = 'the answer') => void (this.outcome = answer);
    giveUp = () => void (this.context.interruption = 'deadline', (this.context.stopped = true));
    ask = (question: string) => {
      this.context.pendingQuestion = { question };
      void this.emit('act.ask_human', question);
    };
    cancel = async () => void (this.context.stopped = true);
    interrupt = async (reason: string) => void (this.context.interruption = reason, (this.context.stopped = true));
    pause = async () => void (this.context.paused = true);
    resume = async () => void (this.context.paused = false);
    steer = (text: string) => void this.answers.push(text);
    setPendingAnswer = (text: string) => void this.answers.push(text);
    submitHumanResponse = async (text: string) => {
      this.context.pendingQuestion = null;
      this.answers.push(text);
    };
    reemitQuestion = () => {};
    cleanup = async () => (this.browser as unknown as { cleanup: () => Promise<void> }).cleanup();
    async execute() {
      this.runs++;
      const key = `agent:checkpoint:${this.taskId}`;
      const save = (status: string) => world.store.set(key, { taskId: this.taskId, task: this.task, status, tabId: this.getCurrentTabId() });
      await new Promise(resolve => setTimeout(resolve, 2));
      // As the real one: every run starts un-stopped, after its first reads.
      this.context.stopped = false;
      this.context.interruption = null;
      this.running = true;
      save('running');
      await this.emit('task.start');
      while (!this.context.stopped && this.outcome === null) await new Promise(resolve => setTimeout(resolve, 1));
      if (this.context.stopped && this.context.interruption) {
        save('paused');
        await this.emit('task.pause', this.context.interruption);
      } else if (this.context.stopped) {
        world.store.delete(key);
        await this.emit('task.cancel');
      } else {
        this.context.finalAnswer = this.outcome;
        await this.emit('task.ok', this.outcome ?? '');
        await new Promise(resolve => setTimeout(resolve, 5));
        world.store.delete(key);
      }
      this.running = false;
    }
  },
}));

// ── Chrome ───────────────────────────────────────────────────────────────────

const PANEL = 'chrome-extension://test-extension/side-panel/index.html';
let listeners: Record<string, Listener[]>;
let documents: number;
let openTabs: Set<number>;

function installChrome() {
  const base = stubChrome();
  const on = (name: string) => ({ addListener: (listener: Listener) => void (listeners[name] ??= []).push(listener), removeListener: () => {} });
  documents = 0;
  openTabs = new Set([1, 2]);
  Object.assign(base, {
    runtime: {
      id: 'test-extension',
      getURL: (path: string) => `chrome-extension://test-extension/${path}`,
      getContexts: async () => Array.from({ length: documents }),
      onMessage: on('message'), onConnect: on('connect'), onStartup: on('startup'), onInstalled: on('installed'),
    },
    offscreen: { Reason: {}, createDocument: async () => void documents++, closeDocument: async () => void documents-- },
    windows: { WINDOW_ID_NONE: -1, onFocusChanged: on('focus'), getLastFocused: () => {} },
    sidePanel: { setPanelBehavior: async () => {} },
    webNavigation: { onHistoryStateUpdated: on('history') },
    debugger: { onDetach: on('detach') },
    downloads: { onCreated: on('download'), onChanged: on('downloadChanged') },
    contextMenus: { onClicked: on('menu') },
    omnibox: { setDefaultSuggestion: () => {}, onInputChanged: on('input'), onInputEntered: on('enter') },
    tabs: {
      onRemoved: on('removed'),
      get: async (id: number) => {
        if (!openTabs.has(id)) throw new Error('No tab');
        return { id };
      },
      query: async () => [{ id: 2, active: true }],
    },
  });
}

const fire = (name: string, ...args: unknown[]) => listeners[name].map(listener => (listener as (...a: unknown[]) => unknown)(...args));

/** A new service worker: a fresh module graph over whatever storage holds. Agents of the old one died with it. */
async function boot() {
  listeners = {};
  vi.resetModules();
  await import('../index');
}

function connect(url = PANEL) {
  const events: { type?: string; state?: string; error?: string; data?: { details?: string } }[] = [];
  let receive: Listener = () => {};
  let drop = () => {};
  const port = {
    name: 'side-panel-connection',
    sender: { url, id: 'test-extension' },
    disconnected: false,
    postMessage: (event: never) => void events.push(structuredClone(event)),
    disconnect: () => void (port.disconnected = true),
    onMessage: { addListener: (listener: Listener) => void (receive = listener) },
    onDisconnect: { addListener: (listener: () => void) => void (drop = listener) },
  };
  fire('connect', port);
  const post = (message: Record<string, unknown>) => receive(message as never) as Promise<void>;
  return { port, events, post, close: () => drop(), states: () => events.map(event => event.state ?? event.type) };
}

const running = () => agents.filter(agent => agent.running);
const until = (check: () => void) => vi.waitFor(check, { timeout: 8_000, interval: 2 });
const oneRunning = () => until(() => expect(running()).toHaveLength(1));
const idle = () => until(() => expect([running().length, documents]).toEqual([0, 0]));
const quiet = () => new Promise(resolve => setTimeout(resolve, 60));
const newTask = { type: 'new_task', task: 'Read the page', taskId: 'chat', tabId: 1 };

vi.setConfig({ testTimeout: 20_000 });

beforeEach(async () => {
  world.store.clear();
  agents.length = 0;
  world.toolCalls.length = 0;
  world.duringPlan = null;
  world.setupMs = 0;
  world.detached.length = 0;
  world.kept.length = 0;
  world.parts = ['a', 'b'].map(id => ({ id, goal: `read ${id}`, site: `${id}.com`, mode: 'parallel-safe', dependsOn: [], successCriteria: 'read', steps: 5 }));
  installChrome();
  await boot();
});

afterEach(() => vi.unstubAllGlobals());

describe('one task at a time', () => {
  it('can still stop a follow-up sent the moment the answer arrives', async () => {
    const panel = connect();
    void panel.post(newTask);
    await oneRunning();
    agents[0].finish();
    await until(() => expect(panel.states()).toContain(ExecutionState.TASK_OK));
    void panel.post({ ...newTask, type: 'follow_up_task', task: 'And the next page' });
    await until(() => expect(agents.at(-1)).toMatchObject({ task: 'And the next page', running: true }));
    await quiet();
    // The first task's clean-up did not take the second one's tab or its keep-alive.
    expect(agents.at(-1)!.getCurrentTabId()).toBe(1);
    expect(documents).toBe(1);
    await panel.post({ type: 'cancel_task' });
    await idle();
    expect(panel.states().at(-1)).toBe(ExecutionState.TASK_CANCEL);
    expect(panel.states()).not.toContain('error');
  });

  it('does not start an agent the user stopped while it was being set up', async () => {
    world.setupMs = 30;
    const panel = connect();
    const started = panel.post(newTask);
    await panel.post({ type: 'cancel_task' });
    await started;
    expect(agents.filter(agent => agent.runs > 0)).toEqual([]);
    expect(panel.states()).toEqual(['success', ExecutionState.TASK_CANCEL]);
    await idle();
  });

  it('stops an agent whose stop arrived as it was starting', async () => {
    const panel = connect();
    void panel.post(newTask);
    await until(() => expect(agents[0]?.runs).toBe(1));
    await panel.post({ type: 'cancel_task' });
    await idle();
    expect(panel.states()).toContain(ExecutionState.TASK_CANCEL);
  });

  it('runs only the last of two tasks sent together', async () => {
    const panel = connect();
    void panel.post(newTask);
    void panel.post({ ...newTask, taskId: 'other', task: 'Second' });
    await oneRunning();
    await quiet();
    expect(running().map(agent => agent.task)).toEqual(['Second']);
    expect(agents.filter(agent => agent.runs > 0)).toHaveLength(1);
    running()[0].finish();
    await idle();
  });

  it('attaches the files sent with a message to the running agent', async () => {
    const panel = connect();
    void panel.post(newTask);
    await oneRunning();
    await panel.post({ type: 'steer_task', task: 'Use this one', files: [{ name: 'cv.pdf', type: '', data: 'AAAA' }] });
    expect(agents[0].answers).toEqual(['Use this one']);
    expect((agents[0].context.files as Map<string, unknown>).has('cv.pdf')).toBe(true);
    agents[0].finish();
    await idle();
  });

  it('starts paused when the pause came first', async () => {
    world.setupMs = 20;
    const panel = connect();
    void panel.post(newTask);
    await panel.post({ type: 'pause_task' });
    await oneRunning();
    expect(agents[0].context.paused).toBe(true);
    await panel.post({ type: 'resume_task' });
    expect(agents[0].context.paused).toBe(false);
    agents[0].finish();
    await idle();
  });
});

describe('two chats', () => {
  it('keeps the answer to a saved question away from the task another window started', async () => {
    const first = connect();
    void first.post(newTask);
    await oneRunning();
    agents[0].giveUp();
    await idle();
    const second = connect();
    void second.post({ ...newTask, taskId: 'other', task: 'Second' });
    await oneRunning();
    await first.post({ type: 'human_response', taskId: 'chat', tabId: 1, response: 'my answer' });
    expect(running()[0].task).toBe('Second');
    expect(running()[0].answers).toEqual([]);
    expect(first.events.some(event => event.type === 'error')).toBe(true);
    expect(first.states().at(-1)).toBe('task_resumable');
    running()[0].finish();
    await until(() => expect(second.states()).toContain(ExecutionState.TASK_OK));
    expect(second.states()).not.toContain(ExecutionState.TASK_CANCEL);
    await idle();
  });

  it('stops the task of a chat that is deleted, and no other', async () => {
    const panel = connect();
    void panel.post(newTask);
    await oneRunning();
    await panel.post({ type: 'discard_saved_task', taskId: 'an old chat' });
    expect(running()).toHaveLength(1);
    await panel.post({ type: 'discard_saved_task', taskId: 'chat' });
    await idle();
    expect(world.store.has('agent:checkpoint:chat')).toBe(false);
  });

  it('keeps an answer that arrives after the panel closed', async () => {
    const panel = connect();
    void panel.post(newTask);
    await oneRunning();
    const agent = agents[0] as unknown as { emit: (state: string, details: string) => Promise<unknown> };
    panel.close();
    // The page was still being scrolled to the answer when the panel went.
    await agent.emit('task.ok', 'the answer');
    expect(world.kept).toEqual(['chat: the answer']);
    await idle();
  });
});

describe('a task an interruption saved', () => {
  it('goes on when the user presses Resume, in the tab they are on when its own was closed', async () => {
    const panel = connect();
    void panel.post(newTask);
    await oneRunning();
    openTabs.delete(1);
    fire('removed', 1);
    await idle();
    expect(panel.states().at(-1)).toBe(ExecutionState.TASK_PAUSE);
    void panel.post({ type: 'resume_task' });
    await oneRunning();
    expect(agents.at(-1)).toMatchObject({ taskId: 'chat', task: 'Read the page' });
    expect(agents.at(-1)!.getCurrentTabId()).toBe(2);
    expect(panel.states()).not.toContain('error');
    agents.at(-1)!.finish();
    await idle();
  });

  it('takes a message typed while it is paused, and stops without an error', async () => {
    const panel = connect();
    void panel.post(newTask);
    await oneRunning();
    agents[0].giveUp();
    await idle();
    void panel.post({ type: 'steer_task', task: 'Use the second one' });
    await oneRunning();
    expect(agents.at(-1)!.answers).toEqual(['Use the second one']);
    agents.at(-1)!.giveUp();
    await idle();
    await panel.post({ type: 'cancel_task' });
    expect(panel.states()).not.toContain('error');
  });

  it('is saved, not lost, when the panel closes before the agent has begun', async () => {
    world.setupMs = 20;
    const panel = connect();
    void panel.post(newTask);
    panel.close();
    await quiet();
    await idle();
    const again = connect();
    await again.post({ type: 'reattach', taskId: 'chat' });
    expect(again.events).toMatchObject([{ type: 'task_resumable', taskId: 'chat', status: 'paused' }]);
  });
});

describe('a service worker that died mid-task', () => {
  async function dieWhileRunning() {
    const panel = connect();
    void panel.post(newTask);
    await oneRunning();
    // The old worker's agent is gone with it; its checkpoint and the keep-alive document are not.
    agents[0].running = false;
    expect(documents).toBe(1);
    await boot();
  }

  it('closes the keep-alive document the dead worker left', async () => {
    await dieWhileRunning();
    await until(() => expect(documents).toBe(0));
  });

  it('picks the task up once, however often the panel reattaches', async () => {
    await dieWhileRunning();
    const panel = connect();
    void panel.post({ type: 'reattach', taskId: 'chat' });
    void panel.post({ type: 'reattach', taskId: 'chat' });
    await oneRunning();
    await quiet();
    expect(agents).toHaveLength(2);
    expect(running()).toHaveLength(1);
    expect(documents).toBe(1);
    agents[1].finish();
    await until(() => expect(panel.states()).toContain(ExecutionState.TASK_OK));
  });

  it('offers a task an earlier browser session left running, and does not start it', async () => {
    await dieWhileRunning();
    await chrome.storage.session.remove('webgenie_active_task');
    const panel = connect();
    await panel.post({ type: 'reattach', taskId: 'chat' });
    expect(panel.events).toMatchObject([{ type: 'task_resumable', taskId: 'chat' }]);
    expect(running()).toHaveLength(0);
  });
});

describe('Auto', () => {
  it('runs a plain one-clause task without asking whether it splits', async () => {
    const panel = connect();
    void panel.post({ ...newTask, mode: 'auto', task: 'Put the blue mug in the basket' });
    await oneRunning();
    expect(world.toolCalls).toEqual([]);
    expect(agents[0]).toMatchObject({ taskId: 'chat', task: 'Put the blue mug in the basket' });
    expect(world.store.has('agent:checkpoint:chat')).toBe(true);
    agents[0].finish();
    await until(() => expect(panel.states()).toEqual([ExecutionState.TASK_START, ExecutionState.TASK_OK]));
    await idle();
  });

  it('still asks for the same task in Parallel, and for a doubtful one in Auto', async () => {
    world.parts = world.parts.slice(0, 1);
    const panel = connect();
    void panel.post({ ...newTask, mode: 'swarm', task: 'Put the blue mug in the basket' });
    await oneRunning();
    expect(world.toolCalls).toEqual(['plan_parts']);
    void panel.post({ ...newTask, mode: 'auto', task: 'Put the blue mug and the red cup in the basket' });
    await until(() => expect(world.toolCalls).toEqual(['plan_parts', 'plan_parts']));
    await oneRunning();
    running()[0].finish();
    await idle();
  });

  it('scrubs a password in the task from records made before an agent exists', async () => {
    const { redactSecrets } = await import('../trace');
    let seen = '';
    world.duringPlan = () => void (seen = redactSecrets('Hunter-22'));
    world.parts = world.parts.slice(0, 1);
    const panel = connect();
    void panel.post({ ...newTask, mode: 'auto', task: 'Log in to a.com, password Hunter-22' });
    await oneRunning();
    expect(seen).toBe('[redacted]');
    agents[0].finish();
    await idle();
  });
});

describe('a split run', () => {
  const split = { ...newTask, mode: 'swarm', task: 'Read a.com and b.com' };
  const twoRunning = () => until(() => expect(running()).toHaveLength(2));
  const part = (id: string) => running().find(agent => agent.taskId.startsWith(`chat:${id}`))!;

  it('keeps a task with a file attached with the one agent that gets the file, and says so', async () => {
    const panel = connect();
    void panel.post({ ...split, files: [{ name: 'cv.pdf', type: 'application/pdf', data: 'AAAA' }] });
    await oneRunning();
    expect(agents[0].taskId).toBe('chat');
    expect(panel.states()).toContain('swarm_note');
    await panel.post({ type: 'cancel_task' });
    await idle();
  });

  it('shows the parts again to a panel that comes back', async () => {
    const panel = connect();
    void panel.post(split);
    await twoRunning();
    await panel.post({ type: 'reattach', taskId: 'other chat' });
    const before = panel.states().filter(state => state === 'swarm_plan').length;
    await panel.post({ type: 'reattach', taskId: 'chat' });
    expect(panel.states().filter(state => state === 'swarm_plan')).toHaveLength(before + 1);
    await panel.post({ type: 'cancel_task' });
    await idle();
  });

  it('leaves nothing behind once its answer is given', async () => {
    const panel = connect();
    void panel.post(split);
    await twoRunning();
    await chrome.storage.session.set({ 'chat:a': 'transcript', 'chat:a:wm': 'memory' });
    for (const agent of running()) agent.finish();
    await until(() => expect(panel.states()).toContain(ExecutionState.TASK_OK));
    await idle();
    // The next run in this chat has parts with the same ids; they must not read this one's conversation.
    expect(await chrome.storage.session.get(null)).toEqual({});
    expect([...world.store.keys()]).toEqual([]);
  });

  it('is stopped by the debugger banner, saved, and finished after Resume without repeating a finished part', async () => {
    const panel = connect();
    void panel.post(split);
    await twoRunning();
    part('a').finish('answer a');
    await until(() => expect(running()).toHaveLength(1));
    const tabId = part('b').getCurrentTabId();
    fire('detach', { tabId }, 'canceled_by_user');
    // The part's own browser holds the page whose session died, not the shared one.
    expect(world.detached).toEqual([tabId]);
    await idle();
    expect(panel.states().at(-1)).toBe(ExecutionState.TASK_PAUSE);
    void panel.post({ type: 'resume_task' });
    await oneRunning();
    expect(running()[0].taskId).toBe('chat:b:a2');
    running()[0].finish('answer b');
    await until(() => expect(panel.states()).toContain(ExecutionState.TASK_OK));
    expect(agents.filter(agent => agent.taskId.startsWith('chat:a'))).toHaveLength(1);
    await idle();
  });

  it('goes on after the service worker died in its first part', async () => {
    const first = connect();
    void first.post(split);
    await twoRunning();
    for (const agent of agents) agent.running = false;
    await boot();
    const panel = connect();
    void panel.post({ type: 'reattach', taskId: 'chat' });
    await twoRunning();
    for (const agent of running()) agent.finish();
    await until(() => expect(panel.states()).toContain(ExecutionState.TASK_OK));
  });

  it('gives the message typed to resume it to the parts that go on, files included', async () => {
    const panel = connect();
    void panel.post(split);
    await twoRunning();
    part('a').finish('answer a');
    await until(() => expect(running()).toHaveLength(1));
    panel.close();
    await idle();
    const again = connect();
    const files = [{ name: 'cv.pdf', type: 'application/pdf', data: 'AAAA' }];
    void again.post({ type: 'human_response', taskId: 'chat', tabId: 1, response: 'Only hardbacks', files });
    await oneRunning();
    expect(running()[0].answers).toEqual(['Only hardbacks']);
    expect([...(running()[0].context.files as Map<string, unknown>).keys()]).toEqual(['cv.pdf']);
    running()[0].finish('answer b');
    await until(() => expect(again.states()).toContain(ExecutionState.TASK_OK));
    await idle();
  });

  it('gives a message sent while it runs to a part that starts later, with its files', async () => {
    const panel = connect();
    void panel.post(split);
    await twoRunning();
    const old = part('b');
    await panel.post({ type: 'steer_task', task: 'Only hardbacks', files: [{ name: 'cv.pdf', type: '', data: 'AAAA' }] });
    expect(old.answers).toEqual(['Only hardbacks']);
    expect((old.context.files as Map<string, unknown>).has('cv.pdf')).toBe(true);
    fire('removed', old.getCurrentTabId());
    await until(() => expect(part('b')?.taskId).toBe('chat:b:a2'));
    expect(part('b').answers).toEqual(['Only hardbacks']);
    await panel.post({ type: 'cancel_task' });
    await idle();
  });

  it('is over when the user stops it', async () => {
    const panel = connect();
    void panel.post(split);
    await twoRunning();
    await panel.post({ type: 'cancel_task' });
    await idle();
    expect(panel.states()).toContain(ExecutionState.TASK_CANCEL);
    await until(() => expect([...world.store.keys()]).toEqual([]));
  });

  it('shows the next question when the part that asked first has given up', async () => {
    const panel = connect();
    void panel.post(split);
    await twoRunning();
    part('a').ask('Which a?');
    part('b').ask('Which b?');
    const asked = () => panel.events.filter(event => event.state === ExecutionState.ACT_ASK_HUMAN).map(event => event.data?.details);
    expect(asked()).toEqual(['part_part · a.com: Which a?']);
    part('a').giveUp();
    await until(() => expect(asked()).toEqual(['part_part · a.com: Which a?', 'part_part · b.com: Which b?']));
    const b = part('b');
    await panel.post({ type: 'human_response', response: 'the first' });
    expect(b.answers).toEqual(['the first']);
    await panel.post({ type: 'cancel_task' });
    await idle();
  });

  it('lets the other parts finish, then pauses, when a part waited too long for an answer', async () => {
    const panel = connect();
    void panel.post(split);
    await twoRunning();
    part('a').giveUp();
    await until(() => expect(running()).toHaveLength(1));
    part('b').finish();
    await idle();
    expect(agents).toHaveLength(2); // part a was not started again to ask the same question
    expect(panel.states()).toContain(ExecutionState.TASK_PAUSE);
    void panel.post({ type: 'resume_saved_task', taskId: 'chat', tabId: 1 });
    await oneRunning();
    expect(agents.at(-1)!.taskId).toMatch(/^chat:a/);
    await panel.post({ type: 'cancel_task' });
    await idle();
  });

  it('starts a part again when the user closes its tab, paused if the run is', async () => {
    const panel = connect();
    void panel.post(split);
    await twoRunning();
    const old = part('b');
    await panel.post({ type: 'pause_task' });
    fire('removed', old.getCurrentTabId());
    await until(() => expect(old.running).toBe(false));
    await twoRunning();
    expect(part('b')).toMatchObject({ taskId: 'chat:b:a2', context: { paused: true } });
    await panel.post({ type: 'cancel_task' });
    await idle();
  });
});

it('lets go of the conversations of the oldest chats, so session storage does not fill up', async () => {
  const chats = Array.from({ length: 30 }, (_, i) => `chat ${i}`);
  await chrome.storage.session.set({ webgenie_transcripts: chats, 'chat 0': 'kept', 'chat 29': 'oldest', 'chat 29:wm': 'oldest' });
  const panel = connect();
  void panel.post(newTask);
  await oneRunning();
  agents[0].finish();
  await idle();
  const left = await chrome.storage.session.get(['chat 0', 'chat 29', 'chat 29:wm']);
  expect(left).toEqual({ 'chat 0': 'kept' });
});

describe('the port', () => {
  it('refuses every sender but the side panel', () => {
    const page = connect('chrome-extension://test-extension/options/index.html');
    expect(page.port.disconnected).toBe(true);
  });

  it('keeps a task with the panel that started it when another window opens and closes its own', async () => {
    const first = connect();
    void first.post(newTask);
    await oneRunning();
    const second = connect();
    await second.post({ type: 'reattach', taskId: 'other chat' });
    second.close();
    expect(running()).toHaveLength(1);
    agents[0].finish();
    await idle();
    expect(first.states()).toContain(ExecutionState.TASK_OK);
    expect(second.states()).not.toContain(ExecutionState.TASK_OK);
  });

  it('leaves the task with its panel when another window opens the same chat, and hands it over when that panel closes', async () => {
    const first = connect();
    void first.post(newTask);
    await oneRunning();
    const second = connect();
    await second.post({ type: 'reattach', taskId: 'chat' });
    second.close();
    expect(running()).toHaveLength(1);
    const third = connect();
    await third.post({ type: 'reattach', taskId: 'chat' });
    first.close();
    expect(running()).toHaveLength(1);
    agents[0].finish();
    await idle();
    expect(first.states()).not.toContain(ExecutionState.TASK_OK);
    expect(third.states()).toContain(ExecutionState.TASK_OK);
  });

  it('brings the controls back when a panel returns to the chat whose task runs or is paused', async () => {
    const panel = connect();
    void panel.post(newTask);
    await oneRunning();
    await panel.post({ type: 'reattach', taskId: 'other chat' });
    await panel.post({ type: 'reattach', taskId: 'chat' });
    expect(panel.states()).toContain(ExecutionState.TASK_RESUME);
    await panel.post({ type: 'pause_task' });
    await panel.post({ type: 'reattach', taskId: 'chat' });
    expect(panel.events.at(-1)).toMatchObject({ state: ExecutionState.TASK_PAUSE, data: { taskId: 'chat' } });
    await panel.post({ type: 'cancel_task' });
    await idle();
  });

  it('says where the task runs to a second window on the same chat, moves it there when asked, and says when it ends', async () => {
    const elsewhere = (panel: ReturnType<typeof connect>) => panel.events.filter(event => event.type === 'task_elsewhere');
    const first = connect();
    void first.post(newTask);
    await oneRunning();
    const second = connect();
    await second.post({ type: 'reattach', taskId: 'chat' });
    expect(elsewhere(second)).toHaveLength(1);
    expect(second.states()).not.toContain(ExecutionState.TASK_RESUME);
    await second.post({ type: 'reattach', taskId: 'chat', take: true });
    expect(second.states()).toContain(ExecutionState.TASK_RESUME);
    expect(elsewhere(first)).toHaveLength(1);
    expect(running()).toHaveLength(1);
    agents[0].finish();
    await idle();
    expect(second.states()).toContain(ExecutionState.TASK_OK);
    expect(first.states()).not.toContain(ExecutionState.TASK_CANCEL);
    expect(elsewhere(first).at(-1)).toMatchObject({ over: true });
  });

  it('does not give the task to a panel that left its chat', async () => {
    const first = connect();
    void first.post(newTask);
    await oneRunning();
    const second = connect();
    await second.post({ type: 'reattach', taskId: 'chat' });
    await second.post({ type: 'leave_chat' });
    first.close();
    await idle();
    expect(second.states()).not.toContain(ExecutionState.TASK_RESUME);
  });

  it('tells the first panel its task ended when another window starts one', async () => {
    const first = connect();
    void first.post(newTask);
    await oneRunning();
    const second = connect();
    void second.post({ ...newTask, taskId: 'second chat' });
    await until(() => expect(agents).toHaveLength(2));
    await oneRunning();
    expect(first.states()).toContain(ExecutionState.TASK_CANCEL);
    agents[1].finish();
    await idle();
    expect(second.states()).toContain(ExecutionState.TASK_OK);
  });

  it('does not reject when a command fails after the panel is gone', async () => {
    const panel = connect();
    panel.close();
    panel.port.postMessage = () => {
      throw new Error('Attempting to use a disconnected port object');
    };
    await expect(panel.post({ type: 'nohighlight' })).resolves.toBeUndefined();
  });
});
