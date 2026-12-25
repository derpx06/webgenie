/**
 * Runs a plan: dispatches what is ready, supervises what is running, writes the blackboard and a checkpoint after
 * every node, spends one budget across all workers, and has an independent pass re-check the claims at the end.
 *
 * A one-node plan takes the same path with nothing added: one worker, the user's task text, no blackboard context, no
 * verification call unless one is asked for. Everything below only starts to matter once a plan has parts.
 */
import { createLogger } from '@src/background/log';
import { record } from '@src/background/trace';
import type { KeyValueStorage } from '../contracts/checkpoint';
import { Blackboard } from './blackboard';
import { briefFor } from './brief';
import { RunCheckpointStore } from './checkpoint';
import { blockedNodes, initialStates, isSingleNode, readyNodes, topologicalOrder, validateDag } from './dag';
import { CostGovernor } from './governor';
import { resolveConcurrency, runSupervised } from './pool';
import { Supervisor, type SupervisorLimits } from './supervisor';
import { verifyRun } from './verifier';
import type {
  AskFn,
  Claim,
  NodeRunner,
  NodeState,
  OrchestrationEvent,
  PlanDag,
  PlanNode,
  RunCheckpoint,
  RunOutcome,
  VerificationReport,
} from './types';

const logger = createLogger('Orchestrator');

export interface OrchestratorDeps {
  runner: NodeRunner;
  storage: KeyValueStorage;
  /** The verifier's model call; without one a run is not verified. Never a worker's own call. */
  ask?: AskFn;
  concurrency?: number;
  limits?: Partial<SupervisorLimits>;
  now?: () => number;
  /** How often a running worker is checked for being stuck, looping or over budget. */
  pollMs?: number;
  sleep?: (ms: number) => Promise<void>;
  onEvent?: (event: OrchestrationEvent) => void;
  /** Verify a single-node plan too; off by default so an ordinary task costs exactly what it costs today. */
  verifySingleNode?: boolean;
  /** Verification rounds, each of which may re-dispatch the workers whose claim did not hold. */
  maxVerifyRounds?: number;
  /** Combine the parts' answers with one writer call (default). Research writes its own report and turns this off. */
  combine?: boolean;
  /** Every part that could finish has, and the rest wait for the user or the provider: the run is about to pause. */
  onWaiting?: (reason: string) => void;
  /** What the user added after the plan was made, for the call that writes the answer. */
  notes?: () => string[];
}

const wait = (ms: number) => new Promise<void>(resolve => setTimeout(resolve, ms));

export class Orchestrator {
  private readonly checkpoints: RunCheckpointStore;
  private readonly supervisor: Supervisor;
  private readonly now: () => number;
  private readonly stopping = new AbortController();

  constructor(private readonly deps: OrchestratorDeps) {
    this.checkpoints = new RunCheckpointStore(deps.storage);
    this.now = deps.now ?? Date.now;
    this.supervisor = new Supervisor(deps.limits, this.now);
  }

  /** Stops dispatching and aborts the running workers; what is finished stays finished and stays checkpointed. */
  stop(): void {
    this.stopping.abort();
  }

  async run(dag: PlanDag): Promise<RunOutcome> {
    const problems = validateDag(dag);
    if (problems.length > 0) throw new Error(`the plan cannot run: ${problems.join('; ')}`);
    // An earlier run under this id (a follow-up in the same chat) left its facts under the same key.
    await this.checkpoints.clear(dag.runId).catch(() => undefined);
    const blackboard = new Blackboard(dag.runId, this.deps.storage, this.now);
    return this.drive(dag, initialStates(dag), blackboard, 0);
  }

  /**
   * Picks a run up where it stopped: the plan, the blackboard and every finished subtask come back from the
   * checkpoint, and only what was still running or still pending runs again, from its start and in a new tab.
   */
  async resume(runId: string): Promise<RunOutcome> {
    const checkpoint = await this.checkpoints.load(runId);
    if (!checkpoint) throw new Error(`no checkpoint for run ${runId}`);
    const states = checkpoint.nodes;
    for (const state of Object.values(states)) {
      // A worker that was running when the worker died did not finish; its node is pending again.
      if (state.status === 'running') state.status = 'pending';
    }
    const blackboard = await Blackboard.load(runId, this.deps.storage, this.now);
    return this.drive(checkpoint.dag, states, blackboard, checkpoint.spentTokens);
  }

  private async drive(
    dag: PlanDag,
    states: Record<string, NodeState>,
    blackboard: Blackboard,
    alreadySpent: number,
  ): Promise<RunOutcome> {
    const baseConcurrency = resolveConcurrency(this.deps.concurrency ?? 3);
    const governor = new CostGovernor(dag.budgetTokens, baseConcurrency, policy =>
      this.emit({ kind: 'degrade', runId: dag.runId, detail: `level ${policy.level}: ${JSON.stringify(policy)}` }),
    );
    governor.spend(alreadySpent);
    const byId = new Map(dag.nodes.map(node => [node.id, node]));
    const running = new Map<string, Promise<void>>();
    /** Parts set aside until the run is resumed, and what each waits for. */
    const waiting = new Map<string, string>();
    const sleep = this.deps.sleep ?? wait;
    this.emit({ kind: 'run.start', runId: dag.runId, detail: `${dag.nodes.length} nodes, concurrency ${baseConcurrency}` });

    // A checkpoint that cannot be written costs a resume, never the run: thrown from here, it ended the run and left the
    // other workers going with nothing able to stop them.
    const save = (status: RunCheckpoint['status'], verification?: VerificationReport) =>
      this.checkpoints
        .save({
          runId: dag.runId,
          task: dag.task,
          dag,
          nodes: states,
          spentTokens: governor.spentTokens,
          status,
          verification,
          updatedAt: this.now(),
        })
        .catch(error => logger.warning(`the run checkpoint was not saved: ${error instanceof Error ? error.message : String(error)}`));

    const attempt = async (node: PlanNode): Promise<void> => {
      const state = states[node.id];
      state.status = 'running';
      state.attempts += 1;
      const policy = governor.policy();
      const brief = briefFor({
        dag,
        node,
        blackboard,
        policy,
        model: state.escalated ? 'strong' : policy.model,
      });
      brief.attempt = state.attempts;
      // Before the work, not only after it: a service worker that died during the first part left nothing to resume.
      await save('running');
      this.emit({ kind: 'node.start', runId: dag.runId, nodeId: node.id, detail: `attempt ${state.attempts}` });
      record({ level: 'info', kind: 'span', component: 'Orchestrator', msg: 'node.start', data: { runId: dag.runId, nodeId: node.id, attempt: state.attempts, model: brief.model, vision: brief.useVision } });

      const outcome = await runSupervised(this.deps.runner, brief, this.supervisor, governor.allowanceFor(node.budget.tokens), {
        pollMs: this.deps.pollMs,
        signal: this.stopping.signal,
      });
      const spent = outcome.result?.tokens ?? 0;
      state.tokens += spent;
      governor.spend(spent);
      // A worker that ran out of steps still read pages: what it saved (each quote checked on its page) is kept.
      if (!outcome.result?.ok) for (const fact of outcome.result?.facts ?? []) await blackboard.append('fact', node.id, fact);

      if (outcome.result?.ok) {
        state.status = 'done';
        state.answer = outcome.result.answer;
        for (const url of outcome.result.urls ?? []) await blackboard.claim(url, node.id);
        for (const fact of outcome.result.facts ?? []) await blackboard.append('fact', node.id, fact);
        await blackboard.append('artifact', node.id, node.goal, outcome.result.answer);
        this.emit({ kind: 'node.done', runId: dag.runId, nodeId: node.id, detail: outcome.result.answer.slice(0, 120) });
        await save('running');
        return;
      }

      if (outcome.result?.waiting && !this.stopping.signal.aborted) {
        // It waited too long for the user or the provider: not a failure to try again, which asked the same question anew.
        // The other parts finish first, then the run pauses with this one still to do.
        waiting.set(node.id, outcome.result.waiting);
        state.status = 'pending';
        state.attempts -= 1;
        await save('running');
        return;
      }

      const reason = outcome.killed ?? outcome.error ?? 'the worker ended without an answer';
      state.lastError = reason;
      await blackboard.append('failure', node.id, node.goal, reason);
      if (outcome.killed) this.emit({ kind: 'node.killed', runId: dag.runId, nodeId: node.id, detail: reason });

      if (this.stopping.signal.aborted) {
        // The run was stopped from outside: the node is neither failed nor done, it simply did not happen.
        state.status = 'pending';
        await save('stopped');
        return;
      }

      const decision = this.supervisor.decide(node.id, state.attempts, reason);
      state.notes.push(decision.reason);
      if (decision.action === 'give_up') {
        state.status = 'failed';
        this.emit({ kind: 'node.failed', runId: dag.runId, nodeId: node.id, detail: decision.reason });
        await save('running');
        return;
      }
      state.escalated = state.escalated || decision.escalate;
      this.emit({ kind: 'node.retry', runId: dag.runId, nodeId: node.id, detail: decision.reason });
      await save('running');
      await sleep(decision.afterMs);
      // Set last: while the attempt promise is alive the node stays out of the ready set.
      state.status = 'pending';
    };

    const pump = async (): Promise<void> => {
      for (;;) {
        const policy = governor.policy();
        const slots = policy.concurrency - running.size;
        const ready = policy.exhausted || this.stopping.signal.aborted ? [] : readyNodes(dag, states, slots, running.size, waiting);
        for (const node of ready) {
          const promise = attempt(node).finally(() => running.delete(node.id));
          running.set(node.id, promise);
        }
        if (running.size > 0) {
          await Promise.race(running.values());
          continue;
        }
        const pending = Object.entries(states).filter(([, state]) => state.status === 'pending');
        if (pending.length === 0) return;
        if (waiting.size > 0 && !this.stopping.signal.aborted) {
          this.deps.onWaiting?.([...waiting.values()][0]);
          this.stop();
        }
        // A stopped run keeps its pending nodes pending: that is what resume() picks up.
        if (this.stopping.signal.aborted) return;
        // Nothing runs and nothing can start: a dependency failed, or the budget is gone.
        const blocked = new Set(blockedNodes(dag, states).map(node => node.id));
        const why = policy.exhausted ? 'the run budget is spent' : 'a part it depends on did not finish';
        for (const [id, state] of pending) {
          state.status = 'skipped';
          state.notes.push(blocked.has(id) ? 'a part it depends on did not finish' : why);
        }
        return;
      }
    };

    await pump();

    let verification: VerificationReport | undefined;
    const rounds = this.deps.maxVerifyRounds ?? 2;
    // Checked only when the verdict can change the outcome: a research run writes from quoted facts, and a split with a part
    // missing goes to the single agent whatever the check says.
    const complete = Object.values(states).every(state => state.status === 'done');
    const verifiable = this.deps.ask && this.deps.combine !== false && complete && (!isSingleNode(dag) || this.deps.verifySingleNode) && !this.stopping.signal.aborted;
    for (let round = 0; verifiable && round < rounds; round++) {
      const claims: Claim[] = topologicalOrder(dag)
        .filter(node => states[node.id].status === 'done')
        .map(node => ({ nodeId: node.id, text: states[node.id].answer ?? '' }));
      const failed = Object.entries(states)
        .filter(([, state]) => state.status === 'failed' || state.status === 'skipped')
        .map(([id]) => id);
      verification = await verifyRun({
        task: dag.task,
        claims,
        evidence: blackboard.evidence(),
        ask: this.deps.ask!,
        failedNodes: failed,
        signal: this.stopping.signal,
      });
      this.emit({ kind: 'verify', runId: dag.runId, detail: `round ${round + 1}: ${verification.passed ? 'passed' : verification.redispatch.join(', ') || 'failed'}` });
      await save('running', verification);
      if (verification.passed || verification.inconclusive) break;

      // Re-dispatch what did not hold, while the supervisor still allows the node another attempt.
      const again = verification.redispatch.filter(id => {
        const state = states[id];
        return Boolean(byId.get(id) && state && this.supervisor.canRetry(state.attempts));
      });
      if (again.length === 0 || round === rounds - 1) break;
      for (const id of again) {
        states[id].status = 'pending';
        states[id].notes.push('re-dispatched: the verifier did not find the claim in the evidence');
      }
      await pump();
    }

    // A plan whose claims the verifier refuted is not completed: the caller runs the single agent on the original task.
    const refuted = verification !== undefined && !verification.passed && !verification.inconclusive;
    const finished = Object.values(states).every(state => state.status === 'done') && !refuted;
    const status: RunCheckpoint['status'] = this.stopping.signal.aborted ? 'stopped' : finished ? 'completed' : 'failed';
    const stopped = this.stopping.signal.aborted;
    // Parts that did not all finish, or whose claims could not be confirmed, are not given as the answer: the caller runs
    // the single agent once on the whole task. A split must never be less accurate than not splitting.
    const needsSingleAgent = !isSingleNode(dag) && !stopped && (!finished || verification?.inconclusive === true);
    const answer = finished && !isSingleNode(dag) && this.deps.combine !== false ? await this.synthesize(dag, states) : this.answerOf(dag, states);
    await save(status, verification);
    this.emit({ kind: 'run.end', runId: dag.runId, detail: `${status}, ${governor.spentTokens} tokens` });
    logger.info(`run ${dag.runId} ${status} after ${governor.spentTokens} uncached input tokens`);
    const facts = blackboard.facts().map(entry => entry.subject);
    const factNodes = [...new Set(blackboard.facts().map(entry => entry.nodeId))];
    return { runId: dag.runId, status, answer, nodes: states, spentTokens: governor.spentTokens, verification, needsSingleAgent, facts, factNodes };
  }

  /**
   * One writer call over the parts' answers: the answer to the user's request, in their words, from what the parts found
   * and nothing else. Writing in one pass, not part by part, is what keeps a report coherent (LangChain open_deep_research
   * found parallel writing gave disjointed reports). Any failure falls back to the parts' answers in plan order.
   */
  private async synthesize(dag: PlanDag, states: Record<string, NodeState>): Promise<string> {
    const joined = this.answerOf(dag, states);
    if (!this.deps.ask) return joined;
    const prompt = [
      'Several workers each did one part of the user\'s request. Write the final answer to the request from their answers.',
      `Request: ${dag.task}`,
      ...(this.deps.notes?.() ?? []),
      '',
      'Answers from the parts:',
      ...topologicalOrder(dag).map(node => `- ${node.goal}\n  ${states[node.id].answer ?? ''}`),
      '',
      'Rules: answer exactly what the request asks, in plain text, using only the values in the answers above, exactly as',
      'written (names, prices with their currency, dates, links). Do not add anything they do not say. If a part says',
      'something was not found, say so. When the request asks to compare or calculate, first copy each number exactly as',
      'its part gives it, then show the calculation with those numbers, then give the result. Answer with the final text only.',
    ].join('\n');
    try {
      const text = (await this.deps.ask(prompt, this.stopping.signal)).trim();
      return text || joined;
    } catch (error) {
      logger.warning(`the answers were not combined: ${error instanceof Error ? error.message : String(error)}`);
      return joined;
    }
  }

  /** One node's answer as it is; several nodes' answers in plan order, each labelled with its part. */
  private answerOf(dag: PlanDag, states: Record<string, NodeState>): string {
    const done = topologicalOrder(dag).filter(node => states[node.id].status === 'done');
    if (isSingleNode(dag)) return states[dag.nodes[0].id].answer ?? '';
    return done.map(node => `${node.goal}: ${states[node.id].answer ?? ''}`).join('\n');
  }

  private emit(event: OrchestrationEvent): void {
    this.deps.onEvent?.(event);
    record({ level: 'info', kind: 'event', component: 'Orchestrator', msg: event.kind, data: { ...event } });
  }
}
