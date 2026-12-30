import { useCallback } from 'react';
import type { SwarmPart, TaskMode } from '../components/SwarmParts';
import type { ResearchDepth, ResearchPlan } from '../components/ResearchPlanCard';
import { Actors, type Message } from '@extension/storage';
import { t } from '@extension/i18n';
import { IDLE_PROGRESS, type TaskProgress } from '../types/event';
import type { ResumableTask } from './useAgentConnection';

type OutgoingMessage = Record<string, unknown>;

interface UseTaskExecutionProps {
    portRef: React.MutableRefObject<chrome.runtime.Port | null>;
    sessionIdRef: React.MutableRefObject<string | null>;
    appendMessage: (message: Message, sessionId?: string) => void;
    createNewSession: (title: string) => Promise<string>;
    setupConnection: () => void;
    sendMessage: (message: OutgoingMessage) => void;
    setInputEnabled: (enabled: boolean) => void;
    setShowStopButton: (show: boolean) => void;
    setIsReplaying: (replaying: boolean) => void;
    isWaitingForHuman: boolean;
    /** A task is running: what the user sends now steers it instead of starting another. */
    isTaskRunning: boolean;
    setIsWaitingForHuman: (waiting: boolean) => void;
    pausedReason: string | null;
    setPausedReason: (reason: string | null) => void;
    setTaskProgress: (progress: TaskProgress) => void;
    stoppingRef: React.MutableRefObject<boolean>;
    resumableTask: ResumableTask | null;
    setResumableTask: (task: ResumableTask | null) => void;
    /** Normal, Auto (the agent decides whether to split) or Parallel; sent with a new task only. */
    taskMode: TaskMode;
    setSwarmParts: (parts: SwarmPart[]) => void;
    researchPlan: ResearchPlan | null;
    setResearchPlan: (plan: ResearchPlan | null) => void;
}

const getActiveTabId = async (): Promise<number> => {
    const tabs = await chrome.tabs.query({ active: true, currentWindow: true });
    const tabId = tabs[0]?.id;
    if (!tabId) throw new Error(t('errors_noActiveTab'));
    return tabId;
};

/**
 * Hook that encapsulates all logic for executing tasks, handling commands, and replaying sessions.
 * It manages the communication between the Side Panel UI and the Background Engine.
 *
 * @param props Configuration and state setters from the controller.
 * @returns Object containing handles for sending messages, stopping tasks, and replaying history.
 */
export const useTaskExecution = ({
    portRef,
    sessionIdRef,
    appendMessage,
    createNewSession,
    setupConnection,
    sendMessage,
    setInputEnabled,
    setShowStopButton,
    setIsReplaying,
    isWaitingForHuman,
    isTaskRunning,
    setIsWaitingForHuman,
    pausedReason,
    setPausedReason,
    setTaskProgress,
    stoppingRef,
    resumableTask,
    setResumableTask,
    taskMode,
    setSwarmParts,
    researchPlan,
    setResearchPlan,
}: UseTaskExecutionProps) => {
    // Paused by something other than the Pause button (its tab closed, the provider limiting requests, no answer in
    // time): the background saved the task and ended the run, so there is nothing left to resume, steer or cancel there.
    const endedPaused = pausedReason !== null && pausedReason !== t('exec_task_pause');

    // The chat on screen has a question from a task that was saved while it waited: what is typed is its answer.
    const answersSaved = resumableTask?.status === 'waiting_human' && resumableTask.taskId === sessionIdRef.current;

    const reportError = useCallback(
        (err: unknown) => {
            const errorMessage = err instanceof Error ? err.message : String(err);
            appendMessage({ actor: Actors.SYSTEM, content: errorMessage, timestamp: Date.now() });
        },
        [appendMessage],
    );

    /** Sends a control message to the background; returns false (and says why in the chat) if it could not. */
    const postControl = useCallback(
        (message: OutgoingMessage): boolean => {
            try {
                if (!portRef.current) setupConnection();
                sendMessage(message);
                return true;
            } catch (err) {
                reportError(err);
                return false;
            }
        },
        [portRef, reportError, sendMessage, setupConnection],
    );

    /**
     * Processes slash commands (e.g., /state) typed into the chat input.
     *
     * @param command The raw command string.
     * @returns True if the command was recognized and handled, false otherwise.
     */
    const handleCommand = useCallback(
        async (command: string): Promise<boolean> => {
            try {
                if (!portRef.current) setupConnection();

                if (command === '/state') {
                    sendMessage({ type: 'state' });
                    return true;
                }

                if (command === '/nohighlight') {
                    sendMessage({ type: 'nohighlight' });
                    return true;
                }

                appendMessage({
                    actor: Actors.SYSTEM,
                    content: t('errors_cmd_unknown', command),
                    timestamp: Date.now(),
                });
                return true;
            } catch (err) {
                reportError(err);
                return true;
            }
        },
        [appendMessage, portRef, reportError, setupConnection, sendMessage],
    );

    /**
     * Dispatches a new user message or follow-up task to the background agent.
     *
     * @param text The message text.
     * @param displayText Optional text to display in the UI (if different from execution text).
     */
    const handleSendMessage = useCallback(
        async (text: string, displayText?: string, secrets?: string[], files?: { name: string; type: string; data: string }[]) => {
            const trimmedText = text.trim();
            if (!trimmedText) return;

            // An answer to a question is never a command, even one that starts with a slash.
            if (trimmedText.startsWith('/') && !isWaitingForHuman && !answersSaved) {
                const wasHandled = await handleCommand(trimmedText);
                if (wasHandled) return;
            }

            // While a task runs, a message steers it: it joins the conversation and the next step plans with it.
            if (isTaskRunning && !isWaitingForHuman && !endedPaused) {
                appendMessage({ actor: Actors.USER, content: displayText || text, timestamp: Date.now() }, sessionIdRef.current ?? undefined);
                postControl({ type: 'steer_task', task: text, files });
                return;
            }

            try {
                const tabId = await getActiveTabId();

                stoppingRef.current = false;
                setPausedReason(null);
                setInputEnabled(false);
                setShowStopButton(true);
                // Sending something else moves on from a saved-task offer.
                setResumableTask(null);

                // A task that ended paused goes on from where it was saved, with this message, as a late answer does.
                if (isWaitingForHuman || endedPaused || answersSaved) {
                    const userMessage = {
                        actor: Actors.USER,
                        content: displayText || text,
                        timestamp: Date.now(),
                    };
                    appendMessage(userMessage, sessionIdRef.current ?? undefined);

                    if (!portRef.current) setupConnection();

                    await sendMessage({
                        type: 'human_response',
                        // For an answer that comes after the task stopped waiting: the background resumes the saved task.
                        taskId: sessionIdRef.current ?? undefined,
                        tabId,
                        response: text,
                        secrets: secrets ?? [],
                        files,
                    });
                    // Paused by hand just before the question came: answering is also asking it to go on.
                    if (pausedReason !== null && !endedPaused) sendMessage({ type: 'resume_task' });
                    setIsWaitingForHuman(false);
                    return;
                }

                // Whatever is on screen is the conversation this message continues: after an answer, a stop, or reopened
                // from history alike. Only an empty chat starts a new one.
                const isFollowUp = sessionIdRef.current !== null;
                setTaskProgress(IDLE_PROGRESS);
                if (!isFollowUp) {
                    const titleText = displayText || text;
                    await createNewSession(titleText.substring(0, 50) + (titleText.length > 50 ? '...' : ''));
                }

                const userMessage = {
                    actor: Actors.USER,
                    content: displayText || text,
                    timestamp: Date.now(),
                };

                appendMessage(userMessage, sessionIdRef.current ?? undefined);

                if (!portRef.current) setupConnection();

                const taskType = isFollowUp ? 'follow_up_task' : 'new_task';
                setSwarmParts([]);
                setResearchPlan(null);
                await sendMessage({
                    type: taskType,
                    task: text,
                    taskId: sessionIdRef.current ?? undefined,
                    tabId,
                    files,
                    // A follow-up keeps the chosen mode too: "now do this as research" must research, not rewrite the last answer.
                    ...(taskMode !== 'normal' ? { mode: taskMode } : {}),
                    ...(taskMode === 'research' ? { depth: 'standard' } : {}),
                });
            } catch (err) {
                reportError(err);
                setInputEnabled(true);
                setShowStopButton(false);
            }
        },
        [answersSaved, appendMessage, handleCommand, isTaskRunning, isWaitingForHuman, pausedReason, endedPaused, postControl, reportError, sendMessage, setupConnection, createNewSession, sessionIdRef, portRef, setInputEnabled, setShowStopButton, setIsWaitingForHuman, setPausedReason, setTaskProgress, stoppingRef, setResumableTask, taskMode, setSwarmParts, setResearchPlan],
    );

    /** Stops the current task, shown at once rather than when the background confirms it. False while that event is still to come. */
    const handleStopTask = useCallback(() => {
        stoppingRef.current = true;
        setShowStopButton(false);
        setInputEnabled(true);
        setIsWaitingForHuman(false);
        setIsReplaying(false);
        setPausedReason(null);
        if (!endedPaused) {
            postControl({ type: 'cancel_task' });
            return false;
        }
        // Nothing is running that could report the stop.
        postControl({ type: 'discard_saved_task', taskId: sessionIdRef.current });
        appendMessage({ actor: Actors.SYSTEM, content: t('exec_task_cancel'), timestamp: Date.now(), isFailed: false, isCancelled: true });
        return true;
    }, [appendMessage, endedPaused, postControl, sessionIdRef, setInputEnabled, setIsReplaying, setIsWaitingForHuman, setPausedReason, setShowStopButton, stoppingRef]);

    /** Pauses the running task. Shown as paused right away; the task.pause event then gives the reason. */
    const handlePauseTask = useCallback(() => {
        if (postControl({ type: 'pause_task' })) setPausedReason(t('exec_task_pause'));
    }, [postControl, setPausedReason]);

    const handleResumeTask = useCallback(async () => {
        let message: OutgoingMessage = { type: 'resume_task' };
        if (endedPaused) {
            try {
                message = { type: 'resume_saved_task', taskId: sessionIdRef.current, tabId: await getActiveTabId() };
            } catch (err) {
                reportError(err);
                return;
            }
        }
        if (postControl(message)) setPausedReason(null);
    }, [endedPaused, postControl, reportError, sessionIdRef, setPausedReason]);

    /** Continues the saved task offered by `task_resumable` in the active tab. */
    const handleResumeSavedTask = useCallback(async () => {
        if (!resumableTask) return;
        let tabId: number;
        try {
            tabId = await getActiveTabId();
        } catch (err) {
            reportError(err);
            return;
        }
        if (!postControl({ type: 'resume_saved_task', taskId: resumableTask.taskId, tabId })) return;

        setResumableTask(null);
        setPausedReason(null);
        stoppingRef.current = false;
        // A task that was waiting for an answer takes the next message as that answer, as after act.ask_human.
        const waitingForAnswer = resumableTask.status === 'waiting_human';
        setIsWaitingForHuman(waitingForAnswer);
        setInputEnabled(waitingForAnswer);
        setShowStopButton(!waitingForAnswer);
    }, [
        postControl,
        reportError,
        resumableTask,
        setInputEnabled,
        setPausedReason,
        setIsWaitingForHuman,
        setResumableTask,
        setShowStopButton,
        stoppingRef,
    ]);

    const handleDiscardSavedTask = useCallback(() => {
        if (!resumableTask) return;
        if (postControl({ type: 'discard_saved_task', taskId: resumableTask.taskId })) setResumableTask(null);
    }, [postControl, resumableTask, setResumableTask]);

    /** Starts the research plan the user reviewed, with their edits and depth, in the active tab. */
    const handleStartResearch = useCallback(
        async (questions: string[], depth: ResearchDepth) => {
            if (!researchPlan) return;
            let tabId: number;
            try {
                tabId = await getActiveTabId();
            } catch (err) {
                reportError(err);
                return;
            }
            if (!postControl({ type: 'research_start', task: researchPlan.task, taskId: researchPlan.runId, tabId, questions, depth })) return;
            stoppingRef.current = false;
            setTaskProgress(IDLE_PROGRESS);
            setResearchPlan(null);
            setInputEnabled(false);
            setShowStopButton(true);
        },
        [postControl, reportError, researchPlan, setInputEnabled, setResearchPlan, setShowStopButton, setTaskProgress, stoppingRef],
    );

    const handleCancelResearch = useCallback(() => setResearchPlan(null), [setResearchPlan]);

    return {
        handleStartResearch,
        handleCancelResearch,
        handleSendMessage,
        handleStopTask,
        handleCommand,
        handlePauseTask,
        handleResumeTask,
        handleResumeSavedTask,
        handleDiscardSavedTask,
    };
};
