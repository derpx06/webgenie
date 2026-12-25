import { t } from '@extension/i18n';
import { BaseAgent, type BaseAgentOptions, type ExtraAgentOptions } from './base';
import { createLogger } from '@src/background/log';
import type { AgentOutput } from '../types';
import { Actors, ExecutionState } from '../event/types';
import { handleAgentError, isFatalAgentError } from './utils/error-handler';
import { preparePlannerMessages, cleanPlannerOutput, createPlannerParseFallbackOutput } from './planner/utils';
import { ContextBuilder } from '../memory';
import type { HumanMessage } from '@langchain/core/messages';
import { plannerLLMOutputSchema, type NextStepContract, type PlannerLLMOutput, type PlanningMode } from '../contracts';
import { buildToolDefinitions, buildToolValidators } from '../actions/builder';
import type { ActionSchema } from '../actions/schemas';
import { ResponseParseError } from './errors';
import { mergeRequirements, userChanges } from '../validation/done-evidence';

const logger = createLogger('PlannerAgent');

export const planToolSchema: ActionSchema = {
  name: 'plan',
  irreversible: 'never',
  description:
    'Report whether the user task is complete and, if it is not, the next phase for the browser navigator. Call it exactly once.',
  schema: plannerLLMOutputSchema,
};

const PLAN_TOOLS = buildToolDefinitions([planToolSchema]);
// Asked for on every requirement, because models leave optional fields out; a plan without it is still accepted, so
// forgetting it never costs a re-ask.
(PLAN_TOOLS[0].function.parameters as { properties: { requirements: { items: { required: string[] } } } }).properties.requirements.items.required.push('evidence');
const PLAN_VALIDATORS = buildToolValidators([planToolSchema]);
export type PlannerOutput = PlannerLLMOutput & {
  mode?: PlanningMode;
  next_step_contract?: NextStepContract | null;
};

export class PlannerAgent extends BaseAgent<PlannerOutput> {
  private lastBroadcastPlan = '';

  constructor(options: BaseAgentOptions, extraOptions?: Partial<ExtraAgentOptions>) {
    super(options, { ...extraOptions, id: 'planner' });
  }

  /** `seeImage` keeps a screenshot in the state for this call even when the planner does not get images otherwise. */
  async execute(state: HumanMessage, { seeImage = false }: { seeImage?: boolean } = {}): Promise<AgentOutput<PlannerOutput>> {
    try {
      this.context.emitEvent(Actors.PLANNER, ExecutionState.STEP_START, 'Planning...');

      const contextPacket = ContextBuilder.buildContextPacket(this.context, this.prompt.getSystemMessage(), state, 'planner');

      const plannerMessages = preparePlannerMessages(
        contextPacket,
        this.context.options.useVision,
        this.context.options.useVisionForPlanner || seeImage,
      );

      // One tool set for the whole task: providers cache tools ahead of the system prompt, so swapping the plan tool once
      // the brief existed invalidated the planner's whole prefix on every later call. A re-sent brief is ignored below.
      const changes = userChanges(this.context);
      const { calls } = await this.invokeWithTools(plannerMessages, PLAN_TOOLS, PLAN_VALIDATORS);
      // The user answered a confirmation with something to do first: until it is asked again, finishing is not the
      // model's call. Its done becomes that work and the question, decided here (twice at most, so it cannot loop).
      const pendingAsk = this.context.reconfirm;
      const raw = calls[0].args as unknown as PlannerLLMOutput;
      if (pendingAsk && raw.done && pendingAsk.rewrites < 2) {
        pendingAsk.rewrites++;
        calls[0].args = {
          ...raw,
          done: false,
          final_answer: undefined,
          final_phase: false,
          macro_objective: 'FORM_FILL',
          next_goal: `Do what the user asked in their answer ("${pendingAsk.answer.slice(0, 200)}") on the page, then ask them again with ask_human: "${pendingAsk.question.slice(0, 200)}"`,
        } as unknown as typeof calls[0]['args'];
      }

      const transcript = this.context.messageManager.getTranscript();
      const latestTask = transcript.map(entry => entry.type).lastIndexOf('task');
      const cleanedPlan = cleanPlannerOutput(calls[0].args as unknown as PlannerLLMOutput, {
        goal: this.context.messageManager.latestTask(),
        currentObservation: this.context.activeObservation ?? null,
        userAnswered: transcript.slice(latestTask + 1).some(entry => entry.type === 'human_answer'),
      });

      // Save macro objective to context
      if (!cleanedPlan.done && cleanedPlan.macro_objective) {
        this.context.lastMacroObjective = cleanedPlan.macro_objective;
      }
      this.context.currentContract = cleanedPlan.next_step_contract ?? null;
      // The brief is the user's request as first understood, written once. Answers reach the planner as their own
      // messages; letting a plan rewrite the brief after one narrowed it ("fill the form, stop before booking" once the
      // user gave the missing phone number; live H6, 4 of 10 runs), so a re-sent brief is ignored.
      const brief = (calls[0].args as unknown as PlannerLLMOutput).brief;
      if (brief?.goal && !this.context.brief) {
        this.context.brief = {
          goal: String(brief.goal).slice(0, 400),
          deliverable: String(brief.deliverable ?? '').slice(0, 400),
          targets: (brief.targets ?? []).map(String).filter(Boolean).slice(0, 8),
          constraints: (brief.constraints ?? []).map(String).filter(Boolean).slice(0, 8),
        };
      }
      this.context.planOutline = cleanedPlan.done ? [] : ((calls[0].args as unknown as PlannerLLMOutput).plan_outline ?? []).map(String).filter(Boolean).slice(0, 4);
      if (cleanedPlan.requirements) {
        // What the page already shows applied stays applied, so the same filter is not planned and applied again.
        cleanedPlan.requirements = mergeRequirements(this.context, cleanedPlan.requirements, changes);
        this.context.requirements = cleanedPlan.requirements;
      }
      if (this.context.traceStore) {
        void this.context.traceStore.append({
          taskId: this.context.taskId,
          actor: 'planner',
          type: 'plan.created',
          planId: cleanedPlan.next_step_contract?.id,
          contractId: cleanedPlan.next_step_contract?.id,
          observationId: cleanedPlan.next_step_contract?.expectedObservation.observationId ?? this.context.activeObservation?.id,
          payload: { output: cleanedPlan },
          timestamp: Date.now(),
        });
      }

      // UI update
      const eventMessage = cleanedPlan.done
        ? t('trail_checkingAnswer') // the answer itself follows as the task's own message
        : cleanedPlan.next_goal || t('trail_checkingPage');
      const normalizedMessage = eventMessage.trim();

      // Reduce noisy repeated planner chatter in UI when the plan hasn't changed.
      if (normalizedMessage !== this.lastBroadcastPlan) {
        this.context.emitEvent(Actors.PLANNER, ExecutionState.STEP_OK, eventMessage);
        this.lastBroadcastPlan = normalizedMessage;
      }

      logger.info('Planner output', JSON.stringify(cleanedPlan, null, 2));

      return {
        id: this.id,
        result: cleanedPlan,
      };
    } catch (error) {
      return this.handleExecutionError(error);
    }
  }

  private handleExecutionError(error: unknown): AgentOutput<PlannerOutput> {
    if (error instanceof ResponseParseError) {
      return this.handleParseFallback(error);
    }

    try {
      handleAgentError(error, 'Planning failed');
    } catch (e) {
      // Auth, bad request, billing, rate limit, cancel and blocked-URL errors end the task.
      if (isFatalAgentError(e)) throw e;
      const msg = e instanceof Error ? e.message : String(e ?? 'Unknown planning error');
      logger.error(msg);
      this.context.emitEvent(Actors.PLANNER, ExecutionState.STEP_FAIL, msg);
      return {
        id: this.id,
        error: msg,
      };
    }
    // handleAgentError always throws, but TypeScript needs this
    return { id: this.id, error: 'Planning failed: unknown error' };
  }

  private handleParseFallback(error: ResponseParseError): AgentOutput<PlannerOutput> {
    const goal = this.context.messageManager.latestTask();
    const fallbackPlan = createPlannerParseFallbackOutput({
      goal,
      currentObservation: this.context.activeObservation ?? null,
      reason: error.message,
    });

    if (!fallbackPlan.done && fallbackPlan.macro_objective) {
      this.context.lastMacroObjective = fallbackPlan.macro_objective;
    }
    this.context.currentContract = fallbackPlan.next_step_contract ?? null;

    if (this.context.traceStore) {
      void this.context.traceStore.append({
        taskId: this.context.taskId,
        actor: 'planner',
        type: 'plan.created',
        planId: fallbackPlan.next_step_contract?.id,
        contractId: fallbackPlan.next_step_contract?.id,
        observationId: fallbackPlan.next_step_contract?.expectedObservation.observationId ?? this.context.activeObservation?.id,
        payload: {
          output: fallbackPlan,
          fallbackReason: error.message,
        },
        timestamp: Date.now(),
      });
    }

    const eventMessage = t('trail_checkingPage');
    const normalizedMessage = eventMessage.trim();
    if (normalizedMessage !== this.lastBroadcastPlan) {
      this.context.emitEvent(Actors.PLANNER, ExecutionState.STEP_OK, eventMessage);
      this.lastBroadcastPlan = normalizedMessage;
    }

    logger.warning('Planner parse failed; using fallback contract', {
      reason: error.message,
      contractId: fallbackPlan.next_step_contract?.id,
      observationId: fallbackPlan.next_step_contract?.expectedObservation.observationId,
    });

    return {
      id: this.id,
      result: fallbackPlan,
    };
  }
}
