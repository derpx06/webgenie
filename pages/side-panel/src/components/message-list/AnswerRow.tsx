import { useState, type CSSProperties, type FC } from 'react';
import ReactMarkdown from 'react-markdown';
import remarkGfm from 'remark-gfm';
import { t } from '@extension/i18n';
import type { Message } from '@extension/storage';
import { IconAlert, IconCancel, IconCheck, IconCopy, IconDownload } from '../icons';

interface AnswerRowProps {
  messages: Message[];
}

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
export const AnswerRow: FC<AnswerRowProps> = ({ messages }) => {
  // The badge follows the task state the event recorded on the message (task.ok / task.fail / task.cancel), never the
  // wording. Rows with no recorded state, such as errors the panel reports itself, get no badge.
  const outcome: Outcome | null = messages.some(m => m.isFailed)
    ? 'failed'
    : messages.some(m => m.isCancelled)
      ? 'cancelled'
      : messages.some(m => m.isFailed === false)
        ? 'completed'
        : null;

  const text = messages.map(m => m.content).join('\n\n');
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
      {outcome === 'cancelled' && (
        <span className="wg-meta flex items-center gap-1.5">
          <IconCancel size={14} />
          {t('chat_answer_cancelled')}
        </span>
      )}
    </div>
  );
};
