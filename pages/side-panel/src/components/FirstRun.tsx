import { useState, type CSSProperties, type FormEvent } from 'react';
import { t } from '@extension/i18n';
import { connectProvider, getDefaultDisplayNameFromProviderId, PROVIDER_KEY_PAGES, providerOfKey, ProviderTypeEnum } from '@extension/storage';
import { POLICY_URL } from '@extension/shared';
import { Lamp } from './EmptyChat';
import { IconGlobe, IconShield, IconSummary } from './icons';

interface FirstRunProps {
  /** The disclosure has not been accepted yet; the agent will not start until it is. */
  needsAcceptance: boolean;
  onAccept: () => void;
  onOpenSettings: () => void;
}

/**
 * The first screen: what WebGenie does, what it sends and to whom, and what it will never do, then one next step.
 *
 * The disclosure is in the product and comes before the first task because the store requires it ("must not be located
 * only in a privacy policy"). Once it is accepted, the same screen asks for an AI service if none is connected yet.
 */
const FirstRun = ({ needsAcceptance, onAccept, onOpenSettings }: FirstRunProps) => {
  if (!needsAcceptance) return <ConnectStep onOpenSettings={onOpenSettings} />;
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
          <p className="wg-meta">{t('firstrun_step', ['1', '2'])}</p>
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

        <div className="wg-next mt-auto flex flex-col items-stretch gap-3">
          <button type="button" className="wg-btn wg-btn-primary wg-btn-lg" onClick={onAccept}>
            {t('disclosure_accept')}
          </button>
          <a className="wg-meta self-center underline underline-offset-4" href={POLICY_URL} target="_blank" rel="noreferrer">
            {t('disclosure_policy')}
          </a>
        </div>
      </div>
    </div>
  );
};

/** The services a key alone connects, most used first; every other one is set up in the options page. */
const QUICK_SERVICES = [
  ProviderTypeEnum.Gemini,
  ProviderTypeEnum.OpenAI,
  ProviderTypeEnum.Anthropic,
  ProviderTypeEnum.OpenRouter,
  ProviderTypeEnum.DeepSeek,
  ProviderTypeEnum.Grok,
  ProviderTypeEnum.Groq,
  ProviderTypeEnum.Cerebras,
];

/** Why the key could not be checked, in the settings page's words. */
const failedCheck = (status: string, name: string): string => {
  if (status === 'rejected') return t('models_check_rejected', [name]);
  if (status === 'denied') return t('models_check_denied', [name]);
  if (status === 'busy') return t('models_check_busy', [name]);
  return t('connect_unverified', [name]);
};

/**
 * The second step: connect an AI service with a key, here in the panel. It used to send new users to the options page
 * (seven steps across two pages before the first task). The key is checked by reading the service's model list; once it
 * is saved, both roles get a model and the panel moves on by itself.
 */
const ConnectStep = ({ onOpenSettings }: { onOpenSettings: () => void }) => {
  const [service, setService] = useState<string>(QUICK_SERVICES[0]);
  const [key, setKey] = useState('');
  const [state, setState] = useState<'idle' | 'checking' | 'unverified' | 'failed'>('idle');
  const [why, setWhy] = useState('');
  const name = getDefaultDisplayNameFromProviderId(service);

  const connect = async (force: boolean) => {
    setState('checking');
    try {
      const failed = await connectProvider(service, key, force);
      setWhy(failed ? `${failedCheck(failed.status, name)}${failed.detail ? ` ${t('models_check_reason', [name, failed.detail])}` : ''}` : '');
      setState(failed ? 'unverified' : 'idle');
    } catch {
      setState('failed');
    }
  };
  const submit = (event: FormEvent) => {
    event.preventDefault();
    if (key.trim() && state !== 'checking') void connect(false);
  };

  return (
    <div className="wg-scroll">
      <form className="mx-auto flex min-h-full max-w-md flex-col gap-6 px-6 pb-8 pt-10" onSubmit={submit}>
        <div className="wg-hero">
          <Lamp />
          <p className="wg-meta">{t('firstrun_step', ['2', '2'])}</p>
          <h1 className="wg-hero-title">{t('connect_title')}</h1>
          <p className="wg-hero-sub">{t('connect_sub')}</p>
        </div>

        <div className="wg-field">
          <span className="wg-field-label" id="wg-connect-service">
            {t('connect_service')}
          </span>
          <div className="wg-seg" role="radiogroup" aria-labelledby="wg-connect-service" style={{ gridAutoFlow: 'row', gridTemplateColumns: 'repeat(2, 1fr)' }}>
            {QUICK_SERVICES.map(id => (
              <button
                key={id}
                type="button"
                role="radio"
                aria-checked={service === id}
                onClick={() => {
                  setService(id);
                  setState('idle');
                }}>
                {getDefaultDisplayNameFromProviderId(id)}
              </button>
            ))}
          </div>
        </div>

        <div className="wg-field">
          <div className="flex items-baseline justify-between">
            <label className="wg-field-label" htmlFor="wg-connect-key">
              {t('connect_key', [name])}
            </label>
            <a className="wg-meta underline underline-offset-4" href={PROVIDER_KEY_PAGES[service]} target="_blank" rel="noreferrer">
              {t('connect_getKey')}
            </a>
          </div>
          <input
            id="wg-connect-key"
            className="wg-input"
            type="password"
            autoComplete="off"
            spellCheck={false}
            value={key}
            placeholder={t('connect_keyPlaceholder')}
            aria-describedby={state === 'unverified' || state === 'failed' ? 'wg-connect-error' : 'wg-connect-note'}
            aria-invalid={state === 'unverified' || state === 'failed'}
            onChange={event => {
              setKey(event.target.value);
              // Most keys say whose they are, so pasting one is enough.
              setService(providerOfKey(event.target.value) ?? service);
              if (state !== 'checking') setState('idle');
            }}
          />
          {state === 'unverified' || state === 'failed' ? (
            <p
              id="wg-connect-error"
              role="alert"
              className="rounded-[var(--wg-r-md)] border px-3 py-2 text-[length:var(--wg-fs-sm)]"
              style={{ color: 'var(--wg-err)', background: 'var(--wg-err-bg)', borderColor: 'var(--wg-err-border)' }}>
              {state === 'unverified' ? why : t('connect_failed')}
            </p>
          ) : (
            <p id="wg-connect-note" className="wg-meta">
              {t('connect_note')}
            </p>
          )}
        </div>

        <div className="wg-next mt-auto flex flex-col items-stretch gap-3">
          <button type="submit" className="wg-btn wg-btn-primary wg-btn-lg" disabled={!key.trim() || state === 'checking'}>
            {state === 'checking' ? t('connect_checking') : t('connect_action')}
          </button>
          {state === 'unverified' && (
            <button type="button" className="wg-btn wg-btn-quiet" onClick={() => void connect(true)}>
              {t('connect_saveAnyway')}
            </button>
          )}
          <button type="button" className="wg-meta self-center py-1.5 underline underline-offset-4" onClick={onOpenSettings}>
            {t('connect_otherService')}
          </button>
        </div>
      </form>
    </div>
  );
};

export default FirstRun;
