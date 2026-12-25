import { useCallback } from 'react';
import { Actors, type Message } from '@extension/storage';
import { t } from '@extension/i18n';
import { ExecutionState, IDLE_PROGRESS, type AgentEvent, type TaskPhase, type TaskProgress } from '../types/event';

/**
 * The phase an event puts the agent in, or undefined when the event says nothing about it.
 * Every branch here mirrors one the message switch below already handles, so the status bar
 * and the chat can never disagree about what is going on.
 */
const phaseOf = (actor: Actors, state: ExecutionState): TaskPhase | undefined => {
    if (actor === Actors.SYSTEM) {
        if (state === ExecutionState.TASK_START) return 'starting';
        if (state === ExecutionState.TASK_OK) return 'done';
        if (state === ExecutionState.TASK_FAIL) return 'failed';
        if (state === ExecutionState.TASK_CANCEL) return 'cancelled';
        if (state === ExecutionState.TASK_PAUSE) return 'paused';
        if (state === ExecutionState.TASK_RESUME) return 'acting';
        return undefined;
    }
    if (state === ExecutionState.ACT_ASK_HUMAN) return 'waiting_human';
    if (actor === Actors.PLANNER && state === ExecutionState.STEP_START) return 'planning';
    if (actor === Actors.NAVIGATOR) {
        if (state === ExecutionState.STEP_START || state === ExecutionState.ACT_START) return 'acting';
        // The action landed; the executor is now reading the page for the next step.
        if (state === ExecutionState.ACT_OK || state === ExecutionState.STEP_OK) return 'observing';
        if (state === ExecutionState.ACT_FAIL || state === ExecutionState.STEP_FAIL) return 'acting';
    }
    return undefined;
};

const RUNNING_STATES = new Set([ExecutionState.TASK_START, ExecutionState.STEP_START, ExecutionState.ACT_START]);

const TASK_ENDS = new Set([ExecutionState.TASK_OK, ExecutionState.TASK_FAIL, ExecutionState.TASK_CANCEL]);

/** A step in words for a person: the agent's own texts name its tools and number the page's elements. */
const plainStep = (content: string, state: ExecutionState): string =>
    content === 'done' ? t('trail_finishing') : state === ExecutionState.ACT_FAIL && /\bindex\b|índice|索引/i.test(content) ? t('trail_pageChanged') : content;

/** What an event adds to its chat, or null when it only moves the status along. */
export function messageOf({ actor, state, timestamp, data }: AgentEvent, isReplaying = false): Message | null {
    const content = data?.details ?? '';
    if (state === ExecutionState.ACT_ASK_HUMAN) return actor === Actors.NAVIGATOR ? { actor: Actors.HITL, content, timestamp } : null;
    const says =
        actor === Actors.SYSTEM
            ? TASK_ENDS.has(state)
            : actor === Actors.PLANNER || actor === Actors.VALIDATOR
              ? state === ExecutionState.STEP_OK || state === ExecutionState.STEP_FAIL
              : actor === Actors.NAVIGATOR &&
                (state === ExecutionState.STEP_FAIL || state === ExecutionState.ACT_START || state === ExecutionState.ACT_FAIL || (isReplaying && state === ExecutionState.ACT_OK));
    if (!says) return null;
    return {
        actor,
        content: plainStep(content, state),
        timestamp,
        // On a step it marks that step; only the task's own (SYSTEM) says how the task ended.
        isFailed: state === ExecutionState.TASK_FAIL || state === ExecutionState.STEP_FAIL || state === ExecutionState.ACT_FAIL,
        isCancelled: actor === Actors.SYSTEM && state === ExecutionState.TASK_CANCEL,
        ...(state === ExecutionState.TASK_OK && data?.followUps?.length ? { followUps: data.followUps.slice(0, 3) } : {}),
    };
}

/** A task running in a chat that is not on screen. */
export interface AwayTask {
    taskId: string;
    needsYou: boolean;
}

interface UseAgentEventHandlerProps {
    appendMessage: (message: Message) => void;
    saveMessage: (message: Message, sessionId: string) => void;
    setAwayTask: (task: AwayTask | null) => void;
    setTaskProgress: (progress: TaskProgress | ((prev: TaskProgress) => TaskProgress)) => void;
    setInputEnabled: (enabled: boolean) => void;
    setShowStopButton: (show: boolean) => void;
    setIsReplaying: (replaying: boolean) => void;
    setIsWaitingForHuman: (waiting: boolean) => void;
    setPausedReason: (reason: string | null) => void;
    setLastScreenshot: (screenshot: string | null) => void;
    isReplayingRef: React.MutableRefObject<boolean>;
    /** The conversation on screen. An event from any other task belongs to a different chat. */
    sessionIdRef: React.MutableRefObject<string | null>;
    /** The user pressed Stop: steps still arriving from that task do not bring the running controls back. */
    stoppingRef: React.MutableRefObject<boolean>;
    /** No chat is open: opens this task's chat when it is the one the panel asked about as it opened. */
    adoptSession: (taskId: string) => boolean;
}

/** The chat a task belongs to. A part of a split task runs as `<chat id>:<part id>`, and its questions carry that id. */
const chatOf = (taskId: string) => taskId.split(':')[0];

/**
 * Hook responsible for translating raw agent execution events into UI state changes.
 * This acts as a reducer-like layer that decides which events to display as messages,
 * when to enable/disable input, and how to update the task lifecycle state.
 *
 * @param props Configuration and state setters from the connection hook.
 * @returns Object containing the handleTaskState event processor.
 */
export const useAgentEventHandler = ({
    appendMessage,
    saveMessage,
    setAwayTask,
    setTaskProgress,
    setInputEnabled,
    setShowStopButton,
    setIsReplaying,
    setIsWaitingForHuman,
    setPausedReason,
    setLastScreenshot,
    isReplayingRef,
    sessionIdRef,
    stoppingRef,
    adoptSession,
}: UseAgentEventHandlerProps) => {

    /**
     * Processes an incoming AgentEvent and updates the relevant UI states.
     * It maps execution states (START, OK, FAIL, CANCEL) to visual feedback and interaction rules.
     *
     * @param event The agent execution event received from the background engine.
     */
    const handleTaskState = useCallback((event: AgentEvent) => {
        const { actor, state, timestamp, data, screenshot } = event;

        // A task's events belong to the conversation it was started in. The panel used to take every event the
        // background sent, so switching chats while a task ran wrote that task's steps, answer and screenshots into
        // whichever conversation happened to be open — and hid its Stop button behind the one on screen.
        const eventTask = data?.taskId ? chatOf(data.taskId) : null;
        if (eventTask && eventTask !== sessionIdRef.current && !(sessionIdRef.current === null && adoptSession(eventTask))) {
            // It goes into its own chat's history, so its steps and answer are there when that chat is opened. A question
            // is not: it is asked again on opening it, while it still can be answered.
            const isQuestion = state === ExecutionState.ACT_ASK_HUMAN;
            const message = isQuestion ? null : messageOf(event);
            if (message) saveMessage(message, eventTask);
            if (TASK_ENDS.has(state) || state === ExecutionState.TASK_PAUSE) setAwayTask(null);
            else if (isQuestion || state === ExecutionState.TASK_RESUME || RUNNING_STATES.has(state)) setAwayTask({ taskId: eventTask, needsYou: isQuestion });
            return;
        }
        const content = data?.details;
        const progressMessage = 'Showing progress...';
        let displayProgress = false;

        if (screenshot) {
            setLastScreenshot(screenshot);
            if (state === ExecutionState.SIGHT_UPDATE) return; // Special handling for sight-only updates
        }

        // Keep the status bar current before anything decides whether this event is worth a message.
        // The step numbers only ever move forward within a task, so a late event cannot rewind them.
        const phase = phaseOf(actor, state);
        setTaskProgress(prev => {
            if (state === ExecutionState.TASK_START) return { ...IDLE_PROGRESS, phase: 'starting', startedAt: timestamp };
            const step = data?.step ?? 0;
            const maxSteps = data?.maxSteps ?? 0;
            return {
                ...prev,
                phase: phase ?? prev.phase,
                step: step > 0 ? Math.max(step, prev.step) : prev.step,
                maxSteps: maxSteps > 0 ? maxSteps : prev.maxSteps,
                detail: content || prev.detail,
            };
        });

        // A step beginning means the task is running, whatever the controls say: the chat was reopened, or an error
        // reply to some other command reset them.
        if (RUNNING_STATES.has(state) && !stoppingRef.current) setShowStopButton(true);

        switch (actor) {
            case Actors.SYSTEM:
                if (state === ExecutionState.TASK_START) {
                    setPausedReason(null);
                } else if (state === ExecutionState.TASK_OK || state === ExecutionState.TASK_FAIL) {
                    setInputEnabled(true);
                    setShowStopButton(false);
                    setIsReplaying(false);
                    setIsWaitingForHuman(false);
                    setPausedReason(null);
                    // The last frame stays while this conversation is on screen, so the result can be seen. It is
                    // cleared when the conversation changes (useSidePanelController), because that frame is often a
                    // signed-in page and it used to outlive the task, the chat and the session alike.
                } else if (state === ExecutionState.TASK_CANCEL) {
                    setInputEnabled(true);
                    setShowStopButton(false);
                    setIsReplaying(false);
                    setIsWaitingForHuman(false);
                    setPausedReason(null);
                } else if (state === ExecutionState.TASK_PAUSE) {
                    // Paused by the user or by an interruption (tab closed, debugger detached, answer deadline):
                    // show why as a notice, not an answer, and keep Stop and Resume available.
                    setPausedReason(content || t('exec_task_pause'));
                    setShowStopButton(true);
                } else if (state === ExecutionState.TASK_RESUME) {
                    // The task carries on, or this panel came back to it; nothing to show in the chat.
                    if (!stoppingRef.current) setShowStopButton(true);
                    setIsWaitingForHuman(false);
                    setPausedReason(null);
                }
                break;
            case Actors.PLANNER:
            case Actors.VALIDATOR:
                displayProgress = state === ExecutionState.STEP_START;
                break;
            case Actors.NAVIGATOR:
                displayProgress = state === ExecutionState.STEP_START;
                if (state === ExecutionState.ACT_ASK_HUMAN) {
                    setInputEnabled(true);
                    setShowStopButton(false);
                    setIsWaitingForHuman(true);
                }
                break;
        }

        const message = messageOf(event, isReplayingRef.current);
        if (message) appendMessage(message);
        if (displayProgress) appendMessage({ actor, content: progressMessage, timestamp });
    }, [appendMessage, saveMessage, setAwayTask, setTaskProgress, setInputEnabled, setShowStopButton, setIsReplaying, setIsWaitingForHuman, setPausedReason, setLastScreenshot, isReplayingRef, sessionIdRef, stoppingRef, adoptSession]);

    return { handleTaskState };
};
