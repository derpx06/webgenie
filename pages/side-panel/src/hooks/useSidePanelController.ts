import { t } from '@extension/i18n';
/* eslint-disable @typescript-eslint/no-explicit-any */
import { useState, useCallback, useRef, useEffect } from 'react';
import type { SwarmPart, TaskMode } from '../components/SwarmParts';
import type { ResearchPlan } from '../components/ResearchPlanCard';
import { chatHistoryStore, type ChatSessionMetadata } from '@extension/storage';

import { IDLE_PROGRESS, type TaskProgress } from '../types/event';
import { useAppearance } from './useTheme';
import { useConfig } from './useConfig';
import { useChatSession } from './useChatSession';
import { useAgentConnection } from './useAgentConnection';
import type { ResumableTask } from './useAgentConnection';
import { useSpeechRecognition } from './useSpeechRecognition';
import { useFavoritePrompts } from './useFavoritePrompts';
import { useTaskExecution } from './useTaskExecution';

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
  const [researchPlan, setResearchPlan] = useState<ResearchPlan | null>(null);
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
  const setInputTextRef = useRef<((text: string) => void) | null>(null);

  // Use specialized hooks
  const isDarkMode = appearance.isDark;
  const { hasConfiguredModels } = useConfig();
  const {
    favoritePrompts,
    handleBookmarkUpdateTitle,
    handleBookmarkDelete,
    handleBookmarkReorder,
    addFavoritePrompt
  } = useFavoritePrompts();

  const {
    messages,
    currentSessionId,
    sessionIdRef,
    chatSessions,
    isFollowUpMode,
    setIsFollowUpMode,
    isHistoricalSession,
    setIsHistoricalSession,
    messagesEndRef,
    appendMessage,
    loadChatSessions,
    handleSessionSelect: loadSessionFromHistory,
    handleSessionDelete,
    createNewSession,
    resetSession,
  } = useChatSession();

  const {
    portRef,
    isReplayingRef,
    setupConnection,
    stopConnection,
    sendMessage,
    requestReattach,
  } = useAgentConnection({
    appendMessage,
    setIsFollowUpMode,
    setInputEnabled,
    setShowStopButton,
    setIsReplaying,
    setIsHistoricalSession,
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
    isTaskActive: showStopButton || isWaitingForHuman,
  });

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
    isHistoricalSession,
    isFollowUpMode,
    appendMessage,
    createNewSession,
    setupConnection,
    sendMessage,
    setInputEnabled,
    setShowStopButton,
    setIsFollowUpMode,
    setIsHistoricalSession,
    setIsReplaying,
    isWaitingForHuman,
    isTaskRunning: showStopButton,
    setIsWaitingForHuman,
    setPausedReason,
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
        if (latest && !sessionIdRef.current) requestReattach(latest.id);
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

  /**
   * Resets the current view and background connection to start a fresh interaction.
   */
  const handleNewChat = useCallback(() => {
    // A running or waiting task is cancelled first rather than left running out of sight, once the user confirms:
    // the button sits beside the live badge, so a stray click must not throw a task's work away.
    if (showStopButton || isWaitingForHuman) {
      if (!window.confirm(t('nav_newChat_confirmStop'))) return;
      void handleStopTask();
    }
    resetSession();
    setTaskMode(defaultModeRef.current);
    setInputEnabled(true);
    setShowStopButton(false);
    setPausedReason(null);
    setResumableTask(null);
    setTaskProgress(IDLE_PROGRESS);
    // The last frame of a finished task is often a signed-in page, and it used to outlive the task, the chat and
    // the session alike — still on screen in a brand new conversation.
    setLastScreenshot(null);
    stopConnection();
  }, [handleStopTask, isWaitingForHuman, resetSession, setLastScreenshot, showStopButton, stopConnection]);

  // Auto-load sessions on mount so welcome page can show recent history
  useEffect(() => {
    loadChatSessions();
  }, [loadChatSessions]);

  const handleLoadHistory = useCallback(async () => {
    await loadChatSessions();
    setShowHistory(true);
  }, [loadChatSessions]);

  const handleBackToChat = useCallback((reset = false) => {
    setShowHistory(false);
    if (reset) {
      resetSession();
      setLastScreenshot(null);
    }
  }, [resetSession, setLastScreenshot]);

  const handleSessionSelect = useCallback(async (sessionId: string) => {
    const success = await loadSessionFromHistory(sessionId);
    if (success) {
      // An opened conversation is not running yet; the reattach below refills this if it is.
      setTaskProgress(IDLE_PROGRESS);
      setShowHistory(false);
      // Another conversation's last frame is not this one's.
      setLastScreenshot(null);
      // The opened session may have a saved task to continue.
      requestReattach(sessionId);
    }
  }, [loadSessionFromHistory, requestReattach, setLastScreenshot]);

  const handleSessionBookmark = useCallback(
    async (sessionId: string) => {
      try {
        const fullSession = await chatHistoryStore.getSession(sessionId);
        if (fullSession && fullSession.messages.length > 0) {
          const sessionTitle = fullSession.title;
          const title = sessionTitle.split(' ').slice(0, 8).join(' ');
          const taskContent = fullSession.messages[0]?.content || '';
          await addFavoritePrompt(title, taskContent);
          handleBackToChat(true);
        }
      } catch (error) {
        console.error('Failed to pin session to favorites:', error);
      }
    },
    [addFavoritePrompt, handleBackToChat],
  );

  const handleBookmarkSelect = useCallback((content: string) => {
    if (setInputTextRef.current) setInputTextRef.current(content);
  }, []);

  useEffect(() => {
    return () => {
      stopConnection();
    };
  }, [stopConnection]);

  return {
    messages,
    inputEnabled,
    showStopButton,
    isPaused: pausedReason !== null,
    pausedReason,
    resumableTask,
    currentSessionId,
    showHistory,
    chatSessions,
    isHistoricalSession,
    isDarkMode,
    appearance,
    favoritePrompts,
    hasConfiguredModels,
    isRecording,
    isProcessingSpeech,
    lastScreenshot,
    taskProgress,
    swarmParts,
    researchPlan,
    handleStartResearch,
    handleCancelResearch,
    taskMode,
    setTaskMode,
    messagesEndRef,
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
    handleBookmarkSelect,
    handleBookmarkUpdateTitle,
    handleBookmarkDelete,
    handleBookmarkReorder,
  };
};
