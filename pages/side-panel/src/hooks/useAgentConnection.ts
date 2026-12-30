import { useCallback, useEffect, useRef } from 'react';
import { Actors, type Message } from '@extension/storage';
import { EventType, ExecutionState, type AgentEvent, type TaskProgress } from '../types/event';
import { t } from '@extension/i18n';
import { useAgentEventHandler, type AwayTask } from './useAgentEventHandler';
import type { SwarmPart } from '../components/SwarmParts';
import type { ResearchPlan } from '../components/ResearchPlanCard';

/** A part's status from one of its worker's events, or null when the event does not change it. */
function partStatus(state: string): SwarmPart['status'] | null {
    if (state === ExecutionState.TASK_OK) return 'done';
    if (state === ExecutionState.TASK_FAIL || state === ExecutionState.TASK_CANCEL) return 'failed';
    if (state === ExecutionState.ACT_ASK_HUMAN) return 'asking';
    if (state === ExecutionState.TASK_PAUSE) return 'waiting';
    return 'working';
}

/** A saved task of this chat session that the background can continue (`task_resumable`). */
export interface ResumableTask {
    taskId: string;
    task: string;
    status: 'paused' | 'waiting_human' | 'running';
    question?: string;
}

interface UseAgentConnectionProps {
    appendMessage: (message: Message) => void;
    saveMessage: (message: Message, sessionId: string) => void;
    setAwayTask: (task: AwayTask | null) => void;
    /** This chat's task runs in another window (true), or it has ended there or is shown here again (false). */
    setRunsElsewhere: (elsewhere: boolean, over?: boolean) => void;
    setInputEnabled: (enabled: boolean) => void;
    setShowStopButton: (show: boolean) => void;
    setIsReplaying: (replaying: boolean) => void;
    setIsProcessingSpeech: (processing: boolean) => void;
    setIsWaitingForHuman: (waiting: boolean) => void;
    /** Why the task is paused (shown as a notice), or null when it is not paused. */
    setPausedReason: (reason: string | null) => void;
    setResumableTask: (task: ResumableTask | null) => void;
    setLastScreenshot: (screenshot: string | null) => void;
    setTaskProgress: (progress: TaskProgress | ((prev: TaskProgress) => TaskProgress)) => void;
    setInputTextRef: React.MutableRefObject<((text: string, append?: boolean) => void) | null>;
    /** The parts of a split task and what each is doing. */
    setSwarmParts: (update: SwarmPart[] | ((parts: SwarmPart[]) => SwarmPart[])) => void;
    /** A research plan to review before it runs. */
    setResearchPlan: (plan: ResearchPlan | null) => void;
    sessionIdRef: React.MutableRefObject<string | null>;
    stoppingRef: React.MutableRefObject<boolean>;
    adoptSession: (taskId: string) => boolean;
    /** A task is running or waiting for the user: a dropped port is retried instead of resetting the UI. */
    isTaskActive: boolean;
}

type RuntimeMessage = {
    type?: string;
    error?: string;
    text?: string;
    taskId?: string;
    /** The chat a split or research run belongs to. */
    runId?: string;
};

// Waits between reconnect attempts after the port drops mid-task; the panel gives up after the last one.
const RECONNECT_DELAYS_MS = [500, 1000, 2000, 4000, 8000];

// Commands that start, steer or end the task. An error answering one of them means no task is running; an error
// for anything else (a slash command, reattach) leaves a running task's UI alone.
const TASK_COMMANDS = new Set(['new_task', 'follow_up_task', 'human_response', 'pause_task', 'resume_task', 'cancel_task', 'resume_saved_task']);
// Replies that settle the task command awaiting a result (task commands without a `success` reply emit events).
const COMMAND_REPLIES = new Set<string>(['success', 'error', EventType.EXECUTION, 'task_resumable', 'reattach_none']);

/**
 * useAgentConnection manages a robust, long-lived communication channel (Chrome Port)
 * between the Side Panel and the Background Service Worker.
 *
 * It handles:
 * - Establishing and tearing down connections.
 * - Heartbeat/keep-alive logic to prevent Service Worker hibernation.
 * - Reconnecting with backoff when the port drops during a task, then asking the background to reattach.
 * - Routing specific message types (execution events, errors, speech-to-text, saved tasks) to their handlers.
 */
export const useAgentConnection = ({
    appendMessage,
    saveMessage,
    setAwayTask,
    setRunsElsewhere,
    setInputEnabled,
    setShowStopButton,
    setIsReplaying,
    setIsProcessingSpeech,
    setIsWaitingForHuman,
    setPausedReason,
    setResumableTask,
    setLastScreenshot,
    setTaskProgress,
    setSwarmParts,
    setResearchPlan,
    setInputTextRef,
    sessionIdRef,
    stoppingRef,
    adoptSession,
    isTaskActive,
}: UseAgentConnectionProps) => {
    const portRef = useRef<chrome.runtime.Port | null>(null);
    const heartbeatIntervalRef = useRef<number | null>(null);
    const reconnectTimerRef = useRef<number | null>(null);
    const reconnectAttemptRef = useRef(0);
    const pendingTaskCommandRef = useRef(false);
    const isTaskActiveRef = useRef(isTaskActive);
    const isReplayingRef = useRef<boolean>(false);

    useEffect(() => {
        isTaskActiveRef.current = isTaskActive;
    }, [isTaskActive]);

    const { handleTaskState } = useAgentEventHandler({
        appendMessage,
        saveMessage,
        setAwayTask,
        setInputEnabled,
        setShowStopButton,
        setIsReplaying,
        setIsWaitingForHuman,
        setPausedReason,
        setLastScreenshot,
        setTaskProgress,
        isReplayingRef,
        sessionIdRef,
        stoppingRef,
        adoptSession,
    });

    const resetToIdle = useCallback(() => {
        setInputEnabled(true);
        setShowStopButton(false);
        setIsWaitingForHuman(false);
        setPausedReason(null);
    }, [setInputEnabled, setShowStopButton, setIsWaitingForHuman, setPausedReason]);

    const stopConnection = useCallback(() => {
        if (reconnectTimerRef.current) {
            clearTimeout(reconnectTimerRef.current);
            reconnectTimerRef.current = null;
        }
        if (heartbeatIntervalRef.current) {
            clearInterval(heartbeatIntervalRef.current);
            heartbeatIntervalRef.current = null;
        }
        if (portRef.current) {
            portRef.current.disconnect();
            portRef.current = null;
        }
    }, []);

    /** Opens the port. `reattach` asks the background to pick this session's task back up after a drop. */
    const setupConnection = useCallback((reattach = false) => {
        if (portRef.current) return;

        // The port is gone: retry while a task is active, otherwise (or once retries run out) go idle.
        const retryOrReset = () => {
            const delay = RECONNECT_DELAYS_MS[reconnectAttemptRef.current];
            if (isTaskActiveRef.current && delay !== undefined) {
                reconnectAttemptRef.current += 1;
                reconnectTimerRef.current = window.setTimeout(() => {
                    reconnectTimerRef.current = null;
                    setupConnection(true);
                }, delay);
                return;
            }
            if (isTaskActiveRef.current) {
                appendMessage({ actor: Actors.SYSTEM, content: t('errors_conn_lost'), timestamp: Date.now(), isFailed: true });
            }
            reconnectAttemptRef.current = 0;
            resetToIdle();
        };

        try {
            const port = chrome.runtime.connect({ name: 'side-panel-connection' });
            portRef.current = port;
            port.onMessage.addListener((message: unknown) => {
                // Any message proves the background is back, so a later drop gets a fresh set of retries.
                reconnectAttemptRef.current = 0;
                const runtimeMessage = (message ?? {}) as RuntimeMessage;
                const awaitedTaskCommand = pendingTaskCommandRef.current;
                if (COMMAND_REPLIES.has(runtimeMessage.type ?? '')) pendingTaskCommandRef.current = false;
                // A run of another chat (New chat was pressed, or history opened, while it was being planned or stopped).
                if (runtimeMessage.runId && runtimeMessage.runId !== sessionIdRef.current) {
                    // Kept for when that chat is opened again.
                    const { note } = message as { note?: string };
                    if (runtimeMessage.type === 'research_plan') setResearchPlan(message as ResearchPlan);
                    if (runtimeMessage.type === 'swarm_note' && note) saveMessage({ actor: Actors.SYSTEM, content: note, timestamp: Date.now() }, runtimeMessage.runId);
                    return;
                }

                if (runtimeMessage.type === EventType.EXECUTION) {
                    const event = message as AgentEvent;
                    if (event.data?.taskId?.split(':')[0] === sessionIdRef.current) setRunsElsewhere(false);
                    handleTaskState(event);
                    // A part's question arrives as an ordinary event carrying the part's own id; its row shows who asks.
                    const [chat, partId] = (event.data?.taskId ?? '').split(':');
                    if (partId && chat === sessionIdRef.current && event.state === ExecutionState.ACT_ASK_HUMAN) {
                        setSwarmParts(parts => parts.map(part => (part.id === partId ? { ...part, status: 'asking' } : part)));
                    }
                } else if (runtimeMessage.type === 'error') {
                    // The answer to a task command that could not start or go on (no key, no model) is a failure, drawn as one.
                    const isFailed = awaitedTaskCommand && isTaskActiveRef.current ? true : undefined;
                    appendMessage({ actor: Actors.SYSTEM, content: runtimeMessage.error || t('errors_unknown'), timestamp: Date.now(), isFailed });
                    if (awaitedTaskCommand || !isTaskActiveRef.current) resetToIdle();
                } else if (runtimeMessage.type === 'task_resumable') {
                    const saved = message as Partial<ResumableTask>;
                    // An offer for another chat session does not belong in this one.
                    if (typeof saved.taskId !== 'string') return;
                    if (sessionIdRef.current && saved.taskId !== sessionIdRef.current) return;
                    setResumableTask({
                        taskId: saved.taskId,
                        task: saved.task ?? '',
                        status: saved.status ?? 'paused',
                        question: saved.question,
                    });
                    // A question left open is shown in its own chat, where what is typed answers it and does not start a new task.
                    if (saved.status === 'waiting_human' && !sessionIdRef.current) adoptSession(saved.taskId);
                    // Nothing runs in the background until the user resumes the saved task.
                    resetToIdle();
                } else if (runtimeMessage.type === 'reattach_none') {
                    // Nothing to resume or run for this session: stop showing it as running or waiting.
                    if (runtimeMessage.taskId === sessionIdRef.current && isTaskActiveRef.current) resetToIdle();
                } else if (runtimeMessage.type === 'task_elsewhere') {
                    if (runtimeMessage.taskId !== sessionIdRef.current) return;
                    const { over } = message as { over?: boolean };
                    setRunsElsewhere(!over, over);
                } else if (runtimeMessage.type === 'swarm_plan') {
                    const plan = message as { parts?: { id: string; label: string; goal: string }[] };
                    setSwarmParts((plan.parts ?? []).map(part => ({ ...part, status: 'waiting', detail: '' })));
                } else if (runtimeMessage.type === 'swarm_event') {
                    const update = message as { partId?: string; event?: AgentEvent };
                    if (update.partId && update.event) {
                        const { actor, state } = update.event;
                        const status = partStatus(state);
                        // Only a plan or an action says something to a person; the rest are markers ("Sight updated", an id).
                        const says = state.startsWith('act.') || (actor === Actors.PLANNER && state === ExecutionState.STEP_OK);
                        const detail = says ? String(update.event.data?.details ?? '').slice(0, 160) : '';
                        if (state === ExecutionState.STEP_START && !stoppingRef.current) setShowStopButton(true);
                        setSwarmParts(parts => parts.map(part => (part.id === update.partId ? { ...part, status: status ?? part.status, detail: detail || part.detail } : part)));
                    }
                } else if (runtimeMessage.type === 'research_plan') {
                    const plan = message as Partial<ResearchPlan>;
                    if (typeof plan.runId === 'string' && Array.isArray(plan.questions)) {
                        setResearchPlan({ runId: plan.runId, task: plan.task ?? '', depth: plan.depth ?? 'standard', questions: plan.questions, minutes: plan.minutes ?? 0 });
                    }
                    // Nothing runs until the user starts the plan.
                    resetToIdle();
                } else if (runtimeMessage.type === 'swarm_note') {
                    const note = (message as { note?: string }).note;
                    if (note) appendMessage({ actor: Actors.SYSTEM, content: note, timestamp: Date.now() });
                } else if (runtimeMessage.type === 'speech_to_text_result') {
                    const { text } = runtimeMessage;
                    if (text && setInputTextRef.current) setInputTextRef.current(text, true);
                    // The history is open, so there is no box: the panel puts the draft in when it is back (see SidePanel).
                    else if (text) void chrome.windows.getCurrent().then(window => chrome.storage.session.set({ pendingOmniboxPrompt: { draft: text, windowId: window.id } }));
                    setIsProcessingSpeech(false);
                } else if (runtimeMessage.type === 'speech_to_text_error') {
                    appendMessage({ actor: Actors.SYSTEM, content: runtimeMessage.error || t('chat_stt_recognitionFailed'), timestamp: Date.now() });
                    setIsProcessingSpeech(false);
                }
            });

            // Fires when the background end goes away (worker restart, extension update), never for our own disconnect().
            port.onDisconnect.addListener(() => {
                portRef.current = null;
                stopConnection();
                // A transcript asked for on this port will never arrive.
                setIsProcessingSpeech(false);
                retryOrReset();
            });

            // Keep-Alive Loop: Service Workers in MV3 are ephemeral.
            // Injects a periodic 'heartbeat' message to ensure the worker stays active during long tasks.
            if (heartbeatIntervalRef.current) clearInterval(heartbeatIntervalRef.current);
            heartbeatIntervalRef.current = window.setInterval(() => {
                if (portRef.current?.name === 'side-panel-connection') {
                    try { portRef.current.postMessage({ type: 'heartbeat' }); }
                    catch (e) { stopConnection(); }
                } else stopConnection();
            }, 25000); // 25s window (Chrome hibernation threshold is ~30s)

            if (reattach && sessionIdRef.current) port.postMessage({ type: 'reattach', taskId: sessionIdRef.current });
        } catch (error) {
            portRef.current = null;
            if (reattach) retryOrReset();
            else appendMessage({ actor: Actors.SYSTEM, content: t('errors_conn_serviceWorker'), timestamp: Date.now() });
        }
    }, [handleTaskState, appendMessage, stopConnection, resetToIdle, setResumableTask, setIsProcessingSpeech, setInputTextRef, sessionIdRef, setSwarmParts, setResearchPlan, setShowStopButton, stoppingRef, saveMessage, setRunsElsewhere]);

    const sendMessage = useCallback((message: Record<string, unknown>) => {
        if (portRef.current?.name !== 'side-panel-connection') throw new Error(t('errors_conn_serviceWorker'));
        portRef.current.postMessage(message);
        if (TASK_COMMANDS.has(String(message.type))) pendingTaskCommandRef.current = true;
    }, []);

    /** Asks the background whether `taskId` has a task to show (`take`: even when another window's panel shows it): it answers with events, `task_resumable` or `reattach_none`. */
    const requestReattach = useCallback((taskId: string, take = false) => {
        setupConnection();
        try {
            sendMessage({ type: 'reattach', taskId, take });
        } catch (err) {
            // No port: setupConnection has already reported the failure.
        }
    }, [setupConnection, sendMessage]);

    return { portRef, isReplayingRef, setupConnection, stopConnection, sendMessage, requestReattach };
};
