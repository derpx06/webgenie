import type { BaseChatModel } from '@langchain/core/language_models/chat_models';
import { ActionResult, AgentContext, type AgentOptions, type AgentOutput } from './types';
import { HumanMessage } from '@langchain/core/messages';
import { t } from '@extension/i18n';
import { NavigatorAgent, NavigatorActionRegistry } from './agents/navigator';
import { PlannerAgent, type PlannerOutput } from './agents/planner';
import type { BackupModel, ToolMode } from './agents/base';
import { NavigatorPrompt } from './prompts/navigator';
import { PlannerPrompt } from './prompts/planner';
import { screenshotParts } from './prompts/base';
import { createLogger } from '@src/background/log';
import { credentialsInTask, record, redactSecrets, registerSecret, setTraceContext } from '@src/background/trace';
import { reportsRefusal, endsOnUnsubmittedChoice, unpressedApply, unopenedSections, endsOnOpenedPanel, endsOnBlockedPage, pricesOutsideTaskRange, datesOutsideTaskPeriod, sliderHint, absenceUnderexplored, claimedUnavailable, claimsUnactedSuccess, successContradictedByPage, missingRequirements, absenceUnread, answerGaps, doneEvidence, givesUpUnseen, type RequirementProblem, requirementProblems, userChanges, answerAnchors, requirementKey, unbackedValues, uncalculatedAnswer, notePageSeen, forgetPagesSeen, cartUnseen, cartLines, unopenedWays, controlFor, saysAbsent, skippedControls, plansControl, plansMove, untickedChoices, unsortedExtreme, siteLoadedElsewhere, linkNotOpened, answerLinks, partOfSlider, countAgainstAnswer, asksVisual } from './validation/done-evidence';
import { noteLinksSeen } from './validation/seen-links';
import MessageManager from './messages/service';
import { defangTags, splitUserTextAndAttachments } from './messages/utils';
import type BrowserContext from '../browser/context';
import { ActionBuilder } from './actions/builder';
import { applyTracingEnv } from './tracing-env';
import { EventManager } from './event/manager';
import { Actors, type EventCallback, EventType, ExecutionState } from './event/types';
import { RouteMemory, SiteSkills } from './memory';
import {
  ChatModelAuthError,
  ChatModelBadRequestError,
  ChatModelForbiddenError,
  ChatModelRateLimitError,
  ProviderUnreachableError,
  ChatModelPaymentRequiredError,
  ExtensionConflictError,
  RequestCancelledError,
  MaxStepsReachedError,
  MaxFailuresReachedError,
  isAbortedError,
  friendlyFailureKey,
} from './agents/errors';
import { URLNotAllowedError } from '../browser/views';
import { chatHistoryStore } from '@extension/storage/lib/chat';
import type { AgentStepHistory } from './history';
import type { GeneralSettingsConfig } from '@extension/storage';
import { analytics } from '../services/analytics';
import { Client, RunTree } from 'langsmith';
import { getLangchainCallbacks } from 'langsmith/langchain';
import {
  ExecutionRouter,
  GoalRepeats,
  Novelty,
  QUIET_STEPS,
  TaskCheckpointStore,
  TraceStore,
  getReplanDecision,
  type ReplanTrigger,
  isCheckpointResumable,
  shouldForceReplanAfterResume,
  type PlannerRequirement,
  type TaskCheckpoint,
  createFallbackContract,
} from './contracts';
import { ensureBrowserObservation, viewportText, visibleText } from './validation/observation';
import { addressKey, challengeOnPage, dispatchGuard, echoesActionResult, hostOf, inventedPersonalData, isApproval, isHandoffQuestion, isQualifiedYes, personalDataSources, isPageSideError, isStaleElementError, sameBrand, taskNamesSite } from './validation/service';
import type { ValidationStatus } from './validation/types';

const logger = createLogger('Executor');

function formatExecutionError(error: unknown): string {
  if (error instanceof MaxFailuresReachedError && error.cause) {
    const cause = error.cause instanceof Error ? error.cause.message : String(error.cause);
    return `${error.message}: ${cause}`;
  }
  return error instanceof Error ? error.message : String(error);
}

/**
 * Whether the step keys so far (actions plus the layout they ran on, oldest first) show the task going nowhere: the
 * newest key three times in the last six — in a row or alternating with something else — or the last four keys being
 * two keys taken in turn (x, y, x, y), which is a click/go_back cycle and would otherwise take six steps to see, or the
 * last six being three keys taken in turn (x, y, z, x, y, z), which the first rule never sees: z is only twice in six.
 */
export function stalledOn(keys: string[]): boolean {
  const last = keys[keys.length - 1];
  if (keys.slice(-6).filter(key => key === last).length >= 3) return true;
  return [2, 3].some(period => {
    if (keys.length < 2 * period) return false;
    const recent = keys.slice(-2 * period);
    return recent.slice(0, period).every((key, i) => key === recent[i + period]) && new Set(recent).size > 1;
  });
}

/**
 * What to tell the planner about each kind of problem an applied requirement's evidence can have. One send-back names
 * every problem requirement, grouped by problem, so the model still gets the advice specific to each.
 */
const REQUIREMENT_PROBLEM_NOTES: Record<RequirementProblem, (named: string) => string> = {
  stale: named => `the current page no longer shows the evidence recorded for these applied requirements: ${named}. Every applied filter or sort must still be in effect on the CURRENT page (the selected option, the checked control, the sort label or the URL parameter); a later go_back, reload or new search can remove it. Check the current page state: apply again what is missing, or mark it pending or not_available.`,
  'self-written': named => `the only evidence for these applied requirements is an address parameter you typed yourself: ${named}. A site ignores a parameter it does not know, or takes only a part of it. Look at the page: if it shows the filter as set (a chip, a ticked box, a label with the exact values), quote those words; if it does not, set it with the site's own filter.`,
  'search-only': named => `the evidence for these applied requirements is the search or its results, not a filter or sort the site applied: ${named}. Search text does not filter results. Set them all in one goal, section by section, with apply_filter ("Job type = Permanent; Pay = GS-12"), and record the selected option, chip, sort label or URL parameter as evidence; mark it not_available only when the site offers no such control.`,
  unevidenced: named => `these requirements are marked applied with no evidence: ${named}. An applied requirement needs the thing the page now shows because of it: a selected filter option, an active filter chip, the sort label, a changed result list or count, or the URL parameter. Look at the current page, quote it, and if it is not there apply the requirement again with the site's own control (a filter that needs Apply or Search is not applied until the results change).`,
  unquoted: named => `the evidence for these applied requirements is a description, not anything the current page shows: ${named}. Quote the page's own words that show each one applied (the selected option, the checked box, the active filter chip, the sort label) or the address parameter. A requirement met by reading the results instead of by the site's filter is not applied: use the filter the site offers, or mark it not_available with the reason.`,
  inexact: named => `the evidence for these applied requirements does not show what was applied exactly: ${named}. A range must be evidenced by the bound values the control or the address now holds (the numbers themselves, as the page writes them), a value the task names (a ZIP code, a year, a price) by that value in the control or the address, never a nearby city or a rounded figure, and a "cheapest/newest/highest" requirement by the sort control or sort parameter in effect. Check the current page, apply the exact bounds or the sort, and record what it shows; mark it not_available only when the site offers no such control.`,
};

function requirementProblemNote(problems: { item: PlannerRequirement; problem: RequirementProblem }[]): string {
  const parts = (Object.keys(REQUIREMENT_PROBLEM_NOTES) as RequirementProblem[]).flatMap(kind => {
    const named = problems
      .filter(entry => entry.problem === kind)
      .map(entry => `${entry.item.requirement} (${entry.item.evidence || 'no evidence'})`)
      .join('; ');
    return named ? [REQUIREMENT_PROBLEM_NOTES[kind](named)] : [];
  });
  return `Not done: ${parts.join(' ')}`;
}

/** Why a plan is made again when the last one did not work: these get a planner that thinks longer. */
const IN_TROUBLE = new Set<ReplanTrigger | 'none'>(['completion_refused', 'navigator_error', 'validation', 'progress_stall']);

/** One navigator step as the loop sees it: completion claimed, no usable action, and the last validation outcome. */
interface NavigatorStep {
  done: boolean;
  errored: boolean;
  outcome: ValidationStatus | null;
}

export interface ExecutorExtraArgs {
  plannerLLM?: BaseChatModel;
  /** The planner's model set to think longer, used when a task is in trouble. */
  plannerDeepLLM?: BaseChatModel;
  navigatorToolMode?: ToolMode;
  plannerToolMode?: ToolMode;
  /** The user's backup model, used by either role whose own provider fails for the rest of the task. */
  fallbackLLM?: BaseChatModel;
  /** Per role, what `setupExecutor` picked: the user's backup, or the next model at the role's own service. */
  navigatorBackup?: BackupModel;
  plannerBackup?: BackupModel;
  fallbackToolMode?: ToolMode;
  agentOptions?: Partial<AgentOptions>;
  generalSettings?: GeneralSettingsConfig;
}

/** Steps a task at its limit still gets once the user has answered its question. */
const STEPS_AFTER_ANSWER = 3;

/** A question that asks the user to approve something the agent is about to do. */
/** A yes/no question by its form: its last sentence opens with an auxiliary verb ("Should I send it?"), not "What"/"Which". */
export const YES_NO_QUESTION = /(^|[.!?:]\s+)(do|does|did|should|shall|can|could|may|would|will|is|are|am|ok(ay)?|ready|want|shall)\b[^?]*\?\s*$/i;

/** How long a part of the answer stays in view before the next: enough to read a line. */
const SHOW_MS = 1800;

/** What could not be applied, as a list a person reads: one line per reason, naming everything it holds for. */
export function unmetList(requirements: PlannerRequirement[]): string {
  const byReason = new Map<string, string[]>();
  for (const { requirement, status, evidence, carried } of requirements) {
    if (carried || (status !== 'pending' && status !== 'not_available')) continue;
    const reason = status === 'not_available' ? (evidence ?? '').trim() : '';
    byReason.set(reason, [...(byReason.get(reason) ?? []), requirement]);
  }
  return [...byReason].map(([reason, names]) => `- ${names.join(', ')}${reason ? `: ${reason[0].toLowerCase()}${reason.slice(1)}` : ''}`).join('\n');
}

export class Executor {
  private readonly navigator: NavigatorAgent;
  private readonly planner: PlannerAgent;
  private readonly context: AgentContext;
  private readonly plannerPrompt: PlannerPrompt;
  private readonly navigatorPrompt: NavigatorPrompt;
  private readonly generalSettings: GeneralSettingsConfig | undefined;
  private tasks: string[] = [];
  private lastPlanningStep = -1;
  private running = false;
  private pendingAnswer: { response: string; secrets: string[] } | null = null;
  /** The latest plan expected its phase to finish the task. */
  private lastPlanFinalPhase = false;
  /** The navigator's last done, which the planner is checking, reported failure. */
  private doneReportedFailure = false;
  /** `actions|layoutFingerprint` per navigator step, for stall detection. */
  private stepKeys: string[] = [];
  /** Goals planned since the task last made progress; a goal planned again and again is a failed route. */
  private readonly goalRepeats = new GoalRepeats();
  /** Whether the task still sees anything new; loops that vary a little escape `stepKeys`. */
  private novelty = new Novelty();
  /** Requirements ever marked applied: one that goes back to pending and is applied again is not progress. */
  private everApplied = new Set<string>();
  /** Web search is available to this task (the firewall may block every engine it uses). */
  private readonly canSearch: boolean;
  /** A goal was planned five times without progress: the planner was told to finish, and its done is accepted as it is. */
  private mustFinish = false;
  /** A steering note arrived since the last plan; the next decision re-plans with it. */
  private steered = false;
  /** Navigator steps since the last plan that failed or whose effect stayed unconfirmed. */
  private unpassedSinceLastPlan = 0;
  /** The last plan moved a requirement from applied back to pending. */
  private requirementReopened = false;
  /** A done whose applied requirements the evidence does not back was sent back once, for all of them together. */
  private requirementProblemRefused = false;
  /** Requirements sent back as judged from the results, and how many filters had been set by then. */
  private searchOnlySent: { items: PlannerRequirement[]; filtersSet: number } | null = null;
  /** The step the requirement problems were sent back at; -1 once they were sent back twice. */
  private problemsRefusedAt = -1;
  /** The step at which giving up was last sent back; -1 when it was not. */
  private giveUpAt = -1;
  private lookedInstead = false;
  private cartChecked = false;
  private cartExtraChecked = false;
  private periodChecked = false;
  private applyRefused = false;
  private sectionsChecked = 0;
  /** Boxes the task was already told to tick, so it is told once for each. */
  private tickAsked = new Set<string>();
  private skippedChecked = false;
  private extremeChecked = false;
  private openChecked = false;
  private countChecked = false;
  private sliderChecked = false;
  private unseenGiveUpRefused = false;
  private coverageRefused = false;
  private unavailableRefused = false;
  /** A research answer resting on one site was sent back once for a second source. */
  private secondSourceRefused = false;
  /** A research answer with no saved finding at all was sent back once. */
  private noFindingsRefused = false;
  /** The last non-empty answer a done carried this task, and whether an empty one was sent back. */
  private lastAnswer = '';
  private emptyAnswerRefused = false;
  /** A done claiming the action happened with no page-changing step was sent back once. */
  private unactedRefused = false;
  private priceRefused = false;
  private blockedRefused = false;
  private panelRefused = false;
  private choiceRefused = false;
  /** A done whose answer did not carry what the task asked for was sent back once; once per task. */
  private answerGapRefused = false;
  private uncalculatedRefused = false;
  private contradictedRefused = false;
  /** A completion whose claims nothing in the task backed with page evidence was sent back once. */
  private unevidencedRefused = false;
  /** The done that ended the task was backed by the evidence, and no done was sent back on the way: what memory admits. */
  private backedDone = false;
  private doneSentBack = false;
  constructor(
    task: string,
    taskId: string,
    browserContext: BrowserContext,
    navigatorLLM: BaseChatModel,
    extraArgs?: Partial<ExecutorExtraArgs>,
  ) {
    const messageManager = new MessageManager(undefined, taskId);

    const plannerLLM = extraArgs?.plannerLLM ?? navigatorLLM;
    const eventManager = new EventManager();
    const context = new AgentContext(
      taskId,
      browserContext,
      messageManager,
      eventManager,
      extraArgs?.agentOptions ?? {},
    );

    this.generalSettings = extraArgs?.generalSettings;
    this.tasks.push(task);
    for (const value of credentialsInTask(task)) registerSecret(value);
    const actionBuilder = new ActionBuilder(context);
    const navigatorActionRegistry = new NavigatorActionRegistry(actionBuilder.buildDefaultActions());
    // Both prompts offer only the registered tools; with view_screenshot they say the navigator can look at the page.
    const tools = new Set(navigatorActionRegistry.getAllActions().map(action => action.name()));
    const style = { answerDetail: context.options.answerDetail, thoroughness: context.options.thoroughness };
    this.navigatorPrompt = new NavigatorPrompt(context.options.maxActionsPerStep, tools, context.options.askLevel, context.options.research, style);
    this.canSearch = tools.has('search_web');
    this.plannerPrompt = new PlannerPrompt(tools, context.options.askLevel, context.options.research, style);

    // Initialize agents with their respective prompts
    this.navigator = new NavigatorAgent(navigatorActionRegistry, {
      chatLLM: navigatorLLM,
      context: context,
      prompt: this.navigatorPrompt,
      toolMode: extraArgs?.navigatorToolMode,
      fallback: extraArgs?.navigatorBackup ?? (extraArgs?.fallbackLLM && { chatLLM: extraArgs.fallbackLLM, toolMode: extraArgs.fallbackToolMode }),
    });

    this.planner = new PlannerAgent({
      chatLLM: plannerLLM,
      deepLLM: extraArgs?.plannerDeepLLM,
      context: context,
      prompt: this.plannerPrompt,
      toolMode: extraArgs?.plannerToolMode,
      fallback: extraArgs?.plannerBackup ?? (extraArgs?.fallbackLLM && { chatLLM: extraArgs.fallbackLLM, toolMode: extraArgs.fallbackToolMode }),
    });

    this.context = context;
    this.context.checkpointStore = new TaskCheckpointStore();
    this.context.traceStore = new TraceStore();
  }

  subscribeExecutionEvents(callback: EventCallback): void {
    this.context.eventManager.subscribe(EventType.EXECUTION, callback);
  }

  clearExecutionEvents(): void {
    // Clear all execution event listeners
    this.context.eventManager.clearSubscribers(EventType.EXECUTION);
  }

  getContext(): AgentContext {
    return this.context;
  }

  getCurrentTabId(): number | null {
    return this.context.browserContext.getCurrentTabId();
  }

  /**
   * The user steers the task while it runs: their note joins the conversation and the next step re-plans with it. The
   * task, its requirement checklist, approvals and progress stay as they are; a follow-up, by contrast, starts over.
   */
  steer(note: string): void {
    // "Wait, don't send it" takes back the yes given a moment ago.
    this.context.yesPending = null;
    this.context.approvedQuestion = null;
    this.context.reconfirm = null;
    this.context.messageManager.addSteering(note);
    this.steered = true;
    this.goalRepeats.progress();
    this.novelty.progress();
    this.mustFinish = false;
  }

  private resumedHost?: string;

  addFollowUpTask(task: string): void {
    this.context.yesPending = null;
    this.context.approvedQuestion = null;
    this.context.reconfirm = null;
    this.tasks.push(task);
    for (const value of credentialsInTask(task)) registerSecret(value);
    // A new message is a new request: earlier confirmations and refusals were about the previous one.
    this.context.approvedCommitKey = null;
    this.context.declinedCommitKeys.clear();
    this.forgetRefusedIntents();
    // Requirements and the completion checks built on them belong to one task.
    this.context.requirements = [];
    this.context.requirementsSaid = 0;
    forgetPagesSeen(this.context);
    this.context.brief = null;
    this.context.planOutline = [];
    this.context.requirementRefusals = 0;
    this.context.requirementReopens.clear();
    this.context.leavingAppliedChecked = false;
    this.context.plannedClickRefused = false;
    this.context.filtersSet = 0;
    this.context.listsRestored.clear();
    this.context.unusedControlsRefused = 0;
    this.context.oppositeChosenRefused = false;
    this.context.seenControls = new Map();
    this.context.sortChosen = null;
    this.requirementProblemRefused = false;
    this.searchOnlySent = null;
    this.problemsRefusedAt = -1;
    this.giveUpAt = -1;
    this.lookedInstead = false;
    this.context.lookFirst = 0;
    this.context.sentElsewhere = false;
    this.context.textSeen.clear();
    this.context.dropdownChoices.clear();
    this.cartChecked = false;
    this.cartExtraChecked = false;
    this.periodChecked = false;
    this.applyRefused = false;
    this.sectionsChecked = 0;
    this.tickAsked.clear();
    this.context.shownText = '';
    this.skippedChecked = false;
    this.extremeChecked = false;
    this.openChecked = false;
    this.countChecked = false;
    this.sliderChecked = false;
    this.context.cartPresses = 0;
    this.context.cartPressedOn = null;
    this.context.cartOthers = new Set();
    this.context.scriptReads = 0;
    this.unseenGiveUpRefused = false;
    this.coverageRefused = false;
    this.unavailableRefused = false;
    this.secondSourceRefused = false;
    this.noFindingsRefused = false;
    this.lastAnswer = '';
    this.emptyAnswerRefused = false;
    this.unactedRefused = false;
    this.priceRefused = false;
    this.blockedRefused = false;
    this.panelRefused = false;
    this.choiceRefused = false;
    this.answerGapRefused = false;
    this.uncalculatedRefused = false;
    this.contradictedRefused = false;
    this.unevidencedRefused = false;
    this.context.assertions = [];
    this.goalRepeats.progress();
    // A new request may need the same pages read again.
    this.novelty = new Novelty();
    this.everApplied.clear();
    this.mustFinish = false;

    // need to reset previous action results that are not included in memory
    this.context.actionResults = this.context.actionResults.filter(result => result.includeInMemory);
  }

  /**
   * Whether the planner's done ends the task. A done is sent back to the planner ('refused') when its answer quotes an
   * action result, a requirement is still pending, or it reports absence without the page having been read. Each
   * refusal is capped, so a planner that keeps finishing the same way finishes.
   */
  /**
   * Re-read the page before deciding the task is finished.
   *
   * Every check in `checkTaskCompletion` that asks "does the page back this?" — unbacked values, an absence claimed
   * about an unread page, a requirement whose evidence has gone — reads `context.promptState`, which is the page as
   * it was when this step's prompt was built, before the planner thought about it. A filter that was dropped by a
   * re-render, a value that changed, a page that redirected: all of it was invisible to the check that exists to
   * catch exactly that.
   *
   * One page read per finished task, no model call. A read that fails leaves the previous state in place: a task
   * must still be allowed to finish when the tab has gone.
   */
  private async refreshStateForCompletion(): Promise<void> {
    try {
      const fresh = await this.context.browserContext.getState(false);
      if (fresh) this.context.promptState = fresh;
    } catch (error) {
      logger.warning(`Could not re-read the page before finishing: ${error instanceof Error ? error.message : String(error)}`);
    }
  }

  private checkTaskCompletion(planOutput: AgentOutput<PlannerOutput> | null): 'complete' | 'refused' | 'continue' {
    if (!planOutput?.result?.done) return 'continue';
    const context = this.context;
    // A done with no answer is never accepted as it is: the last answer this task's planner gave stands in for it (live F4
    // answered "Ten countries", was sent back, then finished with nothing and the panel showed only the task id).
    const given = (planOutput.result.final_answer || context.finalAnswer || '').trim();
    if (given) this.lastAnswer = given;
    const answer = given || this.lastAnswer;
    if (!answer && !this.emptyAnswerRefused) {
      this.emptyAnswerRefused = true;
      return this.refuseCompletion(planOutput, 'Not done: final_answer is empty. Write the answer to the task in final_answer, with the values the page shows; if the page does not give it, say so plainly.');
    }
    // The user corrected the task while this plan was being written: it answers what they asked before.
    if (this.steered) {
      return this.refuseCompletion(planOutput, 'Not done yet: the user sent an update while you were deciding. Read it, do what it asks, and finish only when the result fits it.');
    }
    const requirements = planOutput.result.requirements ?? context.requirements;
    const pending = requirements.filter(item => item.status === 'pending').map(item => item.requirement);
    // Told to finish after a goal kept failing: the done ends the task, with what was not applied named below.
    if (this.mustFinish) return this.acceptCompletion(answer, requirements);
    // The user answered "send it?" with something to do first ("format it", "yes, but change the subject"): the task is
    // not over when that is done, the question is. Once per answer, so a model that still finishes is not looped.
    // The user said yes to "should I send it?" and nothing was sent: the yes is the instruction to do it.
    const yes = context.yesPending;
    if (yes) {
      context.yesPending = null;
      return this.refuseCompletion(planOutput, `Not done: the user answered yes to your question "${yes.slice(0, 200)}", and that action has not been done. Do it now (it will not be asked again), check the page shows it done, then finish.`);
    }
    const reconfirm = context.reconfirm;
    if (reconfirm) {
      context.reconfirm = null;
      return this.refuseCompletion(planOutput, `Not done: the user answered your question "${reconfirm.question.slice(0, 200)}" with something to do first, not a yes. Do what that answer asks (if not done yet), show the result, and ask that question again with ask_human; finish only after their answer.`);
    }
    // The site refuses the browser and the answer says so: the planner's own rule is to finish and report it. Refused on
    // the first page with nothing tried, it is sent back once (live Gemini run: a done at step 0 on a shipping site's
    // access-denied page; another agent reached the same answer through a second route).
    if (reportsRefusal(context, answer)) {
      if (context.nSteps > 0 || this.blockedRefused) {
        // A check is often on one page and not on the site (live, a shop's front page asked for a CAPTCHA and its category page did not).
        if (!this.blockedRefused && context.promptState && (challengeOnPage(context.promptState) || siteLoadedElsewhere(context)) && context.nSteps + 3 < context.options.maxSteps) {
          this.blockedRefused = true;
          context.lookFirst = 1;
          return this.lookInstead(planOutput, 'This page refuses the browser or asks for a check, and another page of the same site may not. Never touch a check itself. Go back to a page of this site that did load and use its menu and links, or open the section, listing or document itself by its address. Call done if that is refused too.');
        }
        // Another site can often answer what a blocked one would have (live: two tasks ended after 2 and 5 steps on a block).
        if (this.lookedInstead || context.nSteps + 3 >= context.options.maxSteps || !this.answerableElsewhere()) return this.acceptCompletion(answer, requirements);
        this.lookedInstead = true;
        context.lookFirst = 2;
        context.sentElsewhere = true;
        return this.lookInstead(planOutput, 'This site refuses the browser. Open another reliable, well-known site that gives the same information and get it there; the answer must name the site it came from. Call done only if that site cannot give it either.');
      }
      this.blockedRefused = true;
      return this.refuseCompletion(planOutput, `Not done yet: the site refused the browser on the first page, and no other route has been tried. Try one: the site's home page or another of its pages${this.canSearch ? ', or a web search for the same information' : ''}. If the site stays blocked and the task does not name that site, the same information from another reliable site answers it; say in the answer which site it came from. Otherwise finish and say the site blocked access.`);
    }
    // Given up before looking: once, the planner has to look at what the site offers first.
    if (!this.unseenGiveUpRefused && givesUpUnseen(context, answer)) {
      this.unseenGiveUpRefused = true;
      return this.refuseCompletion(planOutput, 'Not done: no step has been taken on the page yet, so nothing shows the task cannot be done here. Plan a first step that looks at what the site offers for the task (its search, filters, menus or links), and finish only when the page shows it cannot be done.');
    }
    // Research rests on more than one site: a worker that saved facts from one site only is sent back once for a second,
    // independent source (live RS1 answered rightly from one page, and its report cited only that).
    if (context.options.research && !this.noFindingsRefused && context.findings.length === 0) {
      this.noFindingsRefused = true;
      return this.refuseCompletion(planOutput, 'Not done: nothing was saved. A research answer is built from saved findings: open the sources, and save each fact with save_findings and quote, the page\'s own words, then finish.');
    }
    if (context.options.research && !this.secondSourceRefused) {
      const sites = [...new Set(context.findings.map(line => /(https?:\/\/[^/\s]+)\S*$/.exec(line)?.[1]).filter((site): site is string => !!site))];
      const wanted = Math.max(2, context.options.researchSources ?? 2);
      if (sites.length > 0 && sites.length < wanted) {
        this.secondSourceRefused = true;
        const hosts = sites.map(site => site.replace(/^https?:\/\//, ''));
        const exclude = hosts.map(host => `-site:${host.replace(/^www\./, '')}`).join(' ');
        return this.refuseCompletion(planOutput, `Not done: the saved findings come from ${hosts.length === 1 ? 'one site' : `${hosts.length} sites`} (${hosts.join(', ')}), and this research needs at least ${wanted} independent ones. Confirm and extend the facts on other sites and save them there with quote: search_web again with the same question plus ${exclude}, and open results from other sites (official sites, reference works, news or academic sources); if no other site has them, say so in the answer.`);
      }
    }
    // Says it worked while the page shows it did not: a compile error, a failed test, a wrong answer.
    const failure = this.contradictedRefused || this.doneReportedFailure ? null : successContradictedByPage(context, answer);
    if (failure) {
      this.contradictedRefused = true;
      return this.refuseCompletion(planOutput, `Not done: the answer says it worked, but the page shows "${failure}". Read that result in full (read_page or find_in_page), fix what it names and run it again; finish with success only once the page shows success, and otherwise say plainly that it did not work and what the page reports.`);
    }
    // Said done, did nothing: the task asks for an action, the answer says it happened, and no step changed the page.
    if (!this.unactedRefused && claimsUnactedSuccess(context, this.tasks.join('\n'), answer)) {
      this.unactedRefused = true;
      return this.refuseCompletion(planOutput, 'Not done: the answer says the task\'s action happened, but no step in this task has changed the page. Do the step now (if the user was asked and said yes, that is the go-ahead), then check the page shows the result before finishing.');
    }
    // Said to be in the cart, but no page showed it there, or "Add to cart" was pressed more than once (live, two $50 cards
    // sat in the cart and the answer named one). A step, not a note: told to open the cart, the planner said twice more
    // that the item was in it, and never looked.
    const unseen = cartUnseen(context, this.tasks.join('\n'), answer);
    if (!this.cartChecked && !this.doneReportedFailure && context.nSteps + 3 < context.options.maxSteps && (unseen || context.cartPresses > 1)) {
      this.cartChecked = true;
      context.lookFirst = 2;
      const why = context.cartPresses > 1
        ? `"Add to cart" was pressed ${context.cartPresses} times in this task, so the cart may hold more than was asked for`
        : 'No page in this task has shown the item in the cart, and a press on "Add to cart" can fail without a word';
      return this.lookInstead(planOutput, `Open the cart now and read its lines, options, quantities and total. ${why}. If it is empty, add the item once and open the cart again; if it holds more than the task asks for, remove the extra or set the quantity right. Call done with what the cart holds.`);
    }
    // The cart in front still lists more than one item after "Add to cart" was pressed more than once: live, two $50 cards sat
    // in it twice over and the answer said one.
    if (!this.cartExtraChecked && !this.doneReportedFailure && context.cartPresses > 1 && cartLines(context) > 1 && context.nSteps + 3 < context.options.maxSteps) {
      this.cartExtraChecked = true;
      context.lookFirst = 2;
      return this.lookInstead(planOutput, `This cart lists ${cartLines(context)} items, and "Add to cart" was pressed ${context.cartPresses} times. Compare it with what the task asks for, line by line: remove every item that is there twice or was not asked for, then read the total again. Call done with what the cart holds then.`);
    }
    // The answer's prices are all outside the range the task states (picked a $9.99 item for "$15 to $20").
    if (!this.priceRefused && !this.doneReportedFailure && userChanges(context) === 0 && pricesOutsideTaskRange(this.latestWords(), answer)) {
      this.priceRefused = true;
      return this.refuseCompletion(planOutput, 'Not done: the task states a price range, and every price in the answer is outside it. Go back to the results, pick an item whose price is inside the range (set the site\'s price filter or sort by price), check its price on the page, and finish with that one; if no item is inside the range, say so plainly instead of choosing another.');
    }
    // Every date in the answer is outside the period the task names.
    const period = this.periodChecked || this.doneReportedFailure || context.nSteps + 3 >= context.options.maxSteps ? null : datesOutsideTaskPeriod(this.latestWords(), answer);
    if (period) {
      this.periodChecked = true;
      context.lookFirst = 2;
      return this.lookInstead(planOutput, `The task asks for ${period}, and every date in the answer is outside it. Set the site's own date filter or calendar to that period (its first and last day), then read the list it leaves. Call done with the items inside the period only; if there are none, say so plainly.`);
    }
    // The last step opened a filter or sort panel and nothing was chosen in it.
    if (!this.panelRefused && !this.doneReportedFailure && endsOnOpenedPanel(context)) {
      this.panelRefused = true;
      return this.refuseCompletion(planOutput, 'Not done: the last step only opened a filter, sort or refine panel, and no choice in it was made. Pick each option the task asks for in that panel (tick it, set it), press the panel\'s Apply, Search or Update button, and check the results page shows the filter applied before finishing.');
    }
    // The last step picked a value in a dropdown and the page was never told to use it.
    if (!this.choiceRefused && !this.doneReportedFailure && endsOnUnsubmittedChoice(context)) {
      this.choiceRefused = true;
      return this.refuseCompletion(planOutput, 'Not done: the last step only picked a value in a dropdown. If the page needs a Search, Apply or Update button to use it, press it, then check the results show that value applied before finishing.');
    }
    // Boxes were ticked in a panel whose own button is still waiting: the filtered list was never shown.
    const apply = this.applyRefused || this.doneReportedFailure || context.nSteps + 3 >= context.options.maxSteps ? null : unpressedApply(context);
    if (apply) {
      this.applyRefused = true;
      // A step, not a note: told so, a live plan finished again, the menu was closed and the choice was lost with it.
      context.lookFirst = 1;
      return this.lookInstead(planOutput, `Press ${defangTags(apply)}: the last step ticked choices, and they count only once it is pressed. Then check that the list shows them applied and answer from that list. A count on that button may be old: only the list itself says what matches.`);
    }
    // The page the task ends on refuses the browser, and the answer does not say so.
    if (!this.blockedRefused && !this.doneReportedFailure && endsOnBlockedPage(context, answer)) {
      this.blockedRefused = true;
      return this.refuseCompletion(planOutput, 'Not done: the current page is an access-denied or block page, not the site\'s content. Reach the same information another way (the site\'s home page and its own navigation, or the same page from a different link), and if every route is blocked, say plainly in the answer that the site blocked access.');
    }
    // An answer quoting "Clicked button with index 2" reports what the agent did, not what the page shows. Two refusals
    // at most: a model that keeps quoting it should not burn the task's time limit.
    if (echoesActionResult(answer) && context.echoRejections < 2) {
      context.echoRejections++;
      return this.refuseCompletion(planOutput, 'The answer quotes an action result ("Clicked …", "Dragged element …", "Input … into index …"), which is not page text. Answer again without quoting action results: describe only what the current page shows, or, if the task asks for no text, just say what was done. If a message the task asks for is still loading, wait and read it.');
    }
    // Typing the criteria into a search box finished tasks whose sort or filters were never applied.
    if (pending.length > 0 && context.requirementRefusals < 2) {
      context.requirementRefusals++;
      return this.refuseCompletion(planOutput, `Not done: these requirements are still pending: ${pending.join('; ')}. Apply each with the site's own control for it (a filter, a sort, a field, a slider) and check that the page shows it applied, or mark it not_available with the reason.${sliderHint(context)}`);
    }
    // Every applied requirement whose evidence does not back it, each with its first problem, in one send-back: a
    // filter that is both search-only and inexact must not eat three of the task's refusals.
    // Finished again without a step since, while the page has the very control: said once more, for those alone (live, a
    // course search answered twice from its search box with "Level" and "Topic" filters on the page).
    const insisting = this.requirementProblemRefused && this.problemsRefusedAt === context.nSteps;
    const problems = this.requirementProblemRefused && !insisting
      ? []
      : requirementProblems(context, requirements).map(entry => ({ ...entry, control: entry.problem === 'stale' ? null : controlFor(context, entry.item) })).filter(entry => !insisting || entry.control);
    if (problems.length > 0) {
      this.problemsRefusedAt = insisting ? -1 : context.nSteps;
      this.requirementProblemRefused = true;
      const unfiltered = problems.filter(entry => entry.problem === 'search-only').map(entry => entry.item);
      if (unfiltered.length > 0) this.searchOnlySent = { items: unfiltered, filtersSet: context.filtersSet };
      record({ level: 'info', kind: 'span', component: 'Executor', msg: 'requirement.problem', data: { problems: problems.map(entry => entry.problem) } });
      const controls = problems.filter(entry => entry.control).map(entry => `${entry.control} for "${entry.item.requirement}"`);
      const use = controls.length > 0 ? ` This page has the control: ${defangTags(controls.join(', '))}. Set done=false and use it.` : '';
      return this.refuseCompletion(planOutput, requirementProblemNote(problems) + use);
    }
    // The section was opened and the box in it left alone: ticking it is a step, once for each box.
    const boxes = !this.requirementProblemRefused || this.doneReportedFailure || this.tickAsked.size >= 4 || context.nSteps + 3 >= context.options.maxSteps
      ? []
      : untickedChoices(context, requirements).filter(box => !this.tickAsked.has(box.slice(box.indexOf(' '))));
    if (boxes.length > 0) {
      boxes.forEach(box => this.tickAsked.add(box.slice(box.indexOf(' '))));
      context.lookFirst = 2;
      const rest = unopenedSections(context);
      return this.lookInstead(planOutput, `Set ${defangTags(boxes.join(', '))} with apply_filter.${rest.length > 0 ? ` Then use apply_filter on those of these closed sections that could hold another condition of the task: ${defangTags(rest.map(name => `"${name}"`).join(', '))}.` : ''} Then answer from the list that leaves.`);
    }
    // Said again after that send-back, on what the items say, beside closed sections nobody opened: a step, twice a task.
    const said = this.sectionsChecked >= 2 || !this.requirementProblemRefused || this.doneReportedFailure || context.nSteps + 3 >= context.options.maxSteps
      ? []
      : requirementProblems(context, requirements).filter(entry => /^(?:search-only|self-written|unquoted)$/.test(entry.problem)).map(entry => entry.item);
    // Sent back once and claimed again in other words ("Permanent, Full-time"), with no filter set in between (live).
    if (said.length === 0 && this.sectionsChecked === 0 && this.searchOnlySent?.filtersSet === context.filtersSet && !this.doneReportedFailure && context.nSteps + 3 < context.options.maxSteps) said.push(...this.searchOnlySent.items);
    const sections = said.length > 0 ? unopenedSections(context) : [];
    if (sections.length > 0) {
      this.sectionsChecked++;
      context.lookFirst = 2;
      return this.lookInstead(planOutput, `No filter was set for ${defangTags(said.map(item => `"${item.requirement}"`).join(', '))}. This page has closed sections nobody opened: ${defangTags(sections.map(name => `"${name}"`).join(', '))}. Use apply_filter on each one that could hold these, then answer from the list it leaves. If none of them fits, call done with the same answer.`);
    }
    // Called applied from what the items in view say, past a filter of that name this page had: a step, once a task.
    const skipped = this.skippedChecked || this.doneReportedFailure || context.nSteps + 3 >= context.options.maxSteps ? [] : skippedControls(context, requirements);
    if (skipped.length > 0) {
      this.skippedChecked = true;
      context.lookFirst = 2;
      return this.lookInstead(planOutput, `Use the filters of this page that were seen and never used: ${defangTags(skipped.join(', '))}. Scroll back to the top to find them, set each one, then read the list they leave from its start to its end. Call done with every item that matches.`);
    }
    // "The most viewed" read off the first page of a long list nobody sorted: a step, once a task.
    const extreme = this.extremeChecked || this.doneReportedFailure || context.nSteps + 3 >= context.options.maxSteps ? null : unsortedExtreme(context, requirements, this.latestWords());
    if (extreme) {
      this.extremeChecked = true;
      context.lookFirst = 2;
      return this.lookInstead(planOutput, `"${defangTags(extreme.requirement)}" was judged from the items in view, and this list has ${extreme.count} that nothing has sorted. Find this site's sorted list: a "Sort by" control, or its browse, "all" or category page from the menu, which often sorts and filters where the search page does not. Set the sort and the task's filters there, then answer from the top of that list. Only if the site sorts nowhere, compare more pages of this list and say in the answer how many were compared.`);
    }
    // "Open the form", answered with the form's address: opening it is the task.
    const unopened = this.openChecked || context.nSteps + 3 >= context.options.maxSteps ? null : linkNotOpened(context, this.latestWords(), answer);
    if (unopened) {
      this.openChecked = true;
      context.lookFirst = 1;
      return this.lookInstead(planOutput, `The task asks to open it, and the answer only gives its address. Open ${defangTags(unopened)} (its link on this page, or go_to_url), check that it is the right one, then call done with the same answer.`);
    }
    // "No customer reviews" on a page that counts 346 of them.
    const counted = this.countChecked || context.nSteps + 3 >= context.options.maxSteps ? null : countAgainstAnswer(context, answer);
    if (counted) {
      this.countChecked = true;
      context.lookFirst = 2;
      return this.lookInstead(planOutput, `The answer says there are none, and this page shows "${defangTags(counted)}". Open or scroll to them, use their own sort or filter if the task needs one, and read them.`);
    }
    // Four of a slider's ten items given as the list; one item picked out of it, or a stated few, is no list.
    const part = this.sliderChecked || context.nSteps + 3 >= context.options.maxSteps ? null : partOfSlider(context, answer);
    if (part) {
      this.sliderChecked = true;
      context.lookFirst = 1;
      return this.lookInstead(planOutput, `The answer lists ${part.shown} items of a slider that has ${part.total}. If the task asks for all of them, press ${part.next ? defangTags(part.next) : 'its next arrow'} until the last one shows, save each with save_findings, then answer with the full list. If the task asks for only these, read the page once and call done with the same answer.`);
    }
    // A task that sets constraints, finished with none listed: nothing was ever checked against the page.
    if (!this.coverageRefused && missingRequirements(this.latestWords(), requirements)) {
      this.coverageRefused = true;
      return this.refuseCompletion(planOutput, 'Not done: the task sets constraints (a filter, a sort, a bound, a count, an attribute or a final action) but no requirement was ever listed. List each one as its own requirement (one constraint per entry, never joined with "and"), check each against the current page, apply what is missing with the site\'s own controls, and finish only when the page shows each one.');
    }
    // Given up again on the same page, without a step since it was told to look: the look is handed to the navigator, once
    // a task (over saved runs 13 of 21 such plans only repeated themselves, and most of those tasks were lost).
    if (!this.lookedInstead && this.giveUpAt === context.nSteps && context.nSteps + 3 < context.options.maxSteps && (claimedUnavailable(requirements).length > 0 || saysAbsent(answer))) {
      this.lookedInstead = true;
      context.lookFirst = 2;
      const named = this.controlsFor(claimedUnavailable(requirements));
      return this.lookInstead(planOutput, named ? `${this.lookGoal()} Start here: ${named}. Open it and read its choices.` : undefined);
    }
    // "Not available" after one look: the control is often in a collapsed section, a "more filters" panel or another menu.
    const unavailable = claimedUnavailable(requirements);
    if (!this.unavailableRefused && unavailable.length > 0) {
      this.unavailableRefused = true;
      this.giveUpAt = context.nSteps;
      const named = this.controlsFor(unavailable);
      return this.refuseCompletion(planOutput, `Not done: you marked these requirements not_available: ${unavailable.map(item => item.requirement).join('; ')}. Before finishing, look once more: open the filter panel, a "more filters" or "advanced" section, a sort menu, a slider or date control (use keys or a drag when a field takes no text), and undo a filter of your own that left zero results. Never relax or change a limit the task sets (a price, date, size, distance, rating or count): if nothing matches within it, that is the answer. Keep not_available only if no control for it exists after that, and say which ones you checked. A requirement that only names which part of the page to read (a column, row, tab or section) and sets no limit on the items is applied once that part was read: mark it applied and quote its label.${named ? ` ${named}: open it and read its choices.` : ''}${sliderHint(context)}`);
    }
    // "Not found" said about a page nobody read, or after one kind of route: a search that came back empty says something
    // about that search. A step and not a note: 11 such notes over 96 live runs led to no action at all.
    if (!this.lookedInstead && context.nSteps + 3 < context.options.maxSteps
      && (absenceUnread(context, answer, this.doneReportedFailure) || absenceUnderexplored(context, answer, context.options.absenceRouteKinds, this.tasks.join('\n')))) {
      this.lookedInstead = true;
      context.lookFirst = 2;
      return this.lookInstead(planOutput);
    }
    // An answer that reports the search instead of what it found, or that leaves the value the task asks for unsaid.
    const gaps = this.answerGapRefused ? [] : answerGaps(this.latestWords(), answer);
    if (gaps.length > 0) {
      this.answerGapRefused = true;
      return this.refuseCompletion(planOutput, `Not done: the answer does not carry what the task asks for: ${gaps.join('; and ')}. Answer with the values themselves as the page writes them (names, numbers, prices with their currency, dates, counts), every part of the task and as many items as it asks for, one per line when there are several; read them from the page if they are not known yet, and for anything the page does not give, say plainly that it does not.`);
    }
    // A count, total or ranking worked out in the model's head: one send-back to do it with calculate.
    if (!this.uncalculatedRefused && !this.doneReportedFailure && !context.options.research && uncalculatedAnswer(this.latestWords(), answer, context.calculated, context.findings.length)) {
      this.uncalculatedRefused = true;
      return this.refuseCompletion(planOutput, 'Not done: the answer counts, totals, averages or ranks values, and calculate was never called. Pass every value you collected (from your findings and the pages, one item each with its label) to calculate, with threshold if the task compares to a number, and answer from its result.');
    }
    // Values in the answer that no page has shown, with no claim of this task ever checked against one. Untrue answers
    // were 6 of the 27 judged failures in the reviewed round: cheap in steps, fatal in judging.
    const unbacked = this.unevidencedRefused ? [] : unbackedValues(context, answer, this.doneReportedFailure, this.tasks.join('\n'));
    if (unbacked.length > 0) {
      this.unevidencedRefused = true;
      return this.refuseCompletion(planOutput, `Not done: the answer states ${unbacked.slice(0, 5).map(value => JSON.stringify(value)).join(', ')}, which no page of this task has shown, and no claim in this task was ever checked against a page. Go to the page that shows each value, read it (read_page or find_in_page) and call assert with the claim and the page's own words for it; report nothing an assert did not pass.`);
    }
    return this.acceptCompletion(answer, requirements);
  }

  /**
   * The done ends the task. Every deterministic check above is advisory: each refuses once and then accepts, because
   * they are about 84% precise but only about 56% recall, so a check that keeps firing must never be able to fail a
   * task that is in fact done. What it did not get is said in the answer instead.
   */
  private acceptCompletion(answer: string, requirements: PlannerRequirement[]): 'complete' {
    const context = this.context;
    logger.info('✅ Planner confirms task completion');
    // The navigator's done text is the provisional answer; a planner final_answer replaces it. What was not applied is
    // named so the answer never implies it was: what is still pending after the refusals, and what the site could not
    // do at all (not_available, with the reason the planner recorded).
    // One the planner no longer lists may be another entry in other words: it was sent back for, not reported as undone.
    const unmet = unmetList(requirements);
    const notApplied = unmet ? `\n\n${t('exec_requirements_notApplied', [unmet])}` : '';
    context.finalAnswer = answer ? `${answer}${notApplied}` : null;
    return 'complete';
  }

  /** The latest request in the user's own words: what an attached file says asks for nothing. */
  private latestWords(): string {
    return splitUserTextAndAttachments(this.tasks[this.tasks.length - 1] ?? '').userText;
  }

  /**
   * A plan that is not done, checked for a failed route: the same goal planned for the third time without progress is
   * sent back with the goals already tried; from the fifth the planner is told to finish, and a plan that still does
   * not finish ends the task.
   */
  private checkRepeatedGoal(planOutput: AgentOutput<PlannerOutput>): 'refused' | 'continue' {
    const plan = planOutput.result;
    if (!plan || plan.done) return 'continue';
    const goal = plan.next_goal || plan.macro_objective;
    // A goal that names a route this task already took is that route again, in whatever words the planner chose.
    const plans = this.goalRepeats.plan(goal, this.context.ledger.routeNamedIn(goal));
    if (plans > 1) record({ level: 'info', kind: 'span', component: 'Executor', msg: 'goal repeated', data: { plans } });
    if (this.mustFinish) {
      throw new MaxFailuresReachedError(t('exec_errors_maxFailuresReached'), `the plan kept repeating goals that made no progress: ${goal}`);
    }
    const tried = this.goalRepeats.repeated().map(item => `"${item}"`).join('; ');
    if (plans >= 5) {
      this.mustFinish = true;
      return this.refuseCompletion(planOutput, `The goal "${goal}" has been planned ${plans} times without progress (goals tried without progress: ${tried}). Stop trying: set done=true now with the best answer the steps, findings and page give, including every requested value found, and say plainly what could not be found or done.`);
    }
    if (plans === 3) {
      return this.refuseCompletion(planOutput, `The goal "${goal}" has been planned ${plans} times without progress: no new page state, finding or applied requirement came of it. Goals already tried without progress: ${tried}. Do not plan them again. Choose a different route (another page, the site's own search or navigation, a different control), or, if what is known already answers the task, set done=true with it.`);
    }
    return 'continue';
  }

  /** Whether the task names no site and only the brand of the refusing page was opened so far. */
  private answerableElsewhere(): boolean {
    const here = hostOf(this.context.promptState?.url);
    if (!here || taskNamesSite(here, this.tasks.join('\n'))) return false;
    return [...this.context.openedAddresses.keys()].every(address => sameBrand(hostOf(`https://${address}`), here));
  }

  /** Where to look before the task may end as not found, with the ways into the site it saw and never took. */
  private lookGoal(): string {
    const ways = unopenedWays(this.context);
    const tried = [...this.context.ledger.emptyRouteKinds()].join(', ');
    return `Before the task may end as not found, look for it on this site in a way not tried yet: a filter, menu, category or directory link, a different search wording, or reading the page.${tried ? ` Tried and empty: ${tried}.` : ''}${ways.length > 0 ? ` Seen in this task and never opened: ${defangTags(ways.join('; '))}.` : ''} Call done only when that shows nothing either.`;
  }

  /** The controls this page has for these requirements, as `This page has "Sort properties" for "cheapest"`, or ''. */
  private controlsFor(requirements: PlannerRequirement[]): string {
    // By name, not index: the page is read again before the next step.
    const named = requirements.flatMap(item => {
      const control = controlFor(this.context, item)?.replace(/^\[\d+\] /, '');
      return control ? [`${control} for "${item.requirement}"`] : [];
    });
    return named.length > 0 ? `This page has ${defangTags(named.join(', '))}` : '';
  }

  /** Turns a done that gave up into a step for the navigator: what was sent back is still the last result it sees. */
  private lookInstead(
    planOutput: AgentOutput<PlannerOutput>,
    goal = this.lookGoal(),
  ): 'continue' {
    const plan = planOutput.result!;
    record({ level: 'info', kind: 'span', component: 'Executor', msg: 'look instead of giving up' });
    plan.done = false;
    plan.macro_objective = 'EXPLORE_PAGE';
    plan.next_goal = goal;
    this.context.finalAnswer = null;
    this.context.currentContract = createFallbackContract({
      goal,
      mode: 'multi_step_task',
      macroObjective: 'EXPLORE_PAGE',
      successCondition: 'The page shows what the task asks for, or a second route also shows nothing.',
      failureSignals: ['The same search or page as before.'],
    });
    return 'continue';
  }

  /** Sends a plan back to the planner with `note` as the result it sees next. */
  private refuseCompletion(planOutput: AgentOutput<PlannerOutput>, note: string): 'refused' {
    logger.warning(`Plan sent back: ${note}`);
    // A rejected answer must not end the task as done if the loop stops before the planner decides again.
    planOutput.result!.done = false;
    this.context.finalAnswer = null;
    this.context.actionResults = [new ActionResult({
      executed: false,
      validated: 'unknown',
      retryability: 'replan',
      failureReason: note,
      extractedContent: note,
      includeInMemory: true,
    })];
    return 'refused';
  }

  /**
   * An answer read from page text that is off screen is scrolled into view (no model call), so the page the task ends
   * on shows it. Skipped when a value of the answer is already on screen or none is found.
   */
  private async showAnswerOnPage(): Promise<void> {
    const { finalAnswer, pageRead, promptState } = this.context;
    if (!finalAnswer || !promptState) return;
    const visual = asksVisual(this.latestWords());
    if (visual) {
      const shown = await this.context.browserContext.getCurrentPage()
        .then(page => (page.url() === promptState.url ? page.scrollToVisual(visual) : false))
        .catch(() => false);
      if (shown) return;
    }
    // The answer hands over a link of this page: its row is what the answer is about.
    const linked = [...promptState.selectorMap.values()].find(node => {
      const href = node.attributes?.href;
      return href && !/^#|^javascript:/i.test(href) && addressKey(href, promptState.url) !== addressKey(promptState.url) && answerLinks(finalAnswer).some(url => addressKey(url) === addressKey(href, promptState.url));
    });
    if (linked) {
      if (!linked.isInViewport) {
        await this.context.browserContext.getCurrentPage()
          .then(page => (page.url() === promptState.url ? page.scrollToElement(linked) : undefined))
          .catch(error => logger.warning(`Could not scroll the link into view: ${error}`));
      }
      return;
    }
    // What the page said: its read when it was read here, else the page state the answer was taken from (live Yahoo:
    // the rows were asserted from the page state, never read_page, and stayed below the fold).
    const read = (pageRead?.url === promptState.url ? pageRead.text : visibleText(promptState)).toLowerCase();
    const values = answerAnchors(finalAnswer, this.tasks.join('\n')).filter(value => value.length >= 3 && read.includes(value));
    const onScreen = viewportText(promptState).toLowerCase();
    if (values.length === 0) return;
    try {
      const page = await this.context.browserContext.getCurrentPage();
      if (page.url() !== promptState.url) return;
      // Parts of the answer no screen of the task has shown, a stop at each: the person watching sees where they come from.
      let unseen = values.filter(value => !this.context.shownText.includes(value));
      for (let stop = 0; stop < 2 && unseen.length > 0; stop++) {
        const shown = await page.scrollToMost(unseen);
        if (shown.length === 0) break;
        unseen = unseen.filter(value => !shown.includes(value));
        // Nobody watches a tab in the background, and a place with half of the answer is where the task ends, below.
        if ((unseen.length === 0 && stop === 0 && shown.length * 2 >= values.length) || (await page.isHidden())) break;
        await this.context.emitEvent(Actors.NAVIGATOR, ExecutionState.ACT_OK, 'Showing where the answer is on the page');
        await new Promise(resolve => setTimeout(resolve, SHOW_MS));
      }
      // Where most of the answer stands together: with one of three departures in view it used to stay there.
      if ((await page.scrollToMost(values)).length > 0) return;
      // Not in the page's own document, so in a frame. Left alone when most of the answer is in view.
      if (values.filter(value => onScreen.includes(value)).length * 2 >= values.length) return;
      // Most distinctive first (answerAnchors' order): a name, then the longest number.
      for (const value of values.filter(value => !onScreen.includes(value)).slice(0, 3)) {
        if (await page.scrollToText(value)) {
          record({ level: 'info', kind: 'span', component: 'Executor', msg: 'answer scrolled into view', data: { chars: value.length } });
          return;
        }
      }
    } catch (error) {
      logger.warning(`Could not scroll the answer into view: ${error}`);
    }
  }

  /**
   * Execute the task
   *
   * @returns {Promise<void>}
   */
  async execute(): Promise<void> {
    // A cancel that reached a task already finishing (final run L3: the follow-up was sent the moment the answer arrived)
    // must not cancel the follow-up: every run starts un-stopped, with a fresh abort signal.
    // Before the first await, so that a Stop pressed while the task loads holds.
    const context = this.context;
    if (context.stopped) {
      context.stopped = false;
      context.controller = new AbortController();
    }
    await this.context.messageManager.loadFromSession();
    await this.context.messageManager.loadWorkingMemory();
    const taskText = this.tasks[this.tasks.length - 1];
    this.context.messageManager.addTask(taskText);
    setTraceContext({ taskId: this.context.taskId, step: 0 });

    // Reset the step counter
    context.nSteps = 0;
    context.interruption = null;
    this.running = true;
    let allowedMaxSteps = this.context.options.maxSteps;
    // Findings belong to one task; a follow-up refers to earlier answers through the task archive.
    this.context.findings = [];
    await this.restoreCheckpointIfPresent(taskText);
    if (this.pendingAnswer) {
      const { response, secrets } = this.pendingAnswer;
      this.pendingAnswer = null;
      await this.submitHumanResponse(response, secrets);
      if (context.nSteps >= allowedMaxSteps) allowedMaxSteps = context.nSteps + STEPS_AFTER_ANSWER;
    }

    this.context.routeSteps = [];
    this.context.routeNote = undefined;
    this.context.siteSkillNote = undefined;
    this.context.personalNote = undefined;
    this.context.searchUrls.clear();

    const execDivider = '═'.repeat(60);
    console.log(
      `\n[Executor] ${execDivider}\n` +
      `  TASK START\n` +
      `  taskId  : ${this.context.taskId}\n` +
      `  task    : ${taskText}\n` +
      `  maxSteps: ${this.context.options.maxSteps}\n` +
      `  time    : ${new Date().toISOString()}\n` +
      `[Executor] ${execDivider}`,
    );
    logger.info(`🚀 Executing task: ${taskText}`);
    try {
      this.context.taskStartUrl = (await this.context.browserContext.getCurrentPage()).url() || null;
    } catch {
      this.context.taskStartUrl = null;
    }

    await this.saveCheckpoint(taskText, 'running');

    applyTracingEnv(this.generalSettings);
    if (this.generalSettings?.enableTracing && this.generalSettings.langsmithApiKey) {
      try {
        const client = new Client({
          apiKey: this.generalSettings.langsmithApiKey,
          apiUrl: this.generalSettings.langsmithEndpoint || 'https://api.smith.langchain.com',
        });

        const runName = "WebGenie Task: " + (taskText.slice(0, 100) + (taskText.length > 100 ? '...' : ''));
        const parentRun = new RunTree({
          name: runName,
          run_type: "chain",
          inputs: { task: taskText },
          project_name: this.generalSettings.langsmithProject || 'web-genie',
          client,
        });

        await parentRun.postRun();
        this.context.parentRun = parentRun;
        this.context.traceCallbacks = await getLangchainCallbacks(parentRun);
      } catch (err) {
        logger.error('Failed to initialize LangSmith parent run:', err);
      }
    }

    try {
      this.context.emitEvent(Actors.SYSTEM, ExecutionState.TASK_START, this.context.taskId);
      // A task restored while waiting for an answer asks its question again.
      if (context.waitingForHuman) this.reemitQuestion();

      // Track task start
      void analytics.trackTaskStart(this.context.taskId);

      let step = 0;
      let latestPlanOutput: AgentOutput<PlannerOutput> | null = null;
      let planned = false;
      let navigatorDone = false;
      let navigatorErrored = false;
      let unvalidatedSteps = 0;
      let stalled = false;
      let completionRefused = false;
      let claimBacked = false;
      const deterministicRoute = ExecutionRouter.routeTask(taskText);
      if (deterministicRoute) {
        context.currentContract = deterministicRoute.contract;
        await this.trace('executor', 'contract.activated', {
          contractId: deterministicRoute.contract.id,
          payload: { source: 'deterministic_route', contract: deterministicRoute.contract },
        });
        context.actionResults = await this.navigator.executePreplannedActions(deterministicRoute.actions);
        await this.saveCheckpoint(taskText, 'running');
        navigatorDone = context.actionResults.some(result => result.validated === 'passed');
      }

      // Steps are the navigator steps that ran: a pause or a wait for the user costs none, and a resumed task keeps its count.
      // A question asked on the last step is still waited for, and its answer gets a few steps to be acted on: the task failed
      // on the limit the moment it had asked "May I send this?".
      for (step = context.nSteps; step < allowedMaxSteps || context.waitingForHuman; step = context.nSteps) {
        if (step >= allowedMaxSteps) allowedMaxSteps = step + STEPS_AFTER_ANSWER;
        context.stepInfo = {
          stepNumber: context.nSteps,
          maxSteps: context.options.maxSteps,
        };
        setTraceContext({ taskId: context.taskId, step: context.nSteps });

        const stepDivider = '─'.repeat(60);
        console.log(
          `\n[Executor] ${stepDivider}\n` +
          `  STEP ${step + 1} / ${allowedMaxSteps}  |  taskId: ${context.taskId}\n` +
          `  time: ${new Date().toISOString()}\n` +
          `  consecutiveFailures: ${context.consecutiveFailures}\n` +
          `  memory: ${(context.messageManager.getWorkingMemory() || '(none)').slice(0, 200)}\n` +
          `[Executor] ${stepDivider}`,
        );
        logger.info(`🔄 Step ${step + 1} / ${allowedMaxSteps}`);
        if (await this.shouldStop()) {
          break;
        }

        const replanDecision = getReplanDecision({
          planned,
          navigatorDone,
          navigatorErrored,
          waitingForHuman: context.actionResults.some(result => result.isWaitingForHuman),
          steered: this.steered,
          completionRefused,
          claimBacked,
          guardRefused: context.guardRefused,
          unvalidatedSteps,
          stalled,
          stepsSinceLastPlan: context.nSteps - this.lastPlanningStep,
          planningInterval: context.options.planningInterval,
          stepsPassedSinceLastPlan: this.unpassedSinceLastPlan === 0,
          requirementReopened: this.requirementReopened,
        });
        context.guardRefused = false;
        this.steered = false;
        logger.info(`[Planner] Replan decision: ${replanDecision.shouldReplan} trigger=${replanDecision.trigger} reason=${replanDecision.reason}`);
        // Stuck (steps that did not validate, or a stall): this step's state carries a screenshot when vision is on.
        if (unvalidatedSteps >= 2 || stalled) context.screenshotWanted = true;
        // One page-state build per step, shared by the planner and the navigator. It is built lazily, after the
        // replan decision above has read the previous step's action results.
        let stepState: Promise<HumanMessage> | null = null;
        const getStepState = () => (stepState ??= this.buildStepState());
        await this.trace('executor', 'replan.decided', {
          contractId: context.currentContract?.id,
          payload: { ...replanDecision },
        });
        if (this.planner && replanDecision.shouldReplan) {
          navigatorDone = false;
          // Would the evidence alone have been enough to accept the navigator's done? Logged next to the planner's
          // verdict, so skipping the check can be enabled only once the two agree in live runs.
          const doneResult = replanDecision.trigger === 'contract_complete' ? context.actionResults.find(result => result.isDone) : undefined;
          // A refused completion keeps the failure it was checking.
          if (replanDecision.trigger !== 'completion_refused') this.doneReportedFailure = doneResult?.success === false;
          const evidence = doneResult
            ? doneEvidence(context, doneResult.extractedContent ?? '', doneResult.success === true, this.lastPlanFinalPhase)
            : null;
          if (evidence?.skippable && context.options.acceptEvidencedDone) {
            // The page and the validated steps already back the answer: the planner's check would only repeat it.
            record({ level: 'info', kind: 'span', component: 'Executor', msg: 'verify.skipped', data: { reasons: [] } });
            const answer = doneResult?.extractedContent ?? context.finalAnswer ?? '';
            const accepted: AgentOutput<PlannerOutput> = {
              id: 'planner',
              result: { done: true, final_answer: answer, macro_objective: 'VERIFY_STATE', next_goal: 'Report the result', final_phase: true },
            };
            if (this.checkTaskCompletion(accepted) === 'complete') {
              latestPlanOutput = accepted;
              break;
            }
          }
          const requirementsBefore = context.requirements;
          const findingsBefore = context.findings.length;
          this.planner.thinkHarder = IN_TROUBLE.has(replanDecision.trigger);
          latestPlanOutput = await this.runPlanner(getStepState);
          this.planner.thinkHarder = false;
          // Look before asking: with vision on, a question the planner means to put to the user is reconsidered once with a
          // screenshot in front of it (V1 and V2 asked the user what the page showed). A finished plan asks nothing: looking
          // would spend a planner call and could replace it with an unfinished one.
          if (latestPlanOutput?.result?.macro_objective === 'ASK_HUMAN' && latestPlanOutput.result.done !== true && context.options.useVision) {
            const seen = await getStepState();
            const shot = typeof seen.content === 'string' ? (await context.browserContext.getCachedState(true)).screenshot : null;
            if (typeof seen.content === 'string' && shot) {
              const withShot = new HumanMessage({ content: [{ type: 'text', text: seen.content }, ...screenshotParts(shot)] });
              stepState = Promise.resolve(withShot);
              record({ level: 'info', kind: 'span', component: 'Executor', msg: 'look before asking', data: { question: latestPlanOutput.result.next_goal, imageChars: shot.length } });
              // The planner writes its plan into the context as it returns; a discarded look must leave the question's plan there.
              const beforeLook = { contract: context.currentContract, macro: context.lastMacroObjective, goal: context.lastGoal, finalPhase: this.lastPlanFinalPhase };
              const looked = await this.runPlanner(getStepState, { seeImage: true });
              // Looking may settle what the page shows, never supply what only the user has: a plan that answers the
              // question with personal details nobody gave keeps the question (H6: an invented phone number).
              const known = personalDataSources(context, context.promptState);
              const planText = looked?.result ? JSON.stringify([looked.result.next_goal, looked.result.final_answer, looked.result.matching_items]) : '';
              const madeUp = looked?.result?.macro_objective !== 'ASK_HUMAN' ? inventedPersonalData(planText, known) : [];
              if (madeUp.length > 0) record({ level: 'warning', kind: 'span', component: 'Executor', msg: 'look kept the question', data: { madeUp: madeUp.length } });
              if (looked && madeUp.length === 0) {
                latestPlanOutput = looked;
              } else {
                // The look failed (H2: the call with the image hung twice) or invented details: keep the question, its plan
                // and the text-only state, so the navigator's call carries neither the image nor the discarded plan.
                context.currentContract = beforeLook.contract;
                context.lastMacroObjective = beforeLook.macro;
                context.lastGoal = beforeLook.goal;
                this.lastPlanFinalPhase = beforeLook.finalPhase;
                stepState = Promise.resolve(seen);
              }
            }
          }
          if (evidence) {
            record({
              level: 'info',
              kind: 'span',
              component: 'Executor',
              msg: 'verify.skippable',
              data: { ...evidence, plannerDone: latestPlanOutput?.result?.done === true },
            });
          }
          if (latestPlanOutput) {
            planned = true;
            unvalidatedSteps = 0;
            this.unpassedSinceLastPlan = 0;
            this.noteRequirementChanges(requirementsBefore, findingsBefore);
          }
          await this.saveCheckpoint(taskText, 'running');
          // The navigator never acts without a plan: a first planner call that failed (a timeout) is made again, and
          // the failure budget ends a planner that keeps failing.
          if (!planned) continue;

          // Check if task is complete after planner run, against the page as it is now.
          if (latestPlanOutput?.result?.done) await this.refreshStateForCompletion();
          let completion = this.checkTaskCompletion(latestPlanOutput);
          // What this run may teach later tasks: the planner's done and the evidence verdict agreeing the answer was
          // backed, with no done sent back and no goal the planner had to be told to stop repeating.
          if (completion === 'complete') this.backedDone = evidence?.skippable === true && !this.doneSentBack && !this.mustFinish;
          if (completion === 'refused') this.doneSentBack = true;
          if (completion === 'complete') break;
          if (completion === 'continue' && latestPlanOutput) completion = this.checkRepeatedGoal(latestPlanOutput);
          // A refused plan goes straight back to the planner with the reason; the navigator has nothing to do.
          completionRefused = completion === 'refused';
          if (completionRefused) continue;
          // The plan names the control to use: for that step the tools that only claim or finish are left out.
          const goal = latestPlanOutput?.result?.next_goal ?? '';
          if (completion === 'continue' && !this.mustFinish && ((context.nSteps > 0 && plansMove(goal)) || /\bapply_filter\b/.test(goal) || plansControl(context, goal))) context.lookFirst = Math.max(context.lookFirst, 1);
        }

        const findingsBefore = context.findings.length;
        const assertionsBefore = context.assertions.length;
        const navigatorStep = await this.navigate(getStepState);
        navigatorDone = navigatorStep.done;
        navigatorErrored = navigatorStep.errored;
        // Unknown and failed both mean the page did not confirm the action; passed resets the streak.
        if (navigatorStep.outcome === 'passed') unvalidatedSteps = 0;
        else if (navigatorStep.outcome === 'failed' || navigatorStep.outcome === 'unknown') unvalidatedSteps++;
        // Reading and note-taking have no outcome to confirm: they are not a reason to plan early (84 of 119 interval
        // re-plans in a benchmark run followed steps where nothing had gone wrong, and planned the same thing on).
        if (navigatorStep.outcome === 'failed' || navigatorStep.outcome === 'unknown') this.unpassedSinceLastPlan++;
        // A finding is a checked claim too, but one of many being collected: it is not the moment to ask for the end.
        claimBacked = navigatorStep.outcome === null && context.findings.length === findingsBefore && context.assertions.slice(assertionsBefore).some(item => item.passed);
        const stepRecord = navigatorErrored ? { stalled: false, fresh: false, quiet: 0 } : this.recordStep(navigatorStep.outcome === 'passed');
        // A run of steps that only went back over known ground is a stall too, and the planner is told which ground.
        const goingRound = !navigatorDone && stepRecord.quiet > 0 && stepRecord.quiet % QUIET_STEPS === 0;
        const circled = !navigatorDone && !navigatorErrored && this.novelty.goingInCircles();
        stalled = stepRecord.stalled || goingRound || circled;
        if (circled) this.noteCircling();
        else if (goingRound) this.noteGoingRound(stepRecord.quiet);
        // Progress: a validated action this task had not done on that layout before, or a new finding. Repeating a
        // search or reopening a page validates too, but is not new.
        const here = this.hereNow();
        // The page a finding came off is worth returning to, and the route that led there gave something.
        if (here && context.findings.length > findingsBefore) {
          context.ledger.findingSaved(here.url, here.fingerprint, context.findings[context.findings.length - 1]);
        }
        const found = context.findings.length > findingsBefore;
        if (found) this.novelty.progress();
        if ((navigatorStep.outcome === 'passed' && stepRecord.fresh) || found) {
          // A goal stops counting as repeated only when the task saw something new: a loop that varies a little
          // validates each time, and clearing the count for it let the same two goals be planned eight times.
          if (stepRecord.quiet === 0 || found) {
            this.goalRepeats.progress();
            context.ledger.progressed(context.nSteps);
          }
          // Only progress refills the failure budget: a repeat that validates (a read, a scroll at the end) between
          // stalls kept the count at 1/3 and the task ran to its token limit.
          context.consecutiveFailures = 0;
        }
        if (stalled) {
          // A stall is a route that is not working, not an action that failed: it forces a re-plan (getReplanDecision)
          // and asks for a screenshot, and leaves the failure budget alone. Charging it here ended tasks before the
          // re-plan the stall itself triggered could take effect.
          context.stalls++;
          record({ level: 'info', kind: 'span', component: 'Executor', msg: 'stall', data: { stalls: context.stalls, maxStalls: context.options.maxStalls } });
          logger.warning(`Progress stalled: the last steps repeated earlier ones (stalls ${context.stalls}/${context.options.maxStalls})`);
          // The budget a stall does spend. Without this the loop the stall detected simply ran on to the step limit,
          // which on a live run cost whole tasks their remaining budget for nothing. The task finishes with the best
          // answer it has rather than being cut off: mustFinish makes the next done stand.
          if (context.stalls >= context.options.maxStalls) {
            this.mustFinish = true;
            logger.warning('Too many stalls: the task must finish with the best answer it has.');
          }
        }
        await this.saveCheckpoint(taskText, context.waitingForHuman ? 'waiting_human' : 'running');

        if (navigatorDone) {
          logger.info('🔄 Navigator indicates completion - will be validated by next planner run');
        }
      }

      // A done on the last allowed step still gets the planner's check instead of failing on the step limit.
      if (navigatorDone && !context.stopped && this.planner && latestPlanOutput?.result?.done !== true) {
        latestPlanOutput = await this.runPlanner(() => this.buildStepState());
        this.checkTaskCompletion(latestPlanOutput);
      }

      // Determine task completion status
      const isCompleted = latestPlanOutput?.result?.done === true;

      if (this.context.stopped && context.interruption) {
        await this.endInterrupted(taskText);
      } else if (this.context.stopped) {
        await this.context.emitEvent(Actors.SYSTEM, ExecutionState.TASK_CANCEL, t('exec_task_cancel'));
        await this.saveCheckpoint(taskText, 'failed');

        // Track task cancellation
        void analytics.trackTaskCancelled(this.context.taskId);
      } else if (isCompleted) {
        await this.showAnswerOnPage();
        context.taskArchive.addRecord({ taskId: context.taskId, goal: taskText, outcome: context.finalAnswer || 'Task completed successfully' });
        // Only the route is remembered across tasks: pages and kinds of elements, nothing the user wrote or the page said.
        if (context.taskStartUrl) {
          await RouteMemory.save(context.taskStartUrl, context.routeSteps);
          // And the domain's playbook, taken from this run's own trace: its search address, its path and its traps —
          // only from a run whose answer the evidence backed, so a wrong answer cannot teach later tasks its route.
          if (this.backedDone) {
            await SiteSkills.record(context.taskStartUrl, { steps: context.routeSteps, urls: context.searchUrls, ledger: context.ledger.all() });
          }
          record({ level: 'info', kind: 'span', component: 'Executor', msg: 'memory.admission', data: { recorded: this.backedDone } });
        }

        // Emit final answer if available, otherwise use task ID
        // Suggested next requests travel beside the answer, never inside it, so every reader of details gets the answer alone.
        const followUps = (latestPlanOutput?.result?.follow_ups ?? []).map(item => String(item).trim()).filter(Boolean).slice(0, 3);
        await this.context.emitEvent(Actors.SYSTEM, ExecutionState.TASK_OK, this.context.finalAnswer || this.context.taskId, undefined, { followUps });
        await this.saveCheckpoint(taskText, 'completed');
        // Personal memory: lasting facts the user stated about themselves, read from their own messages only. After the
        // answer, so it never delays it.
        if (context.options.personalMemory) void this.navigator.learnAboutUser().catch(() => undefined);

        // Track task completion
        void analytics.trackTaskComplete(this.context.taskId);
      } else if (step >= allowedMaxSteps) {
        logger.error('❌ Task failed: Max steps reached');
        await this.demoteSiteSkill();
        await this.context.emitEvent(Actors.SYSTEM, ExecutionState.TASK_FAIL, (await this.withLastAnswer(t('exec_errors_maxStepsReached'), 'the step limit is reached')).text);
        await this.saveCheckpoint(taskText, 'failed');

        // Track task failure with specific error category
        const maxStepsError = new MaxStepsReachedError(t('exec_errors_maxStepsReached'));
        const errorCategory = analytics.categorizeError(maxStepsError);
        void analytics.trackTaskFailed(this.context.taskId, errorCategory);
      } else {
        // The loop only stops early on the failure budget.
        const failureMessage = t('exec_errors_maxFailuresReached');
        logger.error(`❌ Task failed: ${failureMessage}`);
        await this.demoteSiteSkill();
        await this.context.emitEvent(Actors.SYSTEM, ExecutionState.TASK_FAIL, (await this.withLastAnswer(t('exec_task_fail', [failureMessage]), failureMessage)).text);
        await this.saveCheckpoint(taskText, 'failed');
        void analytics.trackTaskFailed(this.context.taskId, analytics.categorizeError(new MaxFailuresReachedError(failureMessage)));
      }

      if (this.context.parentRun) {
        try {
          let finalStatus = 'failed';
          let finalOutput: Record<string, unknown> = {};
          if (this.context.stopped) {
            finalStatus = 'cancelled';
            finalOutput = { status: 'cancelled' };
          } else if (isCompleted) {
            finalStatus = 'success';
            finalOutput = { status: 'completed', final_answer: this.context.finalAnswer || '' };
          } else if (step >= allowedMaxSteps) {
            finalOutput = { status: 'failed', error: 'Max steps reached' };
          } else {
            finalOutput = { status: 'failed', error: 'Max failures reached' };
          }
          await this.context.parentRun.end(finalOutput, undefined, undefined, { status: finalStatus });
          await this.context.parentRun.patchRun();
        } catch (err) {
          logger.error('Failed to end parent run:', err);
        }
      }
    } catch (error) {
      if (this.context.parentRun) {
        try {
          const errorMsg = error instanceof Error ? error.message : String(error);
          await this.context.parentRun.end(
            { error: errorMsg },
            errorMsg,
            undefined,
            { status: 'failed' },
          );
          await this.context.parentRun.patchRun();
        } catch (err) {
          logger.error('Failed to end parent run in catch block:', err);
        }
      }
      if (error instanceof ChatModelRateLimitError && !this.context.stopped) {
        // Still rate limited or unreachable after every retry: the task is kept, saved, so resuming it later continues where it was.
        this.context.interruption = t(error instanceof ProviderUnreachableError ? 'exec_task_offlinePaused' : 'exec_task_rateLimitedPaused');
      }
      if (this.context.interruption) {
        await this.endInterrupted(this.tasks[this.tasks.length - 1]);
      } else if (this.context.stopped || error instanceof RequestCancelledError || isAbortedError(error)) {
        await this.context.emitEvent(Actors.SYSTEM, ExecutionState.TASK_CANCEL, t('exec_task_cancel'));
        await this.saveCheckpoint(this.tasks[this.tasks.length - 1], 'failed');

        // Track task cancellation
        void analytics.trackTaskCancelled(this.context.taskId);
      } else {
        const errorMessage = formatExecutionError(error);
        const friendly = friendlyFailureKey(error);
        const failText = (friendly ? `${t(friendly)}\n\n` : '') + t('exec_task_fail', [errorMessage]);
        await this.saveCheckpoint(this.tasks[this.tasks.length - 1], 'failed');
        const last: { text: string; finished?: string } = error instanceof MaxFailuresReachedError ? await this.withLastAnswer(failText, errorMessage) : { text: failText };
        if (last.finished) {
          this.context.finalAnswer = last.finished;
          await this.context.emitEvent(Actors.SYSTEM, ExecutionState.TASK_OK, last.finished);
          await this.saveCheckpoint(this.tasks[this.tasks.length - 1], 'completed');
          void analytics.trackTaskComplete(this.context.taskId);
        } else {
          await this.demoteSiteSkill(error);
          await this.context.emitEvent(Actors.SYSTEM, ExecutionState.TASK_FAIL, last.text);

          // Track task failure with detailed error categorization
          const errorCategory = analytics.categorizeError(error instanceof Error ? error : errorMessage);
          void analytics.trackTaskFailed(this.context.taskId, errorCategory);
        }
      }
    } finally {
      this.running = false;
      try {
        await this.context.browserContext.removeHighlight();
      } catch (err) {
        logger.error('Failed to clean up highlights at task end:', err);
      }

      if (import.meta.env.DEV) {
        logger.debug('Executor history', JSON.stringify(this.context.history, null, 2));
      }

      try {
        const historyString = JSON.stringify(this.context.history);
        logger.info(`Executor history size: ${historyString.length}`);
        // Typed passwords are registered secrets: the saved history keeps none of them.
        await chatHistoryStore.storeAgentStepHistory(this.context.taskId, redactSecrets(this.tasks[0]), redactSecrets(historyString));
      } catch (err) {
        logger.error('Failed to store task step history:', err);
      }
    }
  }

  private async trace(
    actor: 'executor' | 'planner' | 'navigator' | 'validator' | 'checkpoint',
    type: Parameters<TraceStore['append']>[0]['type'],
    params: {
      contractId?: string | null;
      observationId?: string | null;
      actionId?: string;
      validationId?: string;
      payload: Record<string, unknown>;
    },
  ): Promise<void> {
    if (!this.context.traceStore) return;
    await this.context.traceStore.append({
      taskId: this.context.taskId,
      actor,
      type,
      contractId: params.contractId ?? undefined,
      observationId: params.observationId ?? undefined,
      actionId: params.actionId,
      validationId: params.validationId,
      payload: params.payload,
      timestamp: Date.now(),
    });
  }

  private async saveCheckpoint(
    task: string,
    status: 'running' | 'waiting_human' | 'paused' | 'completed' | 'failed',
  ): Promise<void> {
    if (!this.context.checkpointStore) return;
    // A finished task has nothing to resume.
    if (status === 'completed' || status === 'failed') {
      await this.context.checkpointStore.clear(this.context.taskId);
      return;
    }
    const checkpoint: TaskCheckpoint = {
      taskId: this.context.taskId,
      task,
      status,
      step: this.context.nSteps,
      currentContract: this.context.currentContract ?? null,
      lastObservationId: this.context.activeObservation?.id ?? null,
      validatedProgress: this.context.validatedProgress,
      blockedState: this.context.blockedState,
      updatedAt: Date.now(),
      findings: this.context.findings,
      requirements: this.context.requirements,
      requirementsSaid: this.context.requirementsSaid,
      // A password given after a resume is for the page that asked, which no page read says until the first step.
      pageHost: hostOf(this.context.promptState?.url) || this.resumedHost,
      tabId: this.context.browserContext.getCurrentTabId(),
      tasks: [...this.tasks],
      pendingQuestion: this.context.pendingQuestion,
      approvedCommitKey: this.context.approvedCommitKey,
      declinedCommitKeys: [...this.context.declinedCommitKeys],
      interruption: this.context.interruption,
    };
    await this.context.checkpointStore.save(checkpoint);
    await this.trace('checkpoint', 'checkpoint.saved', {
      contractId: checkpoint.currentContract?.id,
      observationId: checkpoint.lastObservationId,
      payload: { status, step: checkpoint.step },
    });
  }

  private async restoreCheckpointIfPresent(task: string): Promise<void> {
    if (!this.context.checkpointStore) return;
    const checkpoint = await this.context.checkpointStore.load(this.context.taskId);
    if (!isCheckpointResumable(checkpoint)) return;
    // A saved task is resumed by running it again; a different message is a new task, not an answer to the old one.
    if (checkpoint.task !== task && checkpoint.tasks?.at(-1) !== task) return;
    this.context.findings = [...(checkpoint.findings ?? [])];
    this.context.requirements = [...(checkpoint.requirements ?? [])];
    this.context.requirementsSaid = checkpoint.requirementsSaid ?? 0;
    this.resumedHost = checkpoint.pageHost;

    this.context.currentContract = checkpoint.currentContract;
    this.context.validatedProgress = checkpoint.validatedProgress;
    this.context.blockedState = checkpoint.blockedState;
    this.context.nSteps = checkpoint.step;
    if (checkpoint.tasks?.length) this.tasks = [...checkpoint.tasks];
    this.context.pendingQuestion = checkpoint.pendingQuestion ?? null;
    // A yes is spent by the click it allows, and it is never restored. The checkpoint at the top of a step is written
    // while the approval is still live, and the click clears it in memory only; a worker that died after the click and
    // before the next checkpoint came back holding a yes it had already used, and the identical click passed unasked.
    // Not restoring it fails in the safe direction: the user is asked again.
    this.context.approvedCommitKey = null;
    this.context.declinedCommitKeys = new Set(checkpoint.declinedCommitKeys ?? []);
    if (checkpoint.status === 'waiting_human' && this.context.pendingQuestion && !this.pendingAnswer) {
      this.context.waitingForHuman = true;
      this.context.humanQuestion = this.context.pendingQuestion.question;
    }
    await this.trace('checkpoint', 'checkpoint.restored', {
      contractId: checkpoint.currentContract?.id,
      observationId: checkpoint.lastObservationId,
      payload: { status: checkpoint.status, step: checkpoint.step, task },
    });

    try {
      const state = await this.context.browserContext.getState(false);
      const currentObservation = ensureBrowserObservation(state);
      this.context.activeObservation = currentObservation;
      if (shouldForceReplanAfterResume({
        checkpointObservationId: checkpoint.lastObservationId,
        currentObservationId: currentObservation.id,
      })) {
        this.context.actionResults = [new ActionResult({
          executed: false,
          validated: 'unknown',
          retryability: 'retry_reobserve',
          failureReason: 'Checkpoint observation differed from fresh browser observation after resume.',
          observationId: currentObservation.id,
          includeInMemory: true,
        })];
      }
    } catch (err) {
      logger.error('Failed to capture fresh observation while restoring checkpoint:', err);
    }
  }

  /**
   * Records this step's actions and resulting layout, and reports whether they stall (see `stalledOn`).
   */
  private recordStep(passed: boolean): { stalled: boolean; fresh: boolean; quiet: number } {
    const record = this.context.history.history[this.context.history.history.length - 1];
    let actions = 'null';
    let taken: Array<Record<string, unknown>> = [];
    try {
      const action = (JSON.parse(record?.modelOutput || '{}') as { action?: unknown }).action ?? null;
      actions = JSON.stringify(action);
      if (Array.isArray(action)) taken = action as Array<Record<string, unknown>>;
    } catch {
      // Unparseable output is not a repeat.
    }
    if (actions === 'null') return { stalled: false, fresh: false, quiet: 0 };
    const observation = this.context.activeObservation;
    const key = `${actions}|${observation?.layoutFingerprint ?? ''}`;
    const fresh = !this.stepKeys.includes(key);
    this.stepKeys.push(key);
    const elements = observation?.targets.map(target => `${target.tagName ?? ''}|${target.role ?? ''}|${target.accessibleName ?? ''}`) ?? [];
    const quiet = this.novelty.step(observation ? { url: observation.url, elements } : null, taken, passed, this.context.broughtNew);
    return { stalled: stalledOn(this.stepKeys), fresh, quiet };
  }

  /** Tells the next plan, and the navigator's step after it, that the task is going round and what to do instead. */
  private noteGoingRound(steps: number): void {
    const note =
      `Nothing new in the last ${steps} steps: they only went back over pages and controls this task had already used (${this.novelty.places().join('; ')}). Going there again will show the same thing. ` +
      `If one of these pages stays empty, keeps loading or refuses the browser, treat it as not working. If a filter or search there was already right, stay on that result and finish the rest from it instead of building it again. ` +
      `Otherwise take a route not tried yet: another section or menu of the site, its search with other words${this.canSearch ? ', a web search' : ''}. If no untried route is left, set done=true with what was found and say plainly what did not work.`;
    record({ level: 'info', kind: 'span', component: 'Executor', msg: 'going round', data: { steps, places: this.novelty.places() } });
    this.context.actionResults = [
      new ActionResult({ executed: false, validated: 'unknown', failureReason: note, includeInMemory: true }),
      ...this.context.actionResults,
    ];
  }

  /** The task keeps coming back to the same searches and lists: they hold what they held, so it must decide from them. */
  private noteCircling(): void {
    const pages = this.novelty.returns();
    const note =
      `This task keeps coming back to pages it had already seen (${pages.join('; ')}). They hold the same as before, and building the same search or filters again will not add a match. Decide from what they showed: ` +
      `if something there fits the task, open it and finish. If nothing fits exactly, take a route not tried yet${this.canSearch ? ' (other words, another section, a web search)' : ' (other words, another section)'}, once. ` +
      `If there is none, set done=true: say that no exact match was found, name the closest one with its details, and say which condition it misses.`;
    record({ level: 'info', kind: 'span', component: 'Executor', msg: 'going in circles', data: { pages } });
    this.context.actionResults = [new ActionResult({ executed: false, validated: 'unknown', failureReason: note, includeInMemory: true }), ...this.context.actionResults];
  }

  /** The page the task is on now, as a return point is recorded: its address and the fingerprint of what it shows. */
  private hereNow(): { url: string; fingerprint: string } | null {
    const observation = this.context.activeObservation;
    const url = observation?.url || this.context.promptState?.url;
    return url ? { url, fingerprint: observation?.contentFingerprint ?? observation?.layoutFingerprint ?? '' } : null;
  }

  /**
   * After a plan: a requirement it newly marks applied, or a finding, is progress; one it moves from applied back to
   * pending keeps the interval re-plan on.
   */
  private noteRequirementChanges(before: PlannerRequirement[], findingsBefore: number): void {
    const statusBefore = new Map(before.map(item => [requirementKey(item.requirement), item.status]));
    const after = this.context.requirements;
    this.requirementReopened = after.some(item => item.status === 'pending' && statusBefore.get(requirementKey(item.requirement)) === 'applied');
    const applied = after.filter(item => item.status === 'applied' && statusBefore.get(requirementKey(item.requirement)) !== 'applied');
    const newlyApplied = applied.length > 0;
    // The page that shows a requirement applied is the state to come back to if a later step loses it.
    const here = newlyApplied ? this.hereNow() : null;
    if (here) this.context.ledger.returnPoint(here.url, here.fingerprint, `applied: ${applied.map(item => item.requirement).join('; ')}`);
    const firstTime = applied.filter(item => !this.everApplied.has(requirementKey(item.requirement)));
    for (const item of applied) this.everApplied.add(requirementKey(item.requirement));
    if (firstTime.length > 0 || this.context.findings.length > findingsBefore) {
      this.goalRepeats.progress();
      this.novelty.progress();
      this.context.ledger.progressed(this.context.nSteps);
    }
  }

  /**
   * Helper method to run planner and store its output
   */
  /**
   * A task the failure budget ends still reports what it found: one last planner call, told the task is stopping, gives
   * the best answer so far and what blocked the rest. Any failure of that call leaves the bare failure message.
   */
  private async withLastAnswer(failText: string, reason: string): Promise<{ text: string; finished?: string }> {
    if (!this.planner || this.context.stopped) return { text: failText };
    try {
      const note = `The task is stopping now: ${reason}. This is the last planner call: set done=true with the best answer the steps, findings and page give, including every requested value found, and say plainly what blocked the rest. Plan no further actions.`;
      this.context.actionResults = [new ActionResult({ executed: false, validated: 'unknown', failureReason: note, extractedContent: note, includeInMemory: true })];
      const plan = (await this.planner.execute(await this.buildStepState())).result;
      const answer = plan?.final_answer?.trim();
      if (!answer) return { text: failText };
      // Going round in circles with every requirement met is a finished task, not a failed one.
      const checklist = plan?.requirements ?? [];
      if (this.mustFinish && plan?.done && checklist.length > 0 && checklist.every(item => item.status === 'applied')) return { text: `${answer}\n\n${failText}`, finished: answer };
      return { text: `${answer}\n\n${failText}` };
    } catch (error) {
      logger.warning(`No last answer after the failure budget ended the task: ${error}`);
      return { text: failText };
    }
  }

  /** The current page state. The previous step's action results are rendered into it once, then cleared. */
  private async buildStepState(): Promise<HumanMessage> {
    const state = await this.navigatorPrompt.getUserMessage(this.context);
    notePageSeen(this.context);
    if (this.context.promptState) this.context.shownText = `${this.context.shownText} ${viewportText(this.context.promptState).toLowerCase()}`.slice(-200_000);
    noteLinksSeen(this.context);
    this.context.actionResults = [];
    return state;
  }

  private async runPlanner(getState: () => Promise<HumanMessage>, options: { seeImage?: boolean } = {}): Promise<AgentOutput<PlannerOutput> | null> {
    const context = this.context;
    try {
      // Execute planner
      console.log(`\n[Planner] ── invoking LLM ── ${new Date().toISOString()}`);
      // The planner gets the page on every run, including the first; without it it plans blind.
      const planOutput = await this.planner.execute(await getState(), options);
      this.lastPlanningStep = this.context.nSteps;
      // The next plan's progress block counts from here, after this call has read the previous one.
      this.context.ledger.planned(this.context.nSteps, this.context.findings.length);
      // If planner returned an error (e.g., LLM API crash), treat it as an execution failure
      // so it counts toward consecutiveFailures and eventually stops the loop.
      if (planOutput.error) {
        console.warn(`[Planner] ERROR: ${planOutput.error}`);
        throw new Error(planOutput.error);
      }
      if (planOutput.result) {
        const p = planOutput.result;
        context.lastGoal = p.next_goal || p.macro_objective || '';
        this.lastPlanFinalPhase = p.final_phase === true;
        const planDivider = '─'.repeat(60);
        console.log(
          `\n[Planner] ${planDivider}\n` +
          `  done        : ${p.done}\n` +
          `  next_goal   : ${p.next_goal}\n` +
          `  macro_objective  : ${p.macro_objective}\n` +
          `  final_answer: ${p.final_answer}\n` +
          `[Planner] ${planDivider}`,
        );
      }
      return planOutput;
    } catch (error) {
      logger.error(`Failed to execute planner: ${error}`);
      if (
        error instanceof ChatModelAuthError ||
        error instanceof ChatModelBadRequestError ||
        error instanceof ChatModelForbiddenError ||
        error instanceof ChatModelRateLimitError ||
        error instanceof ChatModelPaymentRequiredError ||
        error instanceof URLNotAllowedError ||
        error instanceof RequestCancelledError ||
        error instanceof ExtensionConflictError ||
        error instanceof MaxFailuresReachedError
      ) {
        throw error;
      }
      context.consecutiveFailures++;
      logger.error(`Failed to execute planner: ${error}`);
      if (context.consecutiveFailures >= context.options.maxFailures) {
        throw new MaxFailuresReachedError(t('exec_errors_maxFailuresReached'), error);
      }
      return null;
    }
  }

  /** Runs one navigator step and charges the failure budget: failed results and errors cost, done resets. */
  private async navigate(getState: () => Promise<HumanMessage>): Promise<NavigatorStep> {
    const context = this.context;
    const idle: NavigatorStep = { done: false, errored: false, outcome: null };
    try {
      if (context.paused || context.stopped) {
        return idle;
      }
      console.log(`\n[Navigator] ── invoking LLM ── step=${context.nSteps + 1}  ${new Date().toISOString()}`);
      const navOutput = await this.navigator.execute(await getState());
      if (context.paused || context.stopped) {
        return idle;
      }
      context.nSteps++;
      if (navOutput.error) {
        throw new Error(navOutput.error);
      }

      const results = context.actionResults;
      const lastWaitingResult = [...results].reverse().find(r => r.isWaitingForHuman);
      if (lastWaitingResult) {
        context.waitingForHuman = true;
        let questionText = lastWaitingResult.extractedContent || 'The agent needs your input.';
        try {
          const details = JSON.parse(lastWaitingResult.extractedContent || '{}');
          if (details.question) questionText = details.question;
        } catch {
          // Plain-text question.
        }
        context.humanQuestion = questionText;
        logger.info(`Agent is waiting for human: ${context.humanQuestion}`);
        return idle;
      }

      const done = navOutput.result?.done === true;
      const latest = [...results].reverse().find(result => result.validated !== 'not_applicable');
      const outcome = latest?.validated ?? null;
      if (done) {
        context.consecutiveFailures = 0;
      } else if (outcome === 'passed') {
        // The loop refills the failure budget when the step was new (recordStep).
      } else if (outcome === 'failed' && latest?.executionStatus === 'threw' && isStaleElementError(latest.error ?? '')) {
        // The page replaced the element after it was read: not the agent's failure, so it costs nothing from the failure budget.
        logger.info(`Target changed under the action; re-reading the page: ${latest.error}`);
      } else if (outcome === 'failed' && latest?.executionStatus === 'threw' && dispatchGuard(latest.error ?? '')) {
        // An actionability guard refused the dispatch (covered, hidden, moving, disabled, read-only): nothing reached
        // the page, so nothing executed and failed. The model is told what blocked it and picks another way.
        logger.info(`Action refused before dispatch (${dispatchGuard(latest.error ?? '')}): ${latest.error}`);
      } else if (outcome === 'failed') {
        const failureDetail = latest?.failureReason ?? latest?.error ?? 'failed';
        // The site's connection failing costs half: the model gets room to try another way, and six in a row still
        // end the task.
        context.consecutiveFailures += latest?.executionStatus === 'threw' && isPageSideError(latest.error ?? '') ? 0.5 : 1;
        logger.warning(`Navigator action failed (${context.consecutiveFailures}/${context.options.maxFailures}): ${failureDetail}`);
        if (context.consecutiveFailures >= context.options.maxFailures) {
          throw new MaxFailuresReachedError(t('exec_errors_maxFailuresReached'), failureDetail);
        }
      } else if (outcome === 'unknown') {
        logger.info(`Navigator action did not validate: ${latest?.failureReason ?? 'no observable change'}`);
      }
      return { done, errored: false, outcome };
    } catch (error) {
      logger.error(`Failed to execute step: ${error}`);
      if (
        error instanceof ChatModelAuthError ||
        error instanceof ChatModelBadRequestError ||
        error instanceof ChatModelForbiddenError ||
        error instanceof ChatModelRateLimitError ||
        error instanceof ChatModelPaymentRequiredError ||
        error instanceof URLNotAllowedError ||
        error instanceof RequestCancelledError ||
        error instanceof ExtensionConflictError ||
        error instanceof MaxFailuresReachedError
      ) {
        throw error;
      }
      context.consecutiveFailures++;
      if (context.consecutiveFailures >= context.options.maxFailures) {
        throw new MaxFailuresReachedError(t('exec_errors_maxFailuresReached'), error);
      }
      return { done: false, errored: true, outcome: null };
    }
  }

  private async shouldStop(): Promise<boolean> {
    if (this.context.stopped) {
      logger.info('Agent stopped');
      return true;
    }

    // An unanswered question does not hold the browser forever: after the deadline the task is saved and a later
    // answer resumes it.
    const waitStarted = Date.now();
    const answerDeadlineMs = (this.generalSettings?.humanWaitMinutes ?? 10) * 60_000;
    while (this.context.paused || this.context.waitingForHuman) {
      await new Promise(resolve => setTimeout(resolve, 200));
      if (this.context.stopped) {
        return true;
      }
      if (this.context.waitingForHuman && !this.context.paused && Date.now() - waitStarted > answerDeadlineMs) {
        await this.interrupt(t('exec_task_waitingForAnswer'));
        return true;
      }
    }

    if (this.context.consecutiveFailures >= this.context.options.maxFailures) {
      logger.error(`Stopping due to ${this.context.options.maxFailures} consecutive failures`);
      return true;
    }

    return false;
  }

  async cancel(): Promise<void> {
    this.context.stop();
  }

  async resume(): Promise<void> {
    this.context.resume();
    await this.context.emitEvent(Actors.SYSTEM, ExecutionState.TASK_RESUME, t('exec_task_resumed'));
  }

  async pause(): Promise<void> {
    this.context.pause();
    await this.context.emitEvent(Actors.SYSTEM, ExecutionState.TASK_PAUSE, t('exec_task_pause'));
  }

  /** Stops the task without finishing it, for a reason outside the agent (panel or tab closed, no answer); it stays resumable. */
  async interrupt(reason: string): Promise<void> {
    this.context.interruption = reason;
    this.context.stop();
  }

  /**
   * A failure counts against this domain's playbook only when the playbook was shown in this task and the failure is
   * the agent's own (the step limit, the failure budget, a planner that kept repeating goals). A provider outage, an
   * auth, billing or bad-request error, a rate limit or a cancelled task says nothing about the site.
   */
  private async demoteSiteSkill(cause?: unknown): Promise<void> {
    const agentsOwn = cause === undefined || cause instanceof MaxFailuresReachedError || cause instanceof MaxStepsReachedError;
    if (!this.context.taskStartUrl || !this.context.siteSkillNote || !agentsOwn) return;
    await SiteSkills.demote(this.context.taskStartUrl).catch(() => undefined);
  }

  isRunning(): boolean {
    return this.running;
  }

  /** An answer given after the task stopped waiting; applied once the saved task is restored. */
  /** A message from the user can grant what an intent check refused (the agent asks, the user says yes); ask again. */
  private forgetRefusedIntents(): void {
    for (const [key, asked] of this.context.intentDecisions) if (!asked) this.context.intentDecisions.delete(key);
  }

  /** Shows a download of this task in both agents' state: the file name, never its local path. */
  noteDownload(item: Pick<chrome.downloads.DownloadItem, 'id' | 'filename' | 'url' | 'finalUrl' | 'totalBytes' | 'state' | 'danger' | 'error'>): void {
    const source = item.finalUrl || item.url;
    const name = (item.filename || source.split(/[?#]/)[0]).split(/[\\/]/).pop() || 'file';
    const size = item.totalBytes > 0 ? `, ${Math.max(1, Math.round(item.totalBytes / 1024))} KB` : '';
    const status =
      item.danger && !['safe', 'accepted'].includes(item.danger)
        ? 'held by Chrome as possibly dangerous; only the user can keep it'
        : item.state === 'complete'
          ? 'saved'
          : item.state === 'interrupted'
            ? `failed (${item.error ?? 'interrupted'})`
            : 'downloading';
    this.context.downloads.set(item.id, `${name} from ${hostOf(source) || source.slice(0, 60)}${size}: ${status}`);
  }

  setPendingAnswer(response: string, secrets: string[] = []): void {
    this.pendingAnswer = { response, secrets };
  }

  /** Shows the question the task is waiting on again (a reconnected or reopened side panel). */
  reemitQuestion(): void {
    const question = this.context.pendingQuestion;
    if (this.context.waitingForHuman && question) {
      void this.context.emitEvent(Actors.NAVIGATOR, ExecutionState.ACT_ASK_HUMAN, question.details ?? question.question);
    }
  }

  private async endInterrupted(task: string): Promise<void> {
    await this.saveCheckpoint(task, this.context.waitingForHuman ? 'waiting_human' : 'paused');
    await this.context.emitEvent(Actors.SYSTEM, ExecutionState.TASK_PAUSE, this.context.interruption ?? t('exec_task_pause'));
  }

  /** The pending question's type (confirmation, permission, choice …), from its details. */
  private questionType(): string {
    const pending = this.context.pendingQuestion;
    if (!pending) return '';
    try {
      const details = JSON.parse(pending.details ?? '{}') as { type?: string; actionType?: string; options?: unknown[] };
      if (details.type === 'permission') return 'permission';
      const options = (details.options ?? []).map(option => String(option).trim().toLowerCase());
      if (details.actionType === 'confirmation' || details.type === 'confirmation' || (options.length === 2 && options.includes('yes') && options.includes('no'))) return 'confirmation';
      return String(details.type ?? pending.type ?? '');
    } catch {
      return pending.type ?? '';
    }
  }

  /** `secrets` are values the user typed into password fields; they never appear in traces. */
  async submitHumanResponse(response: string, secrets: string[] = []): Promise<void> {
    for (const secret of secrets) registerSecret(secret);
    logger.info(`Submitting human response: ${response}`);
    const commitKey = this.context.pendingQuestion?.commitKey;
    const asked = this.context.pendingQuestion?.question ?? '';
    const kind = this.questionType();
    // A qualified yes ("yes, but change the subject first") is neither: the change comes first, then a new question.
    if (commitKey && isApproval(response, asked)) this.context.approvedCommitKey = commitKey;
    else if (commitKey && !isQualifiedYes(response)) this.context.declinedCommitKeys.add(commitKey);
    // The agent's own yes/no question ("Do you want me to send this email?"): a yes covers the action it names; any
    // other answer is not a yes. A live run read "format the email" as approval and sent the mail.
    // A hand-off ("solve the CAPTCHA, then tell me to proceed") names no action, so "done" to it is not a "no".
    const confirming = kind !== 'permission' && !isHandoffQuestion(asked) && (!!commitKey || kind === 'confirmation' || YES_NO_QUESTION.test(asked));
    this.context.approvedQuestion = confirming && !commitKey && isApproval(response, asked) ? asked : null;
    const instruction = confirming && !isApproval(response, asked) && !/^\s*(no|nope|don'?t|do not|stop|cancel)\b/i.test(response);
    this.context.reconfirm = instruction ? { question: asked, answer: response, rewrites: 0 } : null;
    this.context.yesPending = this.context.approvedQuestion;
    this.context.pendingQuestion = null;
    this.forgetRefusedIntents();
    const host = hostOf(this.context.promptState?.url) || (this.resumedHost ?? '');
    for (const [placeholder, value] of this.context.messageManager.addHumanAnswer(response, secrets)) {
      this.context.secrets.set(placeholder, { value, host });
    }
    // Kept out of the user's own words, so no guard ever reads the agent's question as something the user said.
    if (instruction) {
      this.context.messageManager.addSystemNote(
        `The user's answer above is not a yes to the question "${asked.slice(0, 200)}". Do not do what that question asked about. Do what the answer says, then ask again before doing it.`,
      );
    }
    this.context.blockedState = null;
    // The user's answer is new information: goals that failed before may work with it.
    this.goalRepeats.progress();
    this.novelty.progress();
    this.context.waitingForHuman = false;
    this.context.humanQuestion = null;
    // Emit resume event
    this.context.emitEvent(Actors.SYSTEM, ExecutionState.TASK_RESUME, 'Human response received');
  }

  async cleanup(): Promise<void> {
    try {
      // Flush any pending batched telemetry to DB
      this.context.messageManager.flushTokenUsage();
      await this.context.browserContext.cleanup();
    } catch (error) {
      logger.error(`Failed to cleanup browser context: ${error}`);
    }
  }

  async getCurrentTaskId(): Promise<string> {
    return this.context.taskId;
  }

  /**
   * Replays a saved history of actions with error handling and retry logic.
   *
   * @param history - The history to replay
   * @param maxRetries - Maximum number of retries per action
   * @param skipFailures - Whether to skip failed actions or stop execution
   * @param delayBetweenActions - Delay between actions in seconds
   * @returns List of action results
   */
  async replayHistory(
    sessionId: string,
    maxRetries = 3,
    skipFailures = true,
    delayBetweenActions = 2.0,
  ): Promise<ActionResult[]> {
    const results: ActionResult[] = [];
    const replayLogger = createLogger('Executor:replayHistory');

    logger.info('replay task', this.tasks[0]);

    try {
      const historyFromStorage = await chatHistoryStore.loadAgentStepHistory(sessionId);
      if (!historyFromStorage) {
        throw new Error(t('exec_replay_historyNotFound'));
      }

      const history = JSON.parse(historyFromStorage.history) as AgentStepHistory;
      if (history.history.length === 0) {
        throw new Error(t('exec_replay_historyEmpty'));
      }
      logger.debug(`🔄 Replaying history: ${JSON.stringify(history, null, 2)}`);
      this.context.emitEvent(Actors.SYSTEM, ExecutionState.TASK_START, this.context.taskId);

      for (let i = 0; i < history.history.length; i++) {
        const historyItem = history.history[i];

        // Check if execution should stop
        if (this.context.stopped) {
          replayLogger.info('Replay stopped by user');
          break;
        }

        // Execute the history step with enhanced method that handles all the logic
        const stepResults = await this.navigator.executeHistoryStep(
          historyItem,
          i,
          history.history.length,
          maxRetries,
          delayBetweenActions * 1000,
          skipFailures,
        );

        results.push(...stepResults);

        // If stopped during execution, break the loop
        if (this.context.stopped) {
          break;
        }
      }

      if (this.context.stopped) {
        await this.context.emitEvent(Actors.SYSTEM, ExecutionState.TASK_CANCEL, t('exec_replay_cancel'));
      } else {
        await this.context.emitEvent(Actors.SYSTEM, ExecutionState.TASK_OK, t('exec_replay_ok'));
      }
    } catch (error) {
      const errorMessage = formatExecutionError(error);
      replayLogger.error(`Replay failed: ${errorMessage}`);
      await this.context.emitEvent(Actors.SYSTEM, ExecutionState.TASK_FAIL, t('exec_replay_fail', [errorMessage]));
    }

    return results;
  }
}
