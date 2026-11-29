import { t } from '@extension/i18n';

interface WelcomeScreenProps {
  isDarkMode: boolean;
  onOpenSettings: () => void;
}

const GUIDE_URL = 'https://github.com/derpx06/webgenie#readme';

/** First screen: what WebGenie does, in one sentence, and the single next step. */
const WelcomeScreen = ({ onOpenSettings }: WelcomeScreenProps) => (
  <div className="wg-scroll">
    <div className="mx-auto flex min-h-full max-w-md flex-col justify-center gap-6 px-7 py-10">
      <h1 className="wg-display text-balance">{t('welcome_title')}</h1>
      <p className="text-[15px] leading-relaxed" style={{ color: 'var(--wg-text-2)' }}>
        {t('welcome_instruction')}
      </p>
      <div className="flex flex-col items-start gap-3">
        <button type="button" className="wg-btn wg-btn-primary wg-btn-lg" onClick={onOpenSettings}>
          {t('welcome_openSettings')}
        </button>
        <a className="wg-meta underline" href={GUIDE_URL} target="_blank" rel="noreferrer">
          {t('welcome_quickStart')}
        </a>
      </div>
    </div>
  </div>
);

export default WelcomeScreen;
