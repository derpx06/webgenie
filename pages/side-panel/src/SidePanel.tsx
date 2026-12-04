import SwarmParts from './components/SwarmParts';
import ResearchPlanCard from './components/ResearchPlanCard';
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { t } from '@extension/i18n';
import { Actors, generalSettingsStore } from '@extension/storage';
import ChatHistoryList from './components/ChatHistoryList';
import ChatInput from './components/ChatInput';
import EmptyChat from './components/EmptyChat';
import MessageList from './components/MessageList';
import { ResumableNotice } from './components/message-list/SystemNotice';
import SidePanelHeader from './components/SidePanelHeader';
import { AgentSight } from './components/AgentSight';
import FirstRun from './components/FirstRun';
import { IconChevron } from './components/icons';
import { useSidePanelController } from './hooks/useSidePanelController';
import { appearanceAttrs } from './hooks/useTheme';
import { useStickyScroll } from './hooks/useStickyScroll';
import { extractCurrentPageDomForTesting } from './devtools/domDebug';

declare global {
  interface Window {
    extractCurrentPageDomForTesting?: typeof extractCurrentPageDomForTesting;
  }
}

const SidePanel = () => {
  const {
    messages,
    inputEnabled,
    showStopButton,
    isPaused,
    pausedReason,
    resumableTask,
    showHistory,
    chatSessions,
    appearance,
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
  } = useSidePanelController();

  const pendingOmniboxPrompt = useRef<string | null>(null);
  const [isDebugExtractingDom, setIsDebugExtractingDom] = useState(false);
  const { scrollRef, endRef, isPinned, jumpToLatest } = useStickyScroll(messages);

  // When the running task started: the newest request, for the header's elapsed time.
  const startedAt = useMemo(() => {
    for (let i = messages.length - 1; i >= 0; i--) {
      if (messages[i].actor === Actors.USER) return messages[i].timestamp;
    }
    return null;
  }, [messages]);
  const live =
    taskProgress.phase === 'waiting_human'
      ? 'waiting'
      : isPaused
        ? 'paused'
        : showStopButton
          ? 'working'
          : null;

  const handleDebugExtractDom = useCallback(async () => {
    setIsDebugExtractingDom(true);
    try {
      await extractCurrentPageDomForTesting();
    } finally {
      setIsDebugExtractingDom(false);
    }
  }, []);

  useEffect(() => {
    window.extractCurrentPageDomForTesting = extractCurrentPageDomForTesting;
    return () => {
      delete window.extractCurrentPageDomForTesting;
    };
  }, []);

  useEffect(() => {
    const PENDING_KEY = 'pendingOmniboxPrompt';

    const storePrompt = (prompt: string) => {
      if (!prompt.trim()) return;
      chrome.storage.session.remove(PENDING_KEY);
      pendingOmniboxPrompt.current = prompt.trim();
    };

    chrome.storage.session.get(PENDING_KEY, result => {
      const pending = result?.[PENDING_KEY];
      if (typeof pending === 'string') storePrompt(pending);
    });

    const onStorageChanged = (changes: Record<string, chrome.storage.StorageChange>, area: string) => {
      if (area !== 'session') return;
      const newValue = changes[PENDING_KEY]?.newValue;
      if (typeof newValue === 'string') {
        storePrompt(newValue);
        if (hasConfiguredModels === true) {
          const prompt = pendingOmniboxPrompt.current;
          pendingOmniboxPrompt.current = null;
          if (prompt) handleSendMessage(prompt);
        }
      }
    };

    chrome.storage.onChanged.addListener(onStorageChanged);
    return () => chrome.storage.onChanged.removeListener(onStorageChanged);
  }, [hasConfiguredModels, handleSendMessage]);

  useEffect(() => {
    if (hasConfiguredModels === true && pendingOmniboxPrompt.current) {
      const prompt = pendingOmniboxPrompt.current;
      pendingOmniboxPrompt.current = null;
      handleSendMessage(prompt);
    }
  }, [hasConfiguredModels, handleSendMessage]);

  // Whether the notice shown before the first task has been read. Null until the store answers, so the panel never
  // flashes the notice at someone who already accepted it.
  const [disclosureAccepted, setDisclosureAccepted] = useState<boolean | null>(null);
  useEffect(() => {
    const read = () => generalSettingsStore.getSettings().then(settings => setDisclosureAccepted(settings.dataDisclosureAcceptedAt !== null));
    void read();
    return generalSettingsStore.subscribe(() => void read());
  }, []);

  // The first message moves the composer from the middle of the empty screen to the bottom; a view transition
  // carries it there instead of letting it jump. The transition holds the old frame until the message is on screen
  // (at most 400 ms), then animates between the two.
  const firstMessageShown = useRef<(() => void) | null>(null);
  useLayoutEffect(() => {
    if (messages.length > 0) {
      firstMessageShown.current?.();
      firstMessageShown.current = null;
    }
  }, [messages.length]);
  const send: typeof handleSendMessage = (...args) => {
    const doc = document as Document & { startViewTransition?: (cb: () => Promise<void>) => void };
    if (messages.length > 0 || !doc.startViewTransition || !appearance.animations || matchMedia('(prefers-reduced-motion: reduce)').matches) {
      return handleSendMessage(...args);
    }
    doc.startViewTransition(
      () =>
        new Promise<void>(resolve => {
          firstMessageShown.current = resolve;
          setTimeout(resolve, 400);
          void handleSendMessage(...args);
        }),
    );
    return Promise.resolve();
  };

  const composer = (
    <ChatInput
      onSendMessage={send}
      onStopTask={handleStopTask}
      onPauseTask={handlePauseTask}
      onResumeTask={handleResumeTask}
      isPaused={isPaused}
      onMicClick={handleMicClick}
      isRecording={isRecording}
      isProcessingSpeech={isProcessingSpeech}
      disabled={!inputEnabled && !showStopButton}
      showStopButton={showStopButton}
      setContent={setter => {
        setInputTextRef.current = setter;
      }}
    />
  );

  return (
    <div className="wg-root wg-shell wg-grain" {...appearanceAttrs(appearance)}>
      {(hasConfiguredModels === true || showHistory) && disclosureAccepted !== false && (
        <SidePanelHeader
          showHistory={showHistory}
          onBackToChat={() => handleBackToChat(false)}
          onNewChat={handleNewChat}
          onLoadHistory={handleLoadHistory}
          mode={taskMode}
          onModeChange={setTaskMode}
          defaultMode={appearance.defaultMode}
          live={live}
          startedAt={startedAt}
          modeLocked={showStopButton || isPaused}
        />
      )}

      {showHistory ? (
        <div className="wg-scroll">
          <ChatHistoryList
            sessions={chatSessions}
            onSessionSelect={handleSessionSelect}
            onSessionDelete={handleSessionDelete}
            onSessionBookmark={handleSessionBookmark}
          />
        </div>
      ) : hasConfiguredModels === null || disclosureAccepted === null ? (
        <div className="flex flex-1 items-center justify-center p-8">
          <span className="wg-spinner" role="status" aria-label={t('status_checkingConfig')} />
        </div>
      ) : hasConfiguredModels === false || disclosureAccepted === false ? (
        <FirstRun
          needsAcceptance={disclosureAccepted === false}
          onAccept={() => void generalSettingsStore.updateSettings({ dataDisclosureAcceptedAt: Date.now() })}
          onOpenSettings={() => chrome.runtime.openOptionsPage()}
        />
      ) : messages.length === 0 ? (
        <EmptyChat
          recentSessions={chatSessions}
          isDebugExtractingDom={isDebugExtractingDom}
          onDebugExtractDom={import.meta.env.DEV ? handleDebugExtractDom : undefined}
          onSelectPrompt={text => setInputTextRef.current?.(text)}
          onSelectSession={handleSessionSelect}>
          {resumableTask && (
            <div className="mb-3">
              <ResumableNotice task={resumableTask} onResume={handleResumeSavedTask} onDiscard={handleDiscardSavedTask} />
            </div>
          )}
          {composer}
        </EmptyChat>
      ) : (
        <>
          <div className="relative flex min-h-0 flex-1 flex-col">
            <div className="wg-scroll" ref={scrollRef}>
              <SwarmParts parts={swarmParts} />
              <MessageList
                messages={messages}
                onOptionSelect={handleSendMessage}
                isTaskRunning={showStopButton}
                runPhase={taskProgress.phase}
                pausedReason={pausedReason}
                resumableTask={resumableTask}
                onResumeSavedTask={handleResumeSavedTask}
                onDiscardSavedTask={handleDiscardSavedTask}
              />
              <AgentSight screenshot={lastScreenshot} isActive={showStopButton} />
              {researchPlan && <ResearchPlanCard key={researchPlan.runId} plan={researchPlan} onStart={handleStartResearch} onCancel={handleCancelResearch} />}
              <div ref={endRef} />
            </div>

            {!isPinned && (
              <button type="button" className="wg-jump" onClick={jumpToLatest} aria-label={t('trail_jumpToLatest')} title={t('trail_jumpToLatest')}>
                <IconChevron size={16} />
              </button>
            )}
          </div>

          <div className="wg-composer">{composer}</div>
        </>
      )}
    </div>
  );
};

export default SidePanel;
