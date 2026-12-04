import { t } from '@extension/i18n';
import { IconClose, IconPaperclip } from '../icons';

interface AttachedFile {
  name: string;
  content: string;
  type: string;
}

export const AttachmentBar = ({ attachedFiles, onRemoveFile }: { attachedFiles: AttachedFile[]; onRemoveFile: (index: number) => void }) => {
  if (attachedFiles.length === 0) return null;
  return (
    <ul className="flex flex-wrap gap-1.5 px-3 pt-3">
      {attachedFiles.map((file, index) => (
        <li key={index} className="wg-chip">
          <IconPaperclip size={13} />
          <span className="max-w-[140px] truncate">{file.name}</span>
          <button
            type="button"
            onClick={() => onRemoveFile(index)}
            aria-label={t('chat_input_removeFile', [file.name])}
            className="-mr-1 grid size-4 place-items-center rounded-full">
            <IconClose size={12} />
          </button>
        </li>
      ))}
    </ul>
  );
};

/** Bar heights are fixed rather than random, so the meter reads as a steady level instead of reshuffling. */
const BAR_HEIGHTS = [40, 72, 96, 60, 84, 52, 92, 68, 44, 76];

export const RecordingOverlay = ({ isRecording }: { isRecording: boolean }) => {
  if (!isRecording) return null;
  return (
    <div role="status" className="wg-tone-err pointer-events-none absolute inset-x-0 -top-9 z-20 flex h-7 items-center justify-center gap-1">
      {BAR_HEIGHTS.map((h, i) => (
        <span
          key={i}
          className="w-0.5 rounded-full"
          style={{ height: `${h}%`, background: 'var(--wg-tone)', animation: `wg-breathe 1.1s var(--wg-ease) ${i * 0.08}s infinite` }}
        />
      ))}
      <span className="wg-meta ml-2" style={{ color: 'var(--wg-tone)' }}>{t('chat_stt_recording_stop')}</span>
    </div>
  );
};
