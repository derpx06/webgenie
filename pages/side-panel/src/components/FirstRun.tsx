import type { CSSProperties } from 'react';
import { t } from '@extension/i18n';
import { Lamp } from './EmptyChat';
import { IconGlobe, IconShield, IconSummary } from './icons';

interface FirstRunProps {
  /** The disclosure has not been accepted yet; the agent will not start until it is. */
  needsAcceptance: boolean;
  onAccept: () => void;
  onOpenSettings: () => void;
}

const POLICY_URL = 'https://github.com/derpx06/webgenie/blob/main/PRIVACY.md';
const GUIDE_URL = 'https://github.com/derpx06/webgenie#readme';

/**
 * The first screen: what WebGenie does, what it sends and to whom, and what it will never do, then one next step.
 *
 * The disclosure is in the product and comes before the first task because the store requires it ("must not be located
 * only in a privacy policy"). Once it is accepted, the same screen asks for an AI service if none is connected yet.
 */
const FirstRun = ({ needsAcceptance, onAccept, onOpenSettings }: FirstRunProps) => {
  const points = [
    { Icon: IconGlobe, color: 'var(--wg-primary)', title: t('firstrun_worksTitle'), body: t('firstrun_works') },
    { Icon: IconSummary, color: 'var(--wg-mode-auto)', title: t('disclosure_sendsTitle'), body: `${t('disclosure_sends')} ${t('disclosure_nothing')}` },
    { Icon: IconShield, color: 'var(--wg-secondary)', title: t('disclosure_doesTitle'), body: t('disclosure_does') },
  ];
  return (
    <div className="wg-scroll">
      <div className="mx-auto flex min-h-full max-w-md flex-col gap-7 px-6 pb-8 pt-10">
        <div className="wg-hero">
          <Lamp />
          <h1 className="wg-hero-title">{t('firstrun_title')}</h1>
          <p className="wg-hero-sub">{t('firstrun_sub')}</p>
        </div>

        <ul className="wg-points">
          {points.map(({ Icon, color, title, body }) => (
            <li key={title}>
              <span className="wg-tile" style={{ '--wg-tile': color } as CSSProperties}>
                <Icon size={16} />
              </span>
              <div>
                <strong>{title}</strong>
                <span>{body}</span>
              </div>
            </li>
          ))}
        </ul>

        <div className="mt-auto flex flex-col items-stretch gap-3">
          {needsAcceptance ? (
            <button type="button" className="wg-btn wg-btn-primary wg-btn-lg" onClick={onAccept}>
              {t('disclosure_accept')}
            </button>
          ) : (
            <button type="button" className="wg-btn wg-btn-primary wg-btn-lg" onClick={onOpenSettings}>
              {t('welcome_openSettings')}
            </button>
          )}
          <a className="wg-meta self-center underline underline-offset-4" href={needsAcceptance ? POLICY_URL : GUIDE_URL} target="_blank" rel="noreferrer">
            {needsAcceptance ? t('disclosure_policy') : t('welcome_quickStart')}
          </a>
        </div>
      </div>
    </div>
  );
};

export default FirstRun;
