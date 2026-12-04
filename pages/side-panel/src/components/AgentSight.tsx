import { useEffect, useRef, useState } from 'react';
import { t } from '@extension/i18n';
import { IconClose, IconExpand } from './icons';

interface AgentSightProps {
  screenshot: string | null;
  isActive: boolean;
}

const formatSrc = (src: string) => (src.startsWith('data:') ? src : `data:image/jpeg;base64,${src}`);

/**
 * What the agent last saw, as a card at the end of the trail while it works. It opens full size in a dialog, and
 * clears a few seconds after the run ends so a finished task does not keep a stale (often signed-in) page on screen.
 */
export const AgentSight = ({ screenshot, isActive }: AgentSightProps) => {
  const [shot, setShot] = useState<string | null>(null);
  const dialogRef = useRef<HTMLDialogElement>(null);

  useEffect(() => {
    if (screenshot) setShot(screenshot);
  }, [screenshot]);

  useEffect(() => {
    if (isActive || !shot) return undefined;
    const timer = setTimeout(() => {
      setShot(null);
      dialogRef.current?.close();
    }, 3000);
    return () => clearTimeout(timer);
  }, [isActive, shot]);

  if (!shot) return null;
  const src = formatSrc(shot);

  return (
    <div className="px-4 pb-4">
      <section className="wg-sight" aria-label={t('sight_title')}>
        <div className="wg-sight-bar">
          <span>{t('sight_title')}</span>
          {isActive && <span className="wg-sight-live">{t('sight_live')}</span>}
          <button
            type="button"
            className="wg-icon-btn"
            style={{ width: 26, height: 26, marginLeft: isActive ? 4 : 'auto' }}
            onClick={() => dialogRef.current?.showModal()}
            aria-label={t('sight_expand')}
            title={t('sight_expand')}>
            <IconExpand size={14} />
          </button>
        </div>
        <button type="button" className="wg-sight-shot" onClick={() => dialogRef.current?.showModal()} aria-label={t('sight_expand')}>
          <img src={src} alt="" />
        </button>
      </section>

      {/* A native modal: Escape closes it, focus is trapped, and a click on the backdrop closes it too. */}
      {/* eslint-disable-next-line jsx-a11y/click-events-have-key-events, jsx-a11y/no-noninteractive-element-interactions */}
      <dialog
        ref={dialogRef}
        className="wg-sight-dialog"
        aria-label={t('sight_title')}
        onClick={e => {
          if (e.target === e.currentTarget) dialogRef.current?.close();
        }}>
        <img src={src} alt={t('sight_alt')} />
        <button type="button" className="wg-icon-btn wg-sight-close" onClick={() => dialogRef.current?.close()} aria-label={t('sight_close')}>
          <IconClose size={16} />
        </button>
      </dialog>
    </div>
  );
};
