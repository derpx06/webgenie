import { t } from '@extension/i18n';
import { useState, useCallback, useRef, useEffect } from 'react';
import type { SwarmPart, TaskMode } from '../components/SwarmParts';
import type { ResearchPlan } from '../components/ResearchPlanCard';
import { Actors, chatHistoryStore, type ChatSessionMetadata } from '@extension/storage';

import { IDLE_PROGRESS, type TaskProgress } from '../types/event';
import { useAppearance } from './useTheme';
import { useConfig } from './useConfig';
import { useChatSession } from './useChatSession';
import { useAgentConnection } from './useAgentConnection';
import type { ResumableTask } from './useAgentConnection';
import type { AwayTask } from './useAgentEventHandler';
import { useSpeechRecognition } from './useSpeechRecognition';
import { useFavoritePrompts } from './useFavoritePrompts';
import { useTaskExecution } from './useTaskExecution';

/** Where a proposed research plan waits, with the user's edits, while another chat or the history is open. */
const planKey = (runId: string) => `research_plan:${runId}`;

/**
 * useSidePanelController is the main orchestrator for the Side Panel UI.
 * It serves as a centralized hub that aggregates multiple specialized hooks (theme, config, session, connection, etc.)
 * and exposes a unified API to the view components.
 *
 * Responsibilities include:
 * - Managing shared UI states (loading, replaying, history visibility).
 * - Coordinating task execution and communication.
 * - Handling session persistence and history navigation.
 */
export const useSidePanelController = () => {
  // UI State that didn't fit elsewhere
  const [inputEnabled, setInputEnabled] = useState(true);
  const [showStopButton, setShowStopButton] = useState(false);
  const [showHistory, setShowHistory] = useState(false);
  const [isProcessingSpeech, setIsProcessingSpeech] = useState(false);
  const [isReplaying, setIsReplaying] = useState(false);
  const [isWaitingForHuman, setIsWaitingForHuman] = useState(false);
  // Why the running task is paused, or null while it is not paused.
  const [pausedReason, setPausedReason] = useState<string | null>(null);
  const [resumableTask, setResumableTask] = useState<ResumableTask | null>(null);
  const [lastScreenshot, setLastScreenshot] = useState<string | null>(null);
  // What the agent is doing right now, for the status bar. Rebuilt from events, never persisted.
  const [taskProgress, setTaskProgress] = useState<TaskProgress>(IDLE_PROGRESS);
  const [swarmParts, setSwarmParts] = useState<SwarmPart[]>([]);
  const [researchPlan, showResearchPlan] = useState<ResearchPlan | null>(null);
  const [awayTask, setAwayTask] = useState<AwayTask | null>(null);
  const [runsElsewhere, showRunsElsewhere] = useState(false);
  const runsElsewhereRef = useRef(false);
  // A new chat starts in the default mode from Appearance settings; switching modes applies to this chat only.
  const appearance = useAppearance();
  const [taskMode, setTaskMode] = useState<TaskMode>(appearance.defaultMode);
  const defaultModeRef = useRef(appearance.defaultMode);
  useEffect(() => {
    // A changed default applies at once when nothing has been sent yet in this chat.
    if (defaultModeRef.current !== appearance.defaultMode) {
      defaultModeRef.current = appearance.defaultMode;
      setTaskMode(appearance.defaultMode);
    }
  }, [appearance.defaultMode]);

  // Refs for specific UI components
  const setInputTextRef = useRef<((text: string, append?: boolean) => void) | null>(null);
  const stoppingRef = useRef(false);
  /** The chat asked about as the panel opened, until something else is on screen. */
  const askedAboutRef = useRef<string | null>(null);

  // Use specialized hooks
  const { hasConfiguredModels } = useConfig();
  const {
    favoritePrompts,
    handleBookmarkDelete,
    addFavoritePrompt,
  } = useFavoritePrompts();

  const {
    messages,
    sessionIdRef,
    chatSessions,
    appendMessage,
    saveMessage,
    loadChatSessions,
    handleSessionSelect: loadSessionFromHistory,
    handleSessionDelete: deleteSession,
    createNewSession,
    resetSession,
  } = useChatSession();

  /** Closing and reopening the panel quickly finds the task still ending: its events open its chat instead of landing in an empty one. */
  const adoptSession = useCallback(
    (taskId: string) => {
      if (taskId !== askedAboutRef.current) return false;
      askedAboutRef.current = null;
      sessionIdRef.current = taskId;
      // After this event is handled, so what it adds to the chat is in the store by the time the chat is read.
      void Promise.resolve().then(() => loadSessionFromHistory(taskId));
      return true;
    },
    [loadSessionFromHistory, sessionIdRef],
  );

  /** Shows a plan and keeps it for when its chat is opened again; null drops the one on screen. */
  const setResearchPlan = useCallback(
    (plan: ResearchPlan | null) => {
      if (plan) void chrome.storage.session.set({ [planKey(plan.runId)]: plan });
      else if (sessionIdRef.current) void chrome.storage.session.remove(planKey(sessionIdRef.current));
      if (!plan || plan.runId === sessionIdRef.current) showResearchPlan(plan);
    },
    [sessionIdRef],
  );

  /** This chat's task runs in another window's panel, or no longer does: then what happened there is read from the history. */
  const setRunsElsewhere = useCallback(
    (elsewhere: boolean, over = false) => {
      if (runsElsewhereRef.current === elsewhere) return;
      runsElsewhereRef.current = elsewhere;
      showRunsElsewhere(elsewhere);
      if (elsewhere) {
        setInputEnabled(true);
        setShowStopButton(false);
        setIsWaitingForHuman(false);
        setPausedReason(null);
        setResumableTask(null);
        setSwarmParts([]);
        return;
      }
      const chat = sessionIdRef.current;
      // ponytail: a fixed wait for the other panel to finish writing; storage has no "done" to listen for.
      setTimeout(() => {
        if (!chat || chat !== sessionIdRef.current) return;
        void loadSessionFromHistory(chat).then(() => over && reattachRef.current?.(chat));
      }, 600);
    },
    [loadSessionFromHistory, sessionIdRef],
  );
  const reattachRef = useRef<((taskId: string) => void) | null>(null);

  const {
    portRef,
    isReplayingRef,
    setupConnection,
    stopConnection,
    sendMessage,
    requestReattach,
  } = useAgentConnection({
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
    isTaskActive: showStopButton || isWaitingForHuman,
  });

  reattachRef.current = requestReattach;

  const { isRecording, handleMicClick } = useSpeechRecognition({
    appendMessage,
    setIsProcessingSpeech,
    setupConnection,
    sendMessage,
  });

  // Keep replaying ref in sync
  useEffect(() => {
    isReplayingRef.current = isReplaying;
  }, [isReplaying, isReplayingRef]);

  const {
    handleSendMessage,
    handleStopTask,
    handlePauseTask,
    handleResumeTask,
    handleResumeSavedTask: resumeSavedTask,
    handleDiscardSavedTask,
    handleStartResearch,
    handleCancelResearch,
  } = useTaskExecution({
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
    isTaskRunning: showStopButton,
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
  });

  // Connect as soon as the panel opens. No chat is open yet, so ask about the most recently used session: a task
  // interrupted while the panel was closed belongs to it, and its Resume notice then shows without any typing.
  useEffect(() => {
    setupConnection();
    chatHistoryStore
      .getSessionsMetadata()
      .then(sessions => {
        const latest = sessions.reduce<ChatSessionMetadata | null>(
          (newest, session) => (!newest || session.updatedAt > newest.updatedAt ? session : newest),
          null,
        );
        if (!latest || sessionIdRef.current) return;
        askedAboutRef.current = latest.id;
        requestReattach(latest.id);
      })
      .catch(error => console.error('Failed to look up the latest session:', error));
  }, [setupConnection, requestReattach, sessionIdRef]);

  /** Resumes the offered saved task inside its own session, loading that session if another view is showing. */
  const handleResumeSavedTask = useCallback(async () => {
    if (resumableTask && sessionIdRef.current !== resumableTask.taskId) {
      await loadSessionFromHistory(resumableTask.taskId);
    }
    await resumeSavedTask();
  }, [loadSessionFromHistory, resumableTask, resumeSavedTask, sessionIdRef]);

  /** Clears everything shown about a run, which belongs to the chat being left. */
  const clearRun = useCallback(() => {
    setInputEnabled(true);
    setShowStopButton(false);
    setIsWaitingForHuman(false);
    setPausedReason(null);
    setResumableTask(null);
    setTaskProgress(IDLE_PROGRESS);
    setSwarmParts([]);
    showResearchPlan(null);
    setAwayTask(null);
    runsElsewhereRef.current = false;
    showRunsElsewhere(false);
    // The last frame is often a signed-in page: it never outlives the chat it came from.
    setLastScreenshot(null);
  }, []);

  const handleNewChat = useCallback(() => {
    // A running or waiting task is cancelled first rather than left running out of sight, once the user confirms:
    // the button sits beside the live badge, so a stray click must not throw a task's work away.
    if (showStopButton || isWaitingForHuman) {
      if (!window.confirm(t('nav_newChat_confirmStop'))) return;
      // The port stays open: closing it here told the background the panel had gone, which turned the stop into a
      // pause, so the stopped task was offered again later and its border stayed on the page.
      const recorded = handleStopTask();
      // The event that says it stopped comes after this chat is closed, so its history gets that line now.
      if (!recorded) appendMessage({ actor: Actors.SYSTEM, content: t('exec_task_cancel'), timestamp: Date.now(), isFailed: false, isCancelled: true });
    }
    askedAboutRef.current = null;
    try {
      sendMessage({ type: 'leave_chat' });
    } catch {
      // Not connected: nothing to leave.
    }
    resetSession();
    setTaskMode(defaultModeRef.current);
    clearRun();
    void loadChatSessions();
  }, [appendMessage, clearRun, handleStopTask, isWaitingForHuman, loadChatSessions, resetSession, sendMessage, showStopButton]);

  // Auto-load sessions on mount so welcome page can show recent history
  useEffect(() => {
    loadChatSessions();
  }, [loadChatSessions]);

  const handleLoadHistory = useCallback(async () => {
    await loadChatSessions();
    setShowHistory(true);
  }, [loadChatSessions]);

  const handleBackToChat = useCallback(() => setShowHistory(false), []);

  const handleSessionSelect = useCallback(async (sessionId: string) => {
    // The chat already on screen, perhaps with its task running: just show it again.
    if (sessionId !== sessionIdRef.current) {
      if (!(await loadSessionFromHistory(sessionId))) return;
      clearRun();
      setTaskMode(defaultModeRef.current);
      stoppingRef.current = false;
      // The opened chat may have a task that is running or saved; this brings its controls back.
      requestReattach(sessionId);
      const kept = (await chrome.storage.session.get(planKey(sessionId)))[planKey(sessionId)] as ResearchPlan | undefined;
      if (kept && sessionIdRef.current === sessionId) showResearchPlan(kept);
    }
    setShowHistory(false);
  }, [clearRun, loadSessionFromHistory, requestReattach, sessionIdRef]);

  const handleSessionDelete = useCallback(
    async (sessionId: string) => {
      if (sessionId === sessionIdRef.current) {
        if (showStopButton || isWaitingForHuman) handleStopTask();
        clearRun();
      }
      else {
        // Its task may be running or saved: with the chat gone, nothing on screen could stop it.
        try {
          sendMessage({ type: 'discard_saved_task', taskId: sessionId });
        } catch {
          // Not connected: nothing runs.
        }
        if (awayTask?.taskId === sessionId) setAwayTask(null);
      }
      if (resumableTask?.taskId === sessionId) handleDiscardSavedTask();
      await deleteSession(sessionId);
    },
    [awayTask, clearRun, deleteSession, handleDiscardSavedTask, handleStopTask, isWaitingForHuman, resumableTask, sendMessage, sessionIdRef, showStopButton],
  );

  /** Moves the task another window is showing to this panel. */
  const handleShowHere = useCallback(() => {
    if (sessionIdRef.current) requestReattach(sessionIdRef.current, true);
  }, [requestReattach, sessionIdRef]);

  /** Saves a past chat's first request, to start from again on the empty screen. */
  const handleSessionBookmark = useCallback(
    async (sessionId: string) => {
      const session = await chatHistoryStore.getSession(sessionId).catch(() => null);
      const request = session?.messages.find(message => message.actor === Actors.USER)?.content;
      if (session && request) await addFavoritePrompt(session.title, request);
    },
    [addFavoritePrompt],
  );

  useEffect(() => {
    return () => {
      stopConnection();
    };
  }, [stopConnection]);

  return {
    messages,
    inputEnabled,
    showStopButton,
    isWaitingForHuman,
    isPaused: pausedReason !== null,
    pausedReason,
    resumableTask,
    /** What is typed now answers a question, asked just now or left open by a saved task. */
    answersQuestion: isWaitingForHuman || (resumableTask?.status === 'waiting_human' && resumableTask.taskId === sessionIdRef.current),
    showHistory,
    chatSessions,
    appearance,
    favoritePrompts,
    hasConfiguredModels,
    isRecording,
    isProcessingSpeech,
    lastScreenshot,
    taskProgress,
    swarmParts,
    researchPlan,
    setResearchPlan,
    awayTask,
    runsElsewhere,
    handleShowHere,
    handleStartResearch,
    handleCancelResearch,
    taskMode,
    setTaskMode,
    setInputTextRef,
    handleSendMessage,
    handleStopTask,
    handlePauseTask,
    handleResumeTask,
    handleResumeSavedTask,
    handleDiscardSavedTask,
    handleMicClick,
    handleNewChat,
    handleLoadHistory,
    handleBackToChat,
    handleSessionSelect,
    handleSessionDelete,
    handleSessionBookmark,
    handleBookmarkDelete,
  };
};
