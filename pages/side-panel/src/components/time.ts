const lang = () => (typeof chrome !== 'undefined' && chrome.i18n?.getUILanguage?.()) || undefined;

/** "5 min ago", "yesterday", in the browser's language. */
export const relativeTime = (timestamp: number): string => {
  const rtf = new Intl.RelativeTimeFormat(lang(), { numeric: 'auto', style: 'short' });
  const mins = Math.round((timestamp - Date.now()) / 60000);
  if (Math.abs(mins) < 60) return rtf.format(mins, 'minute');
  const hours = Math.round(mins / 60);
  if (Math.abs(hours) < 24) return rtf.format(hours, 'hour');
  return rtf.format(Math.round(hours / 24), 'day');
};

/** A duration as "42 s", "2 min" or "1 h 5 min". */
export const duration = (ms: number): string => {
  const s = Math.max(1, Math.round(ms / 1000));
  if (s < 60) return `${s} s`;
  const m = Math.round(s / 60);
  return m < 60 ? `${m} min` : `${Math.floor(m / 60)} h ${m % 60} min`;
};
