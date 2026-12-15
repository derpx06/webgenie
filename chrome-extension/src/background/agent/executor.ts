import type { BaseChatModel } from '@langchain/core/language_models/chat_models';
import { ActionResult, AgentContext, type AgentOptions, type AgentOutput } from './types';
import { HumanMessage } from '@langchain/core/messages';
import { t } from '@extension/i18n';
import { NavigatorAgent, NavigatorActionRegistry } from './agents/navigator';
import { PlannerAgent, type PlannerOutput } from './agents/planner';
import type { ToolMode } from './agents/base';
import { NavigatorPrompt } from './prompts/navigator';
import { PlannerPrompt } from './prompts/planner';
import { screenshotParts } from './prompts/base';
import { createLogger } from '@src/background/log';
import { credentialsInTask, record, redactSecrets, registerSecret, setTraceContext } from '@src/background/trace';
import { endsOnUnsubmittedChoice, endsOnOpenedPanel, endsOnBlockedPage, pricesOutsideTaskRange, absenceUnderexplored, claimedUnavailable, claimsUnactedSuccess, successContradictedByPage, missingRequirements, absenceUnread, answerGaps, doneEvidence, givesUpUnseen, type RequirementProblem, requirementProblems, reportedValues, requirementKey, unbackedValues, uncalculatedAnswer } from './validation/done-evidence';
import MessageManager from './messages/service';
import type BrowserContext from '../browser/context';
import { ActionBuilder } from './actions/builder';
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
  TaskCheckpointStore,
  TraceStore,
  getReplanDecision,
  isCheckpointResumable,
  shouldForceReplanAfterResume,
  type PlannerRequirement,
  type TaskCheckpoint,
} from './contracts';
import { ensureBrowserObservation, viewportText } from './validation/observation';
import { dispatchGuard, echoesActionResult, hostOf, inventedPersonalData, isApproval, isQualifiedYes, personalDataSources, isPageSideError, isStaleElementError } from './validation/service';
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
  'search-only': named => `the evidence for these applied requirements is the search or its results, not a filter or sort the site applied: ${named}. Search text does not filter results. Apply each with the site's filter or sort controls (open a collapsed filter section if needed) and record the selected option, chip, sort label or URL parameter as evidence; mark it not_available only when the site offers no such control.`,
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

/** One navigator step as the loop sees it: completion claimed, no usable action, and the last validation outcome. */
interface NavigatorStep {
  done: boolean;
  errored: boolean;
  outcome: ValidationStatus | null;
}

export interface ExecutorExtraArgs {
  plannerLLM?: BaseChatModel;
  navigatorToolMode?: ToolMode;
  plannerToolMode?: ToolMode;
  /** The user's backup model, used by either role whose own provider fails for the rest of the task. */
  fallbackLLM?: BaseChatModel;
  fallbackToolMode?: ToolMode;
  agentOptions?: Partial<AgentOptions>;
  generalSettings?: GeneralSettingsConfig;
}

/** A question that asks the user to approve something the agent is about to do. */
/** A yes/no question by its form: its last sentence opens with an auxiliary verb ("Should I send it?"), not "What"/"Which". */
export const YES_NO_QUESTION = /(^|[.!?:]\s+)(do|does|did|should|shall|can|could|may|would|will|is|are|am|ok(ay)?|ready|want|shall)\b[^?]*\?\s*$/i;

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
  /** A goal was planned five times without progress: the planner was told to finish, and its done is accepted as it is. */
  private mustFinish = false;
  /** A steering note arrived since the last plan; the next decision re-plans with it. */
  private steered = false;
  /** Navigator steps since the last plan that did not validate as passed. */
  private unpassedSinceLastPlan = 0;
  /** The last plan moved a requirement from applied back to pending. */
  private requirementReopened = false;
  /** A done whose applied requirements the evidence does not back was sent back once, for all of them together. */
  private requirementProblemRefused = false;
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
  /** An answer of absence resting on one kind of route was sent back once; once per task. */
  private absenceRoutesRefused = false;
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
    this.plannerPrompt = new PlannerPrompt(tools, context.options.askLevel, context.options.research, style);

    // Initialize agents with their respective prompts
    this.navigator = new NavigatorAgent(navigatorActionRegistry, {
      chatLLM: navigatorLLM,
      context: context,
      prompt: this.navigatorPrompt,
      toolMode: extraArgs?.navigatorToolMode,
      fallback: extraArgs?.fallbackLLM && { chatLLM: extraArgs.fallbackLLM, toolMode: extraArgs.fallbackToolMode },
    });

    this.planner = new PlannerAgent({
      chatLLM: plannerLLM,
      context: context,
      prompt: this.plannerPrompt,
      toolMode: extraArgs?.plannerToolMode,
      fallback: extraArgs?.fallbackLLM && { chatLLM: extraArgs.fallbackLLM, toolMode: extraArgs.fallbackToolMode },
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
    this.context.approvedQuestion = null;
    this.context.reconfirm = null;
    this.context.messageManager.addSteering(note);
    this.steered = true;
    this.goalRepeats.progress();
    this.mustFinish = false;
  }

  addFollowUpTask(task: string): void {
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
    this.context.brief = null;
    this.context.planOutline = [];
    this.context.requirementRefusals = 0;
    this.context.requirementReopens.clear();
    this.context.leavingAppliedChecked = false;
    this.context.absenceChecked = false;
    this.absenceRoutesRefused = false;
    this.requirementProblemRefused = false;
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
    // The answer's prices are all outside the range the task states (picked a $9.99 item for "$15 to $20").
    if (!this.priceRefused && !this.doneReportedFailure && pricesOutsideTaskRange(this.tasks[this.tasks.length - 1] ?? '', answer)) {
      this.priceRefused = true;
      return this.refuseCompletion(planOutput, 'Not done: the task states a price range, and every price in the answer is outside it. Go back to the results, pick an item whose price is inside the range (set the site\'s price filter or sort by price), check its price on the page, and finish with that one; if no item is inside the range, say so plainly instead of choosing another.');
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
    // The page the task ends on refuses the browser, and the answer does not say so.
    if (!this.blockedRefused && !this.doneReportedFailure && endsOnBlockedPage(context, answer)) {
      this.blockedRefused = true;
      return this.refuseCompletion(planOutput, 'Not done: the current page is an access-denied or block page, not the site\'s content. Reach the same information another way (the site\'s home page and its own navigation, a web search that names the site, or the same page from a different link), and if every route is blocked, say plainly in the answer that the site blocked access.');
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
      return this.refuseCompletion(planOutput, `Not done: these requirements are still pending: ${pending.join('; ')}. Apply each with the site's sort or filter controls and check that the page shows it applied, or mark it not_available with the reason.`);
    }
    // Every applied requirement whose evidence does not back it, each with its first problem, in one send-back: a
    // filter that is both search-only and inexact must not eat three of the task's refusals.
    const problems = this.requirementProblemRefused ? [] : requirementProblems(context, requirements);
    if (problems.length > 0) {
      this.requirementProblemRefused = true;
      record({ level: 'info', kind: 'span', component: 'Executor', msg: 'requirement.problem', data: { problems: problems.map(entry => entry.problem) } });
      return this.refuseCompletion(planOutput, requirementProblemNote(problems));
    }
    // A task that sets constraints, finished with none listed: nothing was ever checked against the page.
    if (!this.coverageRefused && missingRequirements(this.tasks[this.tasks.length - 1] ?? '', requirements)) {
      this.coverageRefused = true;
      return this.refuseCompletion(planOutput, 'Not done: the task sets constraints (a filter, a sort, a bound, a count, an attribute or a final action) but no requirement was ever listed. List each one as its own requirement (one constraint per entry, never joined with "and"), check each against the current page, apply what is missing with the site\'s own controls, and finish only when the page shows each one.');
    }
    // "Not available" after one look: the control is often in a collapsed section, a "more filters" panel or another menu.
    const unavailable = claimedUnavailable(requirements);
    if (!this.unavailableRefused && unavailable.length > 0) {
      this.unavailableRefused = true;
      return this.refuseCompletion(planOutput, `Not done: you marked these requirements not_available: ${unavailable.map(item => item.requirement).join('; ')}. Before finishing, look once more: open the filter panel, a "more filters" or "advanced" section, a sort menu, a slider or date control (use keys or a drag when a field takes no text), and relax a filter that gave zero results instead of stopping. Keep not_available only if no control for it exists after that, and say which ones you checked.`);
    }
    // "Not found" said about a results page nobody read.
    if (!context.absenceChecked && absenceUnread(context, answer, this.doneReportedFailure)) {
      context.absenceChecked = true;
      return this.refuseCompletion(planOutput, 'The answer says something is missing, but the current page was not read. Before concluding, read it: find_in_page with the key term of the task, or read_page, then decide from what it returns.');
    }
    // "Nothing like that exists" after one kind of route: a search that came back empty says something about that
    // search. One send-back, then the answer stands however many routes were tried.
    if (!this.absenceRoutesRefused && absenceUnderexplored(context, answer, context.options.absenceRouteKinds)) {
      this.absenceRoutesRefused = true;
      const tried = [...context.ledger.emptyRouteKinds()].join(', ') || 'none';
      return this.refuseCompletion(planOutput, `Not done: the answer says nothing matches, but only ${tried} came back empty, which says something about that route and not about the site. Try one different kind of route for the same thing — the site's own categories or filters on a listing, a different search wording, the site's A-Z or sitemap, or a web search that names the site — and finish with absence only if that one comes back empty too, or a filtered listing states zero results.`);
    }
    // An answer that reports the search instead of what it found, or that leaves the value the task asks for unsaid.
    const gaps = this.answerGapRefused ? [] : answerGaps(this.tasks[this.tasks.length - 1] ?? '', answer);
    if (gaps.length > 0) {
      this.answerGapRefused = true;
      return this.refuseCompletion(planOutput, `Not done: the answer does not carry what the task asks for: ${gaps.join('; and ')}. Answer with the values themselves as the page writes them (names, numbers, prices with their currency, dates, counts), every part of the task and as many items as it asks for, one per line when there are several; read them from the page if they are not known yet, and for anything the page does not give, say plainly that it does not.`);
    }
    // A count, total or ranking worked out in the model's head: one send-back to do it with calculate.
    if (!this.uncalculatedRefused && !this.doneReportedFailure && !context.options.research && uncalculatedAnswer(this.tasks[this.tasks.length - 1] ?? '', answer, context.calculated, context.findings.length)) {
      this.uncalculatedRefused = true;
      return this.refuseCompletion(planOutput, 'Not done: the answer counts, totals, averages or ranks values, and calculate was never called. Pass every value you collected (from your findings and the pages, one item each with its label) to calculate, with threshold if the task compares to a number, and answer from its result.');
    }
    // Values in the answer that no page has shown, with no claim of this task ever checked against one. Untrue answers
    // were 6 of the 27 judged failures in the reviewed round: cheap in steps, fatal in judging.
    const unbacked = this.unevidencedRefused ? [] : unbackedValues(context, answer, this.doneReportedFailure);
    if (unbacked.length > 0) {
      this.unevidencedRefused = true;
      return this.refuseCompletion(planOutput, `Not done: the answer states ${unbacked.slice(0, 5).map(value => JSON.stringify(value)).join(', ')}, which the current page does not show, and no claim in this task was ever checked against a page. Go to the page that shows each value, read it (read_page or find_in_page) and call assert with the claim and the page's own words for it; report nothing an assert did not pass.`);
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
    const unmet = requirements
      .filter(item => item.status === 'pending' || item.status === 'not_available')
      .map(item => (item.status === 'not_available' ? `${item.requirement} (not available on this site${item.evidence ? `: ${item.evidence}` : ''})` : item.requirement));
    const notApplied = unmet.length > 0 ? `\n\n${t('exec_requirements_notApplied', [unmet.join('; ')])}` : '';
    context.finalAnswer = answer ? `${answer}${notApplied}` : null;
    return 'complete';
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
    if (!finalAnswer || !pageRead || !promptState || promptState.url !== pageRead.url) return;
    const read = pageRead.text.toLowerCase();
    const values = reportedValues(finalAnswer).filter(value => value.length >= 3 && read.includes(value));
    const onScreen = viewportText(promptState).toLowerCase();
    if (values.length === 0 || values.some(value => onScreen.includes(value))) return;
    try {
      const page = await this.context.browserContext.getCurrentPage();
      if (page.url() !== pageRead.url) return;
      // Longest first: a longer value is less likely to match somewhere else on the page.
      for (const value of values.sort((a, b) => b.length - a.length).slice(0, 3)) {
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
    await this.context.messageManager.loadFromSession();
    await this.context.messageManager.loadWorkingMemory();
    const taskText = this.tasks[this.tasks.length - 1];
    this.context.messageManager.addTask(taskText);
    setTraceContext({ taskId: this.context.taskId, step: 0 });

    // Reset the step counter
    const context = this.context;
    context.nSteps = 0;
    context.interruption = null;
    // A cancel that reached a task already finishing (final run L3: the follow-up was sent the moment the answer arrived)
    // must not cancel the follow-up: every run starts un-stopped, with a fresh abort signal.
    if (context.stopped) {
      context.stopped = false;
      context.controller = new AbortController();
    }
    this.running = true;
    const allowedMaxSteps = this.context.options.maxSteps;
    await this.restoreCheckpointIfPresent(taskText);
    if (this.pendingAnswer) {
      const { response, secrets } = this.pendingAnswer;
      this.pendingAnswer = null;
      await this.submitHumanResponse(response, secrets);
    }

    this.context.routeSteps = [];
    this.context.routeNote = undefined;
    this.context.siteSkillNote = undefined;
    this.context.personalNote = undefined;
    this.context.searchUrls.clear();
    // Findings belong to one task; a follow-up refers to earlier answers through the task archive.
    this.context.findings = [];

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

    if (this.generalSettings?.enableTracing && this.generalSettings.langsmithApiKey) {
      try {
        const client = new Client({
          apiKey: this.generalSettings.langsmithApiKey,
          apiUrl: this.generalSettings.langsmithEndpoint || 'https://api.smith.langchain.com',
        });

        if (typeof globalThis.process !== 'undefined' && globalThis.process.env) {
          globalThis.process.env.LANGSMITH_TRACING = 'true';
          globalThis.process.env.LANGSMITH_ENDPOINT = this.generalSettings.langsmithEndpoint || 'https://api.smith.langchain.com';
          globalThis.process.env.LANGSMITH_API_KEY = this.generalSettings.langsmithApiKey;
          globalThis.process.env.LANGSMITH_PROJECT = this.generalSettings.langsmithProject || 'web-surfer';
          globalThis.process.env.LANGCHAIN_TRACING_V2 = 'true';
          globalThis.process.env.LANGCHAIN_API_KEY = this.generalSettings.langsmithApiKey;
          globalThis.process.env.LANGCHAIN_PROJECT = this.generalSettings.langsmithProject || 'web-surfer';
          globalThis.process.env.LANGCHAIN_CALLBACKS_BACKGROUND = 'false';
        }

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
      for (step = context.nSteps; step < allowedMaxSteps; step = context.nSteps) {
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
          latestPlanOutput = await this.runPlanner(getStepState);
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
        }

        const findingsBefore = context.findings.length;
        const navigatorStep = await this.navigate(getStepState);
        navigatorDone = navigatorStep.done;
        navigatorErrored = navigatorStep.errored;
        // Unknown and failed both mean the page did not confirm the action; passed resets the streak.
        if (navigatorStep.outcome === 'passed') unvalidatedSteps = 0;
        else if (navigatorStep.outcome === 'failed' || navigatorStep.outcome === 'unknown') unvalidatedSteps++;
        if (navigatorStep.outcome !== 'passed') this.unpassedSinceLastPlan++;
        const stepRecord = navigatorErrored ? { stalled: false, fresh: false } : this.recordStep();
        stalled = stepRecord.stalled;
        // Progress: a validated action this task had not done on that layout before, or a new finding. Repeating a
        // search or reopening a page validates too, but is not new.
        const here = this.hereNow();
        // The page a finding came off is worth returning to, and the route that led there gave something.
        if (here && context.findings.length > findingsBefore) {
          context.ledger.findingSaved(here.url, here.fingerprint, context.findings[context.findings.length - 1]);
        }
        if ((navigatorStep.outcome === 'passed' && stepRecord.fresh) || context.findings.length > findingsBefore) {
          this.goalRepeats.progress();
          context.ledger.progressed(context.nSteps);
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
          logger.warning(`Progress stalled: the same actions repeated on an unchanged page (stalls ${context.stalls}/${context.options.maxStalls})`);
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
        await this.context.emitEvent(Actors.SYSTEM, ExecutionState.TASK_FAIL, await this.withLastAnswer(t('exec_errors_maxStepsReached'), 'the step limit is reached'));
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
        await this.context.emitEvent(Actors.SYSTEM, ExecutionState.TASK_FAIL, await this.withLastAnswer(t('exec_task_fail', [failureMessage]), failureMessage));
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
        await this.saveCheckpoint(this.tasks[this.tasks.length - 1], 'failed');
        await this.demoteSiteSkill(error);
        const errorMessage = formatExecutionError(error);
        const friendly = friendlyFailureKey(error);
        const failText = (friendly ? `${t(friendly)}\n\n` : '') + t('exec_task_fail', [errorMessage]);
        await this.context.emitEvent(Actors.SYSTEM, ExecutionState.TASK_FAIL, error instanceof MaxFailuresReachedError ? await this.withLastAnswer(failText, errorMessage) : failText);

        // Track task failure with detailed error categorization
        const errorCategory = analytics.categorizeError(error instanceof Error ? error : errorMessage);
        void analytics.trackTaskFailed(this.context.taskId, errorCategory);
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
  private recordStep(): { stalled: boolean; fresh: boolean } {
    const record = this.context.history.history[this.context.history.history.length - 1];
    let actions = 'null';
    try {
      actions = JSON.stringify((JSON.parse(record?.modelOutput || '{}') as { action?: unknown }).action ?? null);
    } catch {
      // Unparseable output is not a repeat.
    }
    if (actions === 'null') return { stalled: false, fresh: false };
    const key = `${actions}|${this.context.activeObservation?.layoutFingerprint ?? ''}`;
    const fresh = !this.stepKeys.includes(key);
    this.stepKeys.push(key);
    return { stalled: stalledOn(this.stepKeys), fresh };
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
    if (newlyApplied || this.context.findings.length > findingsBefore) {
      this.goalRepeats.progress();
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
  private async withLastAnswer(failText: string, reason: string): Promise<string> {
    if (!this.planner || this.context.stopped) return failText;
    try {
      const note = `The task is stopping now: ${reason}. This is the last planner call: set done=true with the best answer the steps, findings and page give, including every requested value found, and say plainly what blocked the rest. Plan no further actions.`;
      this.context.actionResults = [new ActionResult({ executed: false, validated: 'unknown', failureReason: note, extractedContent: note, includeInMemory: true })];
      const answer = (await this.planner.execute(await this.buildStepState())).result?.final_answer?.trim();
      return answer ? `${answer}\n\n${failText}` : failText;
    } catch (error) {
      logger.warning(`No last answer after the failure budget ended the task: ${error}`);
      return failText;
    }
  }

  /** The current page state. The previous step's action results are rendered into it once, then cleared. */
  private async buildStepState(): Promise<HumanMessage> {
    const state = await this.navigatorPrompt.getUserMessage(this.context);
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
    if (commitKey && isApproval(response)) this.context.approvedCommitKey = commitKey;
    else if (commitKey && !isQualifiedYes(response)) this.context.declinedCommitKeys.add(commitKey);
    // The agent's own yes/no question ("Do you want me to send this email?"): a yes covers the action it names; any
    // other answer is not a yes. A live run read "format the email" as approval and sent the mail.
    const confirming = kind !== 'permission' && (!!commitKey || kind === 'confirmation' || YES_NO_QUESTION.test(asked));
    this.context.approvedQuestion = confirming && !commitKey && isApproval(response) ? asked : null;
    const instruction = confirming && !isApproval(response) && !/^\s*(no|nope|don'?t|do not|stop|cancel)\b/i.test(response);
    this.context.reconfirm = instruction ? { question: asked, answer: response, rewrites: 0 } : null;
    this.context.yesPending = this.context.approvedQuestion;
    this.context.pendingQuestion = null;
    this.forgetRefusedIntents();
    const host = hostOf(this.context.promptState?.url);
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
