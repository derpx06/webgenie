import { useEffect, useState, type CSSProperties, type FC } from 'react';
import ReactMarkdown from 'react-markdown';
import remarkGfm from 'remark-gfm';
import { t } from '@extension/i18n';
import type { Message } from '@extension/storage';
import { IconAlert, IconCancel, IconCheck, IconCopy, IconDownload } from '../icons';

interface AnswerRowProps {
  messages: Message[];
  /** When the request this answers was sent: facts remembered since then are shown under it. */
  since?: number;
  /** When the next request was sent, if any: facts after it belong to that one. */
  until?: number;
  /** Set on the newest answer only: sends a suggested follow-up as the next request. */
  onFollowUp?: (text: string) => void;
}

const PERSONAL_KEY = 'wg_mem:personal';

/** "Remembered: …" for what personal memory saved during this request, each with Undo. */
const Remembered = ({ since, until }: { since: number; until: number }) => {
  const [facts, setFacts] = useState<Array<{ id: string; text: string }>>([]);
  useEffect(() => {
    const read = () =>
      chrome.storage.local.get(PERSONAL_KEY).then(stored => {
        const all = Array.isArray(stored[PERSONAL_KEY]) ? (stored[PERSONAL_KEY] as Array<{ id: string; text: string; createdAt: number }>) : [];
        // Learning finishes just after the answer, so a short grace period follows it.
        setFacts(all.filter(fact => fact.createdAt >= since && fact.createdAt < until));
      });
    void read();
    const onChange = (changes: Record<string, chrome.storage.StorageChange>) => PERSONAL_KEY in changes && void read();
    chrome.storage.local.onChanged.addListener(onChange);
    return () => chrome.storage.local.onChanged.removeListener(onChange);
  }, [since, until]);
  if (facts.length === 0) return null;
  return (
    <div className="wg-meta flex flex-col gap-1">
      {facts.map(fact => (
        <span key={fact.id} className="flex items-center gap-2">
          <span>{t('answer_remembered', [fact.text])}</span>
          <button
            type="button"
            className="underline underline-offset-2 hover:text-[var(--wg-text)]"
            onClick={() => void chrome.runtime.sendMessage({ type: 'personal_memory', action: 'remove', id: fact.id })}>
            {t('answer_rememberedUndo')}
          </button>
        </span>
      ))}
    </div>
  );
};

type Outcome = 'completed' | 'failed' | 'cancelled';

/** The sites an answer links to, one chip per host, in the order they first appear. */
const sourcesOf = (text: string) => {
  const hosts = new Map<string, string>();
  for (const [, url] of text.matchAll(/\]\((https?:\/\/[^\s)]+)\)/g)) {
    try {
      const host = new URL(url).hostname.replace(/^www\./, '');
      if (!hosts.has(host)) hosts.set(host, url);
    } catch {
      /* not a URL */
    }
  }
  return [...hosts].slice(0, 8);
};

/** Copy the answer, or save it as a Markdown file: a cited report is something people keep. */
const AnswerTools = ({ text }: { text: string }) => {
  const [copied, setCopied] = useState(false);
  const copy = async () => {
    try {
      await navigator.clipboard.writeText(text);
      setCopied(true);
      setTimeout(() => setCopied(false), 1500);
    } catch {
      /* the clipboard is unavailable; the text is still on screen */
    }
  };
  const download = () => {
    const url = URL.createObjectURL(new Blob([text], { type: 'text/markdown' }));
    const link = document.createElement('a');
    link.href = url;
    link.download = `webgenie-${new Date().toISOString().slice(0, 10)}.md`;
    link.click();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
  };
  return (
    <span className="wg-answer-tools">
      <button type="button" className="wg-icon-btn" onClick={copy} aria-label={copied ? t('answer_copied') : t('answer_copy')} title={copied ? t('answer_copied') : t('answer_copy')}>
        {copied ? <IconCheck size={15} /> : <IconCopy size={15} />}
      </button>
      <button type="button" className="wg-icon-btn" onClick={download} aria-label={t('answer_download')} title={t('answer_download')}>
        <IconDownload size={15} />
      </button>
      {copied && (
        <span className="wg-meta" role="status">
          {t('answer_copied')}
        </span>
      )}
    </span>
  );
};

/**
 * What the agent came back with. An error answer is drawn in the error tone so a failure
 * is visible without reading the prose.
 */
export const AnswerRow: FC<AnswerRowProps> = ({ messages, since, until, onFollowUp }) => {
  // The badge follows the task state the event recorded on the message (task.ok / task.fail / task.cancel), never the
  // wording. Rows with no recorded state, such as errors the panel reports itself, get no badge.
  const outcome: Outcome | null = messages.some(m => m.isFailed)
    ? 'failed'
    : messages.some(m => m.isCancelled)
      ? 'cancelled'
      : messages.some(m => m.isFailed === false)
        ? 'completed'
        : null;

  const followUps = messages.flatMap(m => m.followUps ?? []).slice(0, 3);
  const text = messages.map(m => m.content).join('\n\n');
  const answeredAt = messages[messages.length - 1]?.timestamp ?? 0;
  const sources = outcome === 'completed' ? sourcesOf(text) : [];

  const body = messages.map((m, i) => (
    <div key={i} className="wg-answer">
      {/* Links open in a new tab: inside the panel they would replace the panel itself. */}
      <ReactMarkdown
        remarkPlugins={[remarkGfm]}
        components={{ a: ({ href, children }) => <a href={href} target="_blank" rel="noreferrer noopener">{children}</a> }}>
        {m.content}
      </ReactMarkdown>
    </div>
  ));

  if (outcome === 'failed') {
    return (
      <div className="wg-callout wg-tone-err">
        <div className="wg-callout-head">
          <span className="wg-tile wg-tile-sm" style={{ '--wg-tile': 'var(--wg-err)' } as CSSProperties}>
            <IconAlert size={15} />
          </span>
          <span>{t('chat_answer_failed')}</span>
        </div>
        {body}
      </div>
    );
  }

  return (
    <div className="flex flex-col gap-3">
      {body}
      {sources.length > 0 && (
        <div className="wg-sources" aria-label={t('answer_sources')}>
          {sources.map(([host, url]) => (
            <a key={host} className="wg-chip" href={url} target="_blank" rel="noreferrer noopener">
              <span className="wg-fav">{host[0]}</span>
              {host}
            </a>
          ))}
        </div>
      )}
      {outcome === 'completed' && <AnswerTools text={text} />}
      {outcome === 'completed' && since !== undefined && <Remembered since={since} until={until ?? answeredAt + 120_000} />}
      {outcome === 'completed' && onFollowUp && followUps.length > 0 && (
        <div className="flex flex-wrap gap-2" aria-label={t('answer_followUps')}>
          {followUps.map(item => (
            <button key={item} type="button" className="wg-chip" onClick={() => onFollowUp(item)}>
              {item}
            </button>
          ))}
        </div>
      )}
      {outcome === 'cancelled' && (
        <span className="wg-meta flex items-center gap-1.5">
          <IconCancel size={14} />
          {t('chat_answer_cancelled')}
        </span>
      )}
    </div>
  );
};
