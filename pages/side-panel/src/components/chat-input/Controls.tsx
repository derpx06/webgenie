import { t } from '@extension/i18n';
import { IconPause, IconPlay, IconSend, IconStop } from '../icons';

interface ChatActionButtonsProps {
  showStopButton: boolean;
  onStopTask: () => void;
  isPaused: boolean;
  /** The task has asked something: there is an answer to send, and still a task to stop. */
  isWaitingForHuman: boolean;
  /** The task has begun, so it can be paused. */
  canControl: boolean;
  onPauseTask: () => void;
  onResumeTask: () => void;
  /** Nothing is typed. */
  isEmpty: boolean;
  isSendButtonDisabled: boolean;
}

/**
 * The composer's right-hand controls. While a task runs they control that run: pause or resume, stop, and (once
 * something is typed) send it to the running task as a steer. Stop stays in reach whatever else is offered.
 */
export const ChatActionButtons = ({
  showStopButton,
  onStopTask,
  isPaused,
  isWaitingForHuman,
  canControl,
  onPauseTask,
  onResumeTask,
  isEmpty,
  isSendButtonDisabled,
}: ChatActionButtonsProps) => {
  const sendLabel = showStopButton ? t('chat_buttons_steer') : t('chat_buttons_send');
  const send = (
    <button type="submit" className="wg-send" disabled={isSendButtonDisabled} aria-label={sendLabel} title={sendLabel}>
      <IconSend size={17} />
    </button>
  );
  const stop = (className: string) => (
    <button type="button" className={className} onClick={onStopTask} aria-label={t('chat_buttons_stop')} title={t('chat_buttons_stop')}>
      <IconStop />
    </button>
  );
  if (!showStopButton) {
    return (
      <>
        {isWaitingForHuman && stop('wg-icon-btn wg-icon-btn-ring')}
        {send}
      </>
    );
  }
  return (
    <>
      <button
        type="button"
        className="wg-icon-btn wg-icon-btn-ring"
        onClick={isPaused ? onResumeTask : onPauseTask}
        disabled={!isPaused && !canControl}
        aria-label={isPaused ? t('chat_buttons_resume') : t('chat_buttons_pause')}
        title={isPaused ? t('chat_buttons_resume') : t('chat_buttons_pause')}>
        {isPaused ? <IconPlay size={15} /> : <IconPause size={15} />}
      </button>
      {isEmpty ? (
        stop('wg-send wg-send-stop')
      ) : (
        <>
          {stop('wg-icon-btn wg-icon-btn-ring')}
          {send}
        </>
      )}
    </>
  );
};
