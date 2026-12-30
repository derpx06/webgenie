import { useEffect, useRef, useState } from 'react';
import { t } from '@extension/i18n';
import { AttachmentBar, RecordingOverlay } from './chat-input/Visuals';
import { ChatActionButtons } from './chat-input/Controls';
import { TabMentionsDropdown } from './chat-input/TabMentionsDropdown';
import { useChatInput, type SetInputText, type UploadFile } from './chat-input/useChatInput';
import Menu from './Menu';
import { IconMic, IconPaperclip, IconPlus, IconTabs } from './icons';

interface ChatInputProps {
  onSendMessage: (text: string, displayText?: string, secrets?: string[], files?: UploadFile[]) => void;
  onStopTask: () => void;
  onPauseTask: () => void;
  onResumeTask: () => void;
  isPaused: boolean;
  isWaitingForHuman: boolean;
  answersQuestion: boolean;
  /** The running task has begun, so it can be paused and steered. */
  canControl: boolean;
  /** There is a conversation already: what is typed continues it. */
  isFollowUp?: boolean;
  onMicClick?: () => void;
  isRecording?: boolean;
  isProcessingSpeech?: boolean;
  disabled: boolean;
  showStopButton: boolean;
  setContent?: (setter: SetInputText | null) => void;
}

type ActiveTab = { host: string; favicon?: string } | null;

/** The page the next task starts on: the active tab of this window. */
const useActiveTab = (): ActiveTab => {
  const [tab, setTab] = useState<ActiveTab>(null);
  useEffect(() => {
    if (!chrome.tabs) return undefined;
    const read = () =>
      chrome.tabs.query({ active: true, currentWindow: true }, ([active]) => {
        try {
          const url = new URL(active?.url ?? '');
          setTab(url.protocol.startsWith('http') ? { host: url.hostname.replace(/^www\./, ''), favicon: active?.favIconUrl } : null);
        } catch {
          setTab(null);
        }
      });
    read();
    const onUpdated = (_id: number, info: chrome.tabs.TabChangeInfo) => {
      if (info.url || info.favIconUrl || info.status === 'complete') read();
    };
    chrome.tabs.onActivated.addListener(read);
    chrome.tabs.onUpdated.addListener(onUpdated);
    return () => {
      chrome.tabs.onActivated.removeListener(read);
      chrome.tabs.onUpdated.removeListener(onUpdated);
    };
  }, []);
  return tab;
};

export default function ChatInput({
  onSendMessage,
  onStopTask,
  onPauseTask,
  onResumeTask,
  isPaused,
  isWaitingForHuman,
  answersQuestion,
  canControl,
  isFollowUp = false,
  onMicClick,
  isRecording = false,
  isProcessingSpeech = false,
  disabled,
  showStopButton,
  setContent,
}: ChatInputProps) {
  const {
    text,
    attachedFiles,
    tooBig,
    isEmpty,
    showMentions,
    setShowMentions,
    mentionQuery,
    textareaRef,
    fileInputRef,
    isSendButtonDisabled,
    handleTextChange,
    handleMentionSelect,
    handleSubmit,
    handleKeyDown,
    startMention,
    handleFileChange,
    handleRemoveFile,
  } = useChatInput(onSendMessage, setContent, disabled || (showStopButton && !isPaused && !canControl));

  const [moreOpen, setMoreOpen] = useState(false);
  const moreRef = useRef<HTMLButtonElement>(null);
  const page = useActiveTab();

  return (
    <form onSubmit={handleSubmit} className="relative">
      <RecordingOverlay isRecording={isRecording} />

      {showMentions && <TabMentionsDropdown searchQuery={mentionQuery} onSelect={handleMentionSelect} onClose={() => setShowMentions(false)} />}

      <div className="wg-composer-box" data-disabled={disabled && !showStopButton} data-running={showStopButton && !isPaused}>
        <AttachmentBar attachedFiles={attachedFiles} onRemoveFile={handleRemoveFile} />
        {tooBig.length > 0 && (
          <p role="alert" className="wg-meta break-words px-4 pt-3" style={{ color: 'var(--wg-err)' }}>
            {t('chat_input_fileTooBig', [tooBig.join(', ')])}
          </p>
        )}

        <label htmlFor="wg-composer-text" className="sr-only">
          {t('chat_input_editor')}
        </label>
        <textarea
          id="wg-composer-text"
          ref={textareaRef}
          className="wg-composer-text"
          value={text}
          onChange={handleTextChange}
          onKeyDown={handleKeyDown}
          onBlur={() => setShowMentions(false)}
          disabled={disabled}
          rows={2}
          placeholder={answersQuestion ? t('chat_input_answer_placeholder') : showStopButton ? t('chat_input_steer_placeholder') : isFollowUp ? t('chat_input_followup_placeholder') : t('chat_input_placeholder')}
        />

        <div className="wg-composer-bar">
          <button
            ref={moreRef}
            type="button"
            className="wg-icon-btn wg-icon-btn-ring"
            onClick={() => setMoreOpen(o => !o)}
            disabled={disabled}
            aria-haspopup="menu"
            aria-expanded={moreOpen}
            aria-label={t('chat_input_more')}
            title={t('chat_input_more')}>
            <IconPlus size={17} />
          </button>
          <Menu anchorRef={moreRef} open={moreOpen} onClose={() => setMoreOpen(false)} placement="above" width={240} label={t('chat_input_more')}>
            <button
              type="button"
              role="menuitem"
              className="wg-menu-item items-center"
              onClick={() => {
                setMoreOpen(false);
                fileInputRef.current?.click();
              }}>
              <IconPaperclip size={17} style={{ color: 'var(--wg-text-2)' }} />
              <span className="wg-menu-title">{t('chat_input_attach')}</span>
            </button>
            <button
              type="button"
              role="menuitem"
              className="wg-menu-item items-center"
              onClick={() => {
                setMoreOpen(false);
                startMention();
              }}>
              <IconTabs size={17} style={{ color: 'var(--wg-text-2)' }} />
              <span className="wg-menu-title">{t('chat_input_includeTab')}</span>
            </button>
          </Menu>
          <input ref={fileInputRef} type="file" multiple onChange={handleFileChange} className="hidden" />

          {page && !showStopButton && !isWaitingForHuman && (
            <span className="wg-chip ml-1 min-w-0" title={t('chat_input_onPage', [page.host])}>
              {page.favicon ? (
                <span className="wg-fav">
                  <img src={page.favicon} alt="" />
                </span>
              ) : (
                <span className="wg-fav">{page.host[0]}</span>
              )}
              <span className="truncate">{page.host}</span>
            </span>
          )}

          <div className="ml-auto flex items-center gap-1">
            {onMicClick && (
              <button
                type="button"
                className={`wg-icon-btn wg-icon-btn-round ${isRecording ? 'wg-icon-btn-active' : ''}`}
                onClick={onMicClick}
                disabled={disabled || isProcessingSpeech}
                aria-pressed={isRecording}
                aria-label={isRecording ? t('chat_stt_recording_stop') : t('chat_stt_input_start')}
                title={isRecording ? t('chat_stt_recording_stop') : t('chat_stt_input_start')}>
                {isProcessingSpeech ? <span className="wg-spinner" /> : <IconMic size={17} />}
              </button>
            )}
            <ChatActionButtons
              showStopButton={showStopButton}
              onStopTask={onStopTask}
              isPaused={isPaused}
              isWaitingForHuman={isWaitingForHuman}
              canControl={canControl}
              onPauseTask={onPauseTask}
              onResumeTask={onResumeTask}
              isEmpty={isEmpty}
              isSendButtonDisabled={isSendButtonDisabled}
            />
          </div>
        </div>
      </div>
    </form>
  );
}
