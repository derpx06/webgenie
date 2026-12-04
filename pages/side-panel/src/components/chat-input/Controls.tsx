import { t } from '@extension/i18n';
import { IconPause, IconPlay, IconSend, IconStop } from '../icons';

interface ChatActionButtonsProps {
  showStopButton: boolean;
  onStopTask: () => void;
  isPaused: boolean;
  onPauseTask: () => void;
  onResumeTask: () => void;
  isSendButtonDisabled: boolean;
}

/**
 * The composer's right-hand controls. While a task runs they control that run: pause or resume, stop, and (once
 * something is typed) send it to the running task as a steer.
 */
export const ChatActionButtons = ({
  showStopButton,
  onStopTask,
  isPaused,
  onPauseTask,
  onResumeTask,
  isSendButtonDisabled,
}: ChatActionButtonsProps) => {
  if (!showStopButton) {
    return (
      <button type="submit" className="wg-send" disabled={isSendButtonDisabled} aria-label={t('chat_buttons_send')} title={t('chat_buttons_send')}>
        <IconSend size={17} />
      </button>
    );
  }
  return (
    <>
      <button
        type="button"
        className="wg-icon-btn wg-icon-btn-ring"
        onClick={isPaused ? onResumeTask : onPauseTask}
        aria-label={isPaused ? t('chat_buttons_resume') : t('chat_buttons_pause')}
        title={isPaused ? t('chat_buttons_resume') : t('chat_buttons_pause')}>
        {isPaused ? <IconPlay size={15} /> : <IconPause size={15} />}
      </button>
      {!isSendButtonDisabled ? (
        <button type="submit" className="wg-send" aria-label={t('chat_buttons_steer')} title={t('chat_buttons_steer')}>
          <IconSend size={17} />
        </button>
      ) : (
        <button type="button" className="wg-send wg-send-stop" onClick={onStopTask} aria-label={t('chat_buttons_stop')} title={t('chat_buttons_stop')}>
          <IconStop />
        </button>
      )}
    </>
  );
};
