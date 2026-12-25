import type { Actors } from '@extension/storage';

export enum EventType {
  /**
   * Type of events that can be subscribed to.
   *
   * For now, only execution events are supported.
   */
  EXECUTION = 'execution',
}

export enum ExecutionState {
  /**
   * States representing different phases in the execution lifecycle.
   *
   * Format: <SCOPE>.<STATUS>
   * Scopes: task, step, act
   * Statuses: start, ok, fail, cancel
   *
   * Examples:
   *     TASK_OK = "task.ok"  // Task completed successfully
   *     STEP_FAIL = "step.fail"  // Step failed
   *     ACT_START = "act.start"  // Action started
   */
  // Task level states
  TASK_START = 'task.start',
  TASK_OK = 'task.ok',
  TASK_FAIL = 'task.fail',
  TASK_PAUSE = 'task.pause',
  TASK_RESUME = 'task.resume',
  TASK_CANCEL = 'task.cancel',

  // Step level states
  STEP_START = 'step.start',
  STEP_OK = 'step.ok',
  STEP_FAIL = 'step.fail',
  STEP_CANCEL = 'step.cancel',

  // Action/Tool level states
  ACT_START = 'act.start',
  ACT_OK = 'act.ok',
  ACT_FAIL = 'act.fail',
  ACT_ASK_HUMAN = 'act.ask_human',
  SIGHT_UPDATE = 'sight.update',
}

export interface EventData {
  /** Data associated with an event */
  taskId: string;
  /** step is the step number of the task where the event occurred */
  step: number;
  /** max_steps is the maximum number of steps in the task */
  maxSteps: number;
  /** details is the content of the event */
  details: string;
  /** task.ok: suggested next requests. */
  followUps?: string[];
}

/**
 * What the agent is doing right now, as the status bar reports it.
 * Derived from the execution events; it is view state only and is never persisted.
 */
export type TaskPhase =
  | 'idle'
  | 'starting'
  | 'planning'
  | 'acting'
  | 'observing'
  | 'waiting_human'
  | 'paused'
  | 'done'
  | 'failed'
  | 'cancelled';

export interface TaskProgress {
  phase: TaskPhase;
  /** The step the executor is on, and the limit it stops at. 0 until an event carries them. */
  step: number;
  maxSteps: number;
  /** The newest event detail, shown when there is no goal text to show. */
  detail: string;
  /** When this run started, for the elapsed time. Unset until its task.start arrives. */
  startedAt?: number;
}

export const IDLE_PROGRESS: TaskProgress = { phase: 'idle', step: 0, maxSteps: 0, detail: '' };

export class AgentEvent {
  /**
   * Represents a state change event in the task execution system.
   * Each event has a type, a specific state that changed,
   * the actor that triggered the change, and associated data.
   */
  constructor(
    public actor: Actors,
    public state: ExecutionState,
    public data: EventData,
    public timestamp: number = Date.now(),
    public type: EventType = EventType.EXECUTION,
    public screenshot?: string,
  ) { }
}

