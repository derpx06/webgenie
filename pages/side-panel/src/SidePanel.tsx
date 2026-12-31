import ResearchPlanCard from './components/ResearchPlanCard';
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { t } from '@extension/i18n';
import { Actors, generalSettingsStore } from '@extension/storage';
import ChatHistoryList from './components/ChatHistoryList';
import ChatInput from './components/ChatInput';
import EmptyChat from './components/EmptyChat';
import MessageList from './components/MessageList';
import { ResumableNotice, SystemNotice } from './components/message-list/SystemNotice';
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
    isWaitingForHuman,
    isPaused,
    pausedReason,
    resumableTask,
    answersQuestion,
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
  } = useSidePanelController();

  const [isDebugExtractingDom, setIsDebugExtractingDom] = useState(false);
  const { scrollRef, isPinned, jumpToLatest } = useStickyScroll(messages, swarmParts, researchPlan, lastScreenshot, pausedReason, resumableTask);

  // When the running task started, for the header's elapsed time: a message that steers it does not start it again. Until
  // the background says so (a task being split or planned), the newest request.
  const startedAt = useMemo(() => {
    if (taskProgress.startedAt) return taskProgress.startedAt;
    for (let i = messages.length - 1; i >= 0; i--) {
      if (messages[i].actor === Actors.USER) return messages[i].timestamp;
    }
    return null;
  }, [messages, taskProgress.startedAt]);
  const live = isWaitingForHuman ? 'waiting' : isPaused ? 'paused' : showStopButton ? 'working' : null;
  // The last event's phase lags behind an answer, a pause or a stop, which the controls already show.
  const { phase } = taskProgress;
  const runPhase = isWaitingForHuman ? 'waiting_human' : isPaused ? 'paused' : phase === 'waiting_human' || phase === 'paused' ? 'acting' : phase;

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

  // Text put in the box for the user to read and send: it came from a page (see "Explain this"), so it is never auto-sent.
  const [draft, setDraft] = useState<{ text: string } | null>(null);
  // The effect can run again before the cleared draft is rendered, which put the words in twice.
  const draftTaken = useRef<{ text: string } | null>(null);
  // No dependency list: the box may mount on any later render (first run, history). The guard stops a loop.
  // eslint-disable-next-line react-hooks/exhaustive-deps
  useEffect(() => {
    if (draft && draft !== draftTaken.current && setInputTextRef.current) {
      draftTaken.current = draft;
      setInputTextRef.current(draft.text, true);
      setDraft(null);
    }
  });

  // Whether the notice shown before the first task has been read. Null until the store answers, so the panel never
  // flashes the notice at someone who already accepted it.
  const [disclosureAccepted, setDisclosureAccepted] = useState<boolean | null>(null);
  useEffect(() => {
    const read = () => generalSettingsStore.getSettings().then(settings => setDisclosureAccepted(settings.dataDisclosureAcceptedAt !== null));
    void read();
    return generalSettingsStore.subscribe(() => void read());
  }, []);

  // A request from the address bar or the context menu, held until the panel is ready to send it.
  const [pendingPrompt, setPendingPrompt] = useState<string | null>(null);
  useEffect(() => {
    const PENDING_KEY = 'pendingOmniboxPrompt';
    // Each browser window can have a panel open; only the one in the window it was asked in takes it.
    const here = chrome.windows.getCurrent().then(window => window.id);
    const take = async (value: unknown) => {
      const { prompt, draft: text, windowId } = (value ?? {}) as { prompt?: string; draft?: string; windowId?: number };
      if (!(prompt ?? text) || (windowId !== undefined && windowId !== (await here))) return;
      if (prompt) setPendingPrompt(prompt);
      else setDraft({ text: text ?? '' });
      void chrome.storage.session.remove(PENDING_KEY);
    };
    chrome.storage.session.get(PENDING_KEY, result => void take(result?.[PENDING_KEY]));
    const onChanged = (changes: Record<string, chrome.storage.StorageChange>) => void take(changes[PENDING_KEY]?.newValue);
    chrome.storage.session.onChanged.addListener(onChanged);
    return () => chrome.storage.session.onChanged.removeListener(onChanged);
  }, []);

  useEffect(() => {
    if (!pendingPrompt || hasConfiguredModels !== true || disclosureAccepted !== true) return;
    setPendingPrompt(null);
    handleBackToChat();
    // While a task runs or waits, a new request would steer it or answer its question: the person decides instead.
    if (showStopButton || isWaitingForHuman) setDraft({ text: pendingPrompt });
    else void handleSendMessage(pendingPrompt);
  }, [pendingPrompt, hasConfiguredModels, disclosureAccepted, showStopButton, isWaitingForHuman, handleBackToChat, handleSendMessage]);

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
    const doc = document as Document & { startViewTransition?: (cb: () => Promise<void>) => { ready: Promise<void> } };
    if (messages.length > 0 || !doc.startViewTransition || !appearance.animations || matchMedia('(prefers-reduced-motion: reduce)').matches) {
      return handleSendMessage(...args);
    }
    const transition = doc.startViewTransition(
      () =>
        new Promise<void>(resolve => {
          firstMessageShown.current = resolve;
          setTimeout(resolve, 400);
          void handleSendMessage(...args);
        }),
    );
    // A panel hidden meanwhile skips the animation, and says so by rejecting; the message is sent either way.
    transition.ready.catch(() => undefined);
    return Promise.resolve();
  };

  const away = awayTask && (
    <SystemNotice action={{ label: t('run_openChat'), onClick: () => void handleSessionSelect(awayTask.taskId) }}>{awayTask.needsYou ? t('run_otherChatAsks') : t('run_otherChat')}</SystemNotice>
  );
  const composer = (
    <ChatInput
      onSendMessage={send}
      onStopTask={handleStopTask}
      onPauseTask={handlePauseTask}
      onResumeTask={handleResumeTask}
      isPaused={isPaused}
      isWaitingForHuman={isWaitingForHuman}
      answersQuestion={answersQuestion}
      // Until the task has begun (it is being split or planned) there is nothing to pause or steer yet.
      canControl={phase !== 'idle' || swarmParts.length > 0}
      isFollowUp={messages.length > 0}
      onMicClick={handleMicClick}
      isRecording={isRecording}
      isProcessingSpeech={isProcessingSpeech}
      disabled={runsElsewhere || (!inputEnabled && !showStopButton)}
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
          onBackToChat={handleBackToChat}
          onNewChat={handleNewChat}
          onLoadHistory={handleLoadHistory}
          mode={taskMode}
          onModeChange={setTaskMode}
          defaultMode={appearance.defaultMode}
          live={live}
          ended={phase === 'done' ? 'finished' : phase === 'failed' ? 'failed' : phase === 'cancelled' ? 'stopped' : null}
          startedAt={startedAt}
          modeLocked={live !== null}
        />
      )}

      <main className="contents">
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
          savedPrompts={favoritePrompts}
          onDeletePrompt={handleBookmarkDelete}
          isDebugExtractingDom={isDebugExtractingDom}
          onDebugExtractDom={import.meta.env.DEV ? handleDebugExtractDom : undefined}
          onSelectPrompt={text => setInputTextRef.current?.(text)}
          onSelectSession={handleSessionSelect}>
          {resumableTask && (
            <div className="mb-3">
              <ResumableNotice task={resumableTask} onResume={handleResumeSavedTask} onDiscard={handleDiscardSavedTask} />
            </div>
          )}
          {away && <div className="mb-3">{away}</div>}
          {composer}
        </EmptyChat>
      ) : (
        <>
          <h1 className="sr-only">WebGenie</h1>
          <div className="relative flex min-h-0 flex-1 flex-col">
            <div className="wg-scroll" ref={scrollRef}>
              <MessageList
                messages={messages}
                swarmParts={swarmParts}
                onOptionSelect={handleSendMessage}
                isTaskRunning={showStopButton || runsElsewhere}
                runPhase={runPhase}
                pausedReason={pausedReason}
                resumableTask={resumableTask}
                onResumeSavedTask={handleResumeSavedTask}
                onDiscardSavedTask={handleDiscardSavedTask}
              />
              <AgentSight screenshot={lastScreenshot} isActive={showStopButton} />
              {researchPlan && <ResearchPlanCard key={researchPlan.runId} plan={researchPlan} onStart={handleStartResearch} onCancel={handleCancelResearch} onChange={setResearchPlan} />}
            </div>

            {!isPinned && (
              <button type="button" className="wg-jump" onClick={jumpToLatest} aria-label={t('trail_jumpToLatest')} title={t('trail_jumpToLatest')}>
                <IconChevron size={16} />
              </button>
            )}
          </div>

          <div className="wg-composer">
            {(runsElsewhere || awayTask) && (
              <div className="mb-2">
                {runsElsewhere ? (
                  <SystemNotice action={{ label: t('run_showHere'), onClick: handleShowHere }}>{t('run_otherWindow')}</SystemNotice>
                ) : (
                  away
                )}
              </div>
            )}
            {composer}
          </div>
        </>
      )}
      </main>
    </div>
  );
};

export default SidePanel;
