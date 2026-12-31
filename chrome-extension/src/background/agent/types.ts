import { redactSecrets } from '../trace';
import type BrowserContext from '../browser/context';
import type { BrowserState } from '../browser/views';
import { DEFAULT_INCLUDE_ATTRIBUTES } from '../browser/dom/views';
import type { DOMHistoryElement } from '../browser/dom/history/view';
import type MessageManager from './messages/service';
import type { EventManager } from './event/manager';
import { type Actors, type ExecutionState, AgentEvent } from './event/types';
import { AgentStepHistory } from './history';
import { TaskArchive, TaskLedger } from './memory';
import type { RouteStep } from './memory';
import type { RunTree } from 'langsmith';
import type { Callbacks } from '@langchain/core/callbacks/manager';
import type {
  BrowserObservation,
  ExecutionStatus,
  Retryability,
  TargetFingerprint,
  ValidationEvidence,
  ValidationStatus,
} from './validation/types';
import type {
  BlockedState,
  NextStepContract,
  PlannerRequirement,
  TaskBrief,
  ValidatedProgressRecord,
} from './contracts/types';
import { isHandoffQuestion, type UncommittedField } from './validation/service';
import type { TaskCheckpointStore } from './contracts/checkpoint';
import type { TraceStore } from './contracts/trace';

export interface AgentOptions {
  maxSteps: number;
  maxActionsPerStep: number;
  maxFailures: number;
  /** Stalls (the same actions on an unchanged page) a task may make before the loop gives up on the route. */
  maxStalls: number;
  retryDelay: number;
  maxInputTokens: number;
  maxErrorLength: number;
  useVision: boolean;
  useVisionForPlanner: boolean;
  includeAttributes: string[];
  planningInterval: number;
  logDOMSnapshot: boolean; // log full DOM sent to LLM each step (dev option)
  /** Record every model call's last message (the page state as sent) and its tool calls in full, as `session` traces. */
  captureSessions: boolean;
  /** Registers the manage_* tools (bookmarks, history, downloads, browsing data, extensions...); off unless the user turns them on. */
  enableBrowserDataTools: boolean;
  /** How often the prompts tell the agent to ask the user to choose between options (settings: askLevel). */
  askLevel: 'more' | 'balanced' | 'less';
  /** How full the final answer is (settings: answerDetail). */
  answerDetail: 'brief' | 'standard' | 'detailed';
  /** How much the agent checks before answering (settings: thoroughness); also sets the candidates a comparison needs. */
  thoroughness: 'quick' | 'thorough' | 'exhaustive';
  /** Remember durable facts the user states about themselves, across chats (settings: personalMemory). */
  personalMemory: boolean;
  /** Registers eval_js, sniff_api, fetch_json, download and read_file; off unless the user turns them on. */
  enableAdvancedTools: boolean;
  /** Accept the navigator's done without the planner's check when the evidence is complete (validation/done-evidence.ts). */
  acceptEvidencedDone: boolean;
  /** How many kinds of route must have come back empty before an answer of absence is accepted; below 2 turns the check off. */
  absenceRouteKinds: number;
  /** Tell the planner which pending requirements the current page offers no control for (validation/done-evidence.ts). */
  reportMissingControls: boolean;
  /** Research mode: read many sources, keep each finding with its quote and address, write a cited answer; read only. */
  research: boolean;
  /** Research mode: how many independent sites a worker's findings must come from before it may finish. */
  researchSources: number;
}

export const DEFAULT_AGENT_OPTIONS: AgentOptions = {
  maxSteps: 50,
  maxActionsPerStep: 5,
  maxFailures: 3,
  maxStalls: 6,
  retryDelay: 10,
  maxInputTokens: 128000,
  maxErrorLength: 400,
  useVision: false,
  useVisionForPlanner: true,
  includeAttributes: DEFAULT_INCLUDE_ATTRIBUTES,
  planningInterval: 5,
  logDOMSnapshot: false,
  captureSessions: false,
  enableBrowserDataTools: true,
  askLevel: 'balanced',
  answerDetail: 'detailed',
  thoroughness: 'thorough',
  personalMemory: true,
  enableAdvancedTools: true,
  acceptEvidencedDone: false,
  absenceRouteKinds: 2,
  research: false,
  researchSources: 2,
  reportMissingControls: false,
};

/** One part of the task on the agent's to-do list. */
export interface TodoItem {
  text: string;
  done: boolean;
}

/** A claim the agent means to report, with the page text it rests on and whether that page showed it. */
export interface Assertion {
  claim: string;
  evidence: string;
  url: string;
  passed: boolean;
}

/** The to-do list as one compact block: a numbered line per part, done marked with x. */
export function renderTodos(todos: TodoItem[]): string {
  return todos.map((item, index) => `${index + 1}. [${item.done ? 'x' : ' '}] ${item.text}`).join('\n');
}

export class AgentContext {
  controller: AbortController;
  taskId: string;
  browserContext: BrowserContext;
  messageManager: MessageManager;
  eventManager: EventManager;
  options: AgentOptions;
  paused: boolean;
  stopped: boolean;
  consecutiveFailures: number;
  nSteps: number;
  stepInfo: AgentStepInfo | null;
  actionResults: ActionResult[];
  history: AgentStepHistory;
  finalAnswer: string | null;
  waitingForHuman: boolean;
  humanQuestion: string | null;
  lastGoal?: string;
  lastMacroObjective?: string; // macro_objective from last planner step
  activeObservation?: BrowserObservation;
  /** The last question to the user, so their answer can be read as a decision; `commitKey` marks a system confirmation. */
  pendingQuestion: { type: string; question: string; details?: string; commitKey?: string } | null;
  /**
   * The agent's own last question the user answered yes to ("Should I send it?"): that yes covers the action it named.
   * A hand-off (a CAPTCHA, a sign-in) names none, so its "Proceed" is never kept (nor copied into `yesPending`).
   */
  get approvedQuestion(): string | null {
    return this.approved;
  }
  set approvedQuestion(question: string | null) {
    this.approved = question && isHandoffQuestion(question) ? null : question;
  }
  private approved: string | null = null;
  /** The confirmation the user answered with an instruction instead of a yes or no: it must be asked again before done. */
  reconfirm: { question: string; answer: string; rewrites: number } | null = null;
  /** The agent's own question the user just said yes to, until the action it asked about is done (checked once at done). */
  yesPending: string | null = null;
  /** Why the task was stopped from outside without finishing (side panel or tab closed, no answer); it stays resumable. */
  interruption: string | null = null;
  /** The commit the user just approved; used by the next matching action only. */
  approvedCommitKey: string | null = null;
  /** Commits the user declined in this task; they are refused without asking again. */
  declinedCommitKeys = new Set<string>();
  /** Page-blind decisions on whether the user's request asks for an action (entering personal data, opening an address). */
  intentDecisions = new Map<string, boolean>();
  /** Intent checks already refused once; the second time the question goes to the user instead of refusing again. */
  intentRefusals = new Set<string>();
  /** Pages this task has been on (host and path), so going back to one needs no check. */
  visitedUrls = new Set<string>();
  /** Addresses a search service returned this task: they may be opened like links on a page (path and exact forms). */
  offeredUrls = new Set<string>();
  /** Passwords from the user's answers by placeholder, with the host they were given on; never sent to a model. */
  secrets = new Map<string, { value: string; host: string }>();
  /** Scroll actions in a row; a long run gets a note pointing back to the element list. */
  scrollRun = 0;
  /** The user has been told that a backup model took over; said once a task, not once a role. */
  toldOfBackup = false;
  /** Page scrolls in a row that revealed no new element; from six on, page scrolls are refused until another action. */
  emptyScrolls = 0;
  /** Text typed into each field this task (frame key and backend node id), to catch replacing a value the user gave. */
  typedValues = new Map<string, string>();
  /** Fields whose value was sent with Enter: the next value typed there is a new entry, not a slip over the old one. */
  sentFields = new Set<string>();
  /** Overwrites of a field this task filled that were refused once (field key and new text); a repeat goes through. */
  overwriteChecked = new Set<string>();
  /** Responses in a row that typed one field each; stays at 2 or more once the model has been told. */
  singleFills = 0;
  /** Text typed into a suggestion field that the site has not taken yet (no suggestion chosen, no parameter gained). */
  uncommittedField: UncommittedField | null = null;
  /** Refusals by action (name and arguments, memory aside): a model that repeats a refused action gets told plainly. */
  refusedActions = new Map<string, number>();
  /** Executed actions by name, page address before it and arguments: a model repeating one gets told from the third time. */
  actionRepeats = new Map<string, number>();
  /**
   * The same move counted by what it does — the element's role and name, the path template, the sorted words of a
   * text — rather than by the arguments it was written with. An index changes on every page read, so the exact-args
   * key caught 17 repeats where this one sees 1,682.
   */
  actionSignatures = new Map<string, number>();
  /** Index and target pairs already refused once as a mismatch: the same call again is a deliberate one and goes through. */
  targetMismatchShown = new Set<string>();
  /**
   * A guard refused an action this step, so the plan's route is blocked and the planner must hear about it now.
   * Without this a refusal only raised the unvalidated count, which replans on the second one: the navigator spent
   * a whole step retrying a route the harness had already closed.
   */
  guardRefused = false;
  /** The last executed actions as the loop detector reads them (element role and name, path template, sorted words). */
  recentActions: string[] = [];
  /** The last click, selection or typing that was executed, by action and the control's name: what a finish can be checked against. */
  lastAct: { name: string; label: string } | null = null;
  /** Presses on an "Add to cart" button in this task: more than one may have put the item in the cart twice. */
  cartPresses = 0;
  /** The page (address without its query) of the last "Add to cart" press, null once a second press there was refused. */
  cartPressedOn: string | null = null;
  /** Elements find_in_page named, by index: the list in the prompt may have left them out. */
  foundNodes = new Map<number, number | undefined>();
  /** What the other "Add to cart" buttons of that page were for. */
  cartOthers = new Set<string>();
  /** How many times in a row the page was read by script (eval_js), with nothing done on it in between. */
  scriptReads = 0;
  /** Executed actions in a row that changed nothing on the page. */
  stagnantActions = 0;
  /** The action that just failed and why, so an identical retry looks at the current page first. */
  lastFailedAction: { key: string; reason: string } | null = null;
  /** Actions that failed this task, by action and target, with how often they failed the same way; a third is refused. */
  failedActions = new Map<string, { times: number; reason: string }>();
  /** Addresses opened with go_to_url this task and how often; a fourth open of one is refused. */
  openedAddresses = new Map<string, number>();
  /** "address<from" of every address opened by hand: back to a list from another item is no loop. */
  openedFrom = new Set<string>();
  /** Entries of a list in the task that every value typed since the last other action comes from, and those values. */
  entryCandidates: { entries: Array<{ index: number; text: string }>; values: string[]; url: string } | null = null;
  /** List entries already typed in full on a page (entry text → that page's address); each entry is usually typed once. */
  usedEntries = new Map<string, string>();
  /** The date and start page shown in the cacheable prefix, rendered once a task. */
  runStamp: { url: string | null; text: string } | null = null;
  /** The tab's address when the current task began; relative instructions ("the next page") refer to it. */
  taskStartUrl: string | null = null;
  /** Labels of the last drag's source and target, to refuse repeating a drag that already happened. */
  lastDragKey: string | null = null;
  /** Completions refused this task because the answer quoted an action result; capped so a refusal never loops. */
  echoRejections = 0;
  /** The task's constraints as the latest plan listed them. */
  requirements: PlannerRequirement[] = [];
  /** The task brief from the first plan, written once per task. */
  brief: (TaskBrief & { seeded?: boolean }) | null = null;
  /** How many messages the user had sent since the task began when the requirement list was last written. */
  requirementsSaid = 0;
  /** The latest plan's next steps. */
  planOutline: string[] = [];
  /** Completions refused this task because a requirement was still pending; capped at two. */
  requirementRefusals = 0;
  /** Requirements a later plan moved from applied back to pending; each may be reopened once. */
  requirementReopens: Set<string> = new Set();
  /** A go_back off a page showing applied requirements was refused once; the same go_back again goes through. */
  leavingAppliedChecked = false;
  /** An address typed in place of the control the plan named was refused once. */
  plannedClickRefused = false;
  /** How many filters, sorts or boxes this task has set: whether anything was filtered is what was done, not what is claimed. */
  filtersSet = 0;
  /** Typed addresses whose list was opened with its filters instead: once each, so typing it again drops them on purpose. */
  listsRestored = new Set<string>();
  /** Unused controls seen for a requirement still pending, by page (address without query) and requirement: the filter may be scrolled away by the end. */
  seenControls: Map<string, Map<string, string>> = new Map();
  /** The last sort chosen: its page, its label, what the sort button read before, and whether the button has read the label since. */
  sortChosen: { page: string; label: string; before: string; shown: boolean } | null = null;
  /** How often opening a result past an unused filter or sort was refused: once, and once more when the plan names that control. */
  unusedControlsRefused = 0;
  /** A search held back because the form stood on the opposite of what the task says ("Return" for one way). */
  oppositeChosenRefused = false;
  /** An answer reporting that the site blocked the agent was checked against the current page; once per task. */
  blockedAnswerChecked = false;
  /** What each dropdown was set to in this task, by page and dropdown. */
  dropdownChoices: Map<string, string> = new Map();
  /** Texts that appeared after an action of this task, and whether the last action brought one not among them. */
  textSeen: Set<string> = new Set();
  broughtNew = false;
  /** The page as it was read right after a click that seemed to do nothing: a later read that differs corrects that. */
  quietClick: string | null = null;
  /** The site refused the browser and the task was sent to another one: said to the check on addresses the model types. */
  sentElsewhere = false;
  /** How many more times done and claims are refused until the page is looked at: set when a give-up became a step. */
  lookFirst = 0;
  /** What stood on screen at each page read of this task, in lower case: the places the person watching has seen. */
  shownText = '';
  /**
   * One model call that fills what `extract` could not parse off the page, installed by the navigator: it takes the
   * caller's JSON Schema and the page text and returns whatever the model could read.
   */
  extractWithModel?: (schema: Record<string, unknown>, text: string) => Promise<unknown>;
  /** The last page read (read_page, find_in_page or extract) and the address it was read on. */
  pageRead: { url: string; text: string } | null = null;
  /** The last reply fetch_json read from the site, as the model was shown it: a finding or a claim may quote it. */
  jsonRead: { url: string; text: string } | null = null;
  /** The page read shown to the models this step; element indexes in their actions refer to it. */
  promptState?: BrowserState;
  /** The element indexes that read showed the models (a long page's list is cut to a window around the viewport). */
  promptIndexes?: Set<number>;
  currentContract?: NextStepContract | null;
  validatedProgress: ValidatedProgressRecord[];
  blockedState: BlockedState | null;
  checkpointStore?: TaskCheckpointStore;
  traceStore?: TraceStore;
  parentRun?: RunTree;
  traceCallbacks?: Callbacks;
  /** Finished tasks of this conversation, for follow-ups. */
  taskArchive = new TaskArchive();
  /** Where this task has been, what was refused and which pages were dead ends; written by the harness, not the model. */
  ledger = new TaskLedger();
  /** Where this task's successful actions happened, saved as a route once the planner confirms the task. */
  routeSteps: RouteStep[] = [];
  /** The saved route for this task's start page; undefined until read. */
  routeNote?: string;
  /** The saved playbook for this task's domain (SiteSkills); undefined until read. */
  siteSkillNote?: string;
  /** What the user told WebGenie about themselves in earlier chats (memory/global/personal.ts), read once per task. */
  personalNote?: string;
  /** Search addresses of this site the task passed through, with the query removed; kept as part of its skill. */
  searchUrls = new Set<string>();
  /** What the navigator kept with save_findings, oldest first; both agents see the newest every step. */
  findings: string[] = [];
  /** The agent's own scratchpad (task_notes' notes): what it tried and what to do next, kept apart from the task's output. */
  notes: string[] = [];
  /** Values the `calculate` tool collected under a list name, by label, so a count or ranking can span several pages. */
  calculations = new Map<string, Map<string, number>>();
  /** Whether this task has called `calculate` at all. */
  calculated = false;
  /** The parts of the task (task_notes' checklist), in order, so a task asking for several things answers all of them. */
  todos: TodoItem[] = [];
  /** Claims the agent backed with a quote from a page (the `assert` tool), and whether that page really showed it. */
  assertions: Assertion[] = [];
  /** Files the user attached in this conversation, by name, as base64; only upload_file reads them (never a prompt or storage). */
  files = new Map<string, { type: string; data: string }>();
  /** Downloads seen during the task, by download id, as both agents see them. */
  downloads = new Map<number, string>();
  /** The next page state carries a screenshot (the model asked for one, or the task is stuck); only with useVision. */
  screenshotWanted = false;
  /**
   * Steps that repeated what had already been done on an unchanged page. Kept apart from `consecutiveFailures`, which
   * counts only actions that executed and failed: a stall is a reason to re-plan, not a reason to end the task.
   */
  stalls = 0;

  constructor(
    taskId: string,
    browserContext: BrowserContext,
    messageManager: MessageManager,
    eventManager: EventManager,
    options: Partial<AgentOptions>,
  ) {
    this.controller = new AbortController();
    this.taskId = taskId;
    this.browserContext = browserContext;
    this.messageManager = messageManager;
    this.eventManager = eventManager;
    this.options = { ...DEFAULT_AGENT_OPTIONS, ...options };

    this.paused = false;
    this.stopped = false;
    this.nSteps = 0;
    this.consecutiveFailures = 0;
    this.stepInfo = null;
    this.actionResults = [];
    this.history = new AgentStepHistory();
    this.finalAnswer = null;
    this.waitingForHuman = false;
    this.humanQuestion = null;
    this.pendingQuestion = null;
    this.approvedQuestion = null;
    this.typedValues.clear();
    this.sentFields.clear();
    this.lastDragKey = null;
    this.echoRejections = 0;
    this.currentContract = null;
    this.validatedProgress = [];
    this.blockedState = null;
  }

  async emitEvent(actor: Actors, state: ExecutionState, eventDetails: string, screenshot?: string, extra?: { followUps?: string[] }) {
    const event = new AgentEvent(actor, state, {
      taskId: this.taskId,
      step: this.nSteps,
      maxSteps: this.options.maxSteps,
      // A password typed this task never reaches the side panel either, even inside an answer that repeats it.
      details: redactSecrets(eventDetails),
      ...(extra?.followUps?.length ? { followUps: extra.followUps.map(redactSecrets) } : {}),
      usage: {
        inputTokens: this.messageManager.cumulativeInputTokens,
        outputTokens: this.messageManager.cumulativeOutputTokens,
        cachedTokens: this.messageManager.cumulativeCachedTokens,
      },
    }, Date.now(), undefined, screenshot);
    await this.eventManager.emit(event);
  }

  async pause() {
    this.paused = true;
  }

  async resume() {
    this.paused = false;
  }

  async stop() {
    this.stopped = true;
    this.controller.abort();
  }
}

export class AgentStepInfo {
  stepNumber: number;
  maxSteps: number;

  constructor(params: { stepNumber: number; maxSteps: number }) {
    this.stepNumber = params.stepNumber;
    this.maxSteps = params.maxSteps;
  }
}

export class ActionResult {
  executed: boolean;
  executionStatus: ExecutionStatus;
  validated: ValidationStatus;
  evidence: ValidationEvidence[];
  retryability: Retryability;
  failureReason: string | null;
  observationId: string | null;
  targetFingerprint: TargetFingerprint | null;
  contractId: string | null;
  actionId: string | null;
  validationId: string | null;
  isDone: boolean;
  success: boolean;
  isWaitingForHuman: boolean;
  extractedContent: string | null;
  error: string | null;
  includeInMemory: boolean;
  interactedElement: DOMHistoryElement | null;

  constructor(params: Partial<ActionResult> = {}) {
    this.executed = params.executed ?? false;
    this.executionStatus = params.executionStatus ?? 'not_attempted';
    this.validated = params.validated ?? 'not_applicable';
    this.evidence = params.evidence ?? [];
    this.retryability = params.retryability ?? 'none';
    this.failureReason = params.failureReason ?? null;
    this.observationId = params.observationId ?? null;
    this.targetFingerprint = params.targetFingerprint ?? null;
    this.contractId = params.contractId ?? null;
    this.actionId = params.actionId ?? null;
    this.validationId = params.validationId ?? null;
    this.isDone = params.isDone ?? false;
    this.success = params.success ?? false;
    this.isWaitingForHuman = params.isWaitingForHuman ?? false;
    this.interactedElement = params.interactedElement ?? null;
    this.extractedContent = params.extractedContent ?? null;
    this.error = params.error ?? null;
    this.includeInMemory = params.includeInMemory ?? false;
  }
}

export class StepMetadata {
  stepStartTime: number;
  stepEndTime: number;
  inputTokens: number;
  stepNumber: number;

  constructor(stepStartTime: number, stepEndTime: number, inputTokens: number, stepNumber: number) {
    this.stepStartTime = stepStartTime;
    this.stepEndTime = stepEndTime;
    this.inputTokens = inputTokens;
    this.stepNumber = stepNumber;
  }

  /**
   * Calculate step duration in seconds
   */
  get durationSeconds(): number {
    return this.stepEndTime - this.stepStartTime;
  }
}

// Make AgentOutput generic with Zod schema
export interface AgentOutput<T = unknown> {
  /**
   * The unique identifier for the agent
   */
  id: string;

  /**
   * The result of the agent's step
   */
  result?: T;
  /**
   * The error that occurred during the agent's action
   */
  error?: string;
}
