import type { AgentContext } from '../types';
import { stemWord } from './done-evidence';

/** The links of every page a task has read, by address, with their text: what to offer when a guessed address does not exist. */
const linksSeen = new WeakMap<AgentContext, Map<string, string>>();
/** Addresses opened this task that the site answered with "no such page". */
const missingAddresses = new WeakMap<AgentContext, Set<string>>();
const MAX_LINKS = 3000;

export function noteLinksSeen(context: AgentContext): void {
  const state = context.promptState;
  if (!state?.selectorMap) return;
  const seen = linksSeen.get(context) ?? new Map<string, string>();
  linksSeen.set(context, seen);
  for (const node of state.selectorMap.values()) {
    const href = node.attributes?.href;
    if (!href || seen.size >= MAX_LINKS) continue;
    try {
      const url = new URL(href, state.url);
      if (!/^https?:$/.test(url.protocol)) continue;
      const label = (node.getAllTextTillNextClickableElement() || node.attributes['aria-label'] || '').replace(/\s+/g, ' ').trim();
      seen.set(url.href, label.slice(0, 100));
    } catch {
      // Not an address.
    }
  }
}

const words = (text: string) =>
  new Set(
    text
      .toLowerCase()
      .split(new RegExp('[^\\p{L}\\p{N}]+', 'u'))
      .filter(word => word.length >= 4)
      .map(stemWord),
  );

/** Links read in this task that share a word with the path of `address`, on the same host, the best match first. */
export function linksLike(context: AgentContext, address: string, limit = 5): { url: string; label: string }[] {
  let wanted: Set<string>;
  let host: string;
  try {
    const url = new URL(address);
    host = url.hostname.replace(/^www\./, '');
    wanted = words(decodeURIComponent(url.pathname));
  } catch {
    return [];
  }
  return [...(linksSeen.get(context) ?? [])]
    .flatMap(([url, label]) => {
      const at = new URL(url);
      if (url === address || at.hostname.replace(/^www\./, '') !== host) return [];
      const has = words(`${label} ${at.pathname}`);
      const score = [...wanted].filter(word => has.has(word)).length;
      return score > 0 ? [{ url, label, score }] : [];
    })
    .sort((a, b) => b.score - a.score)
    .slice(0, limit)
    .map(({ url, label }) => ({ url, label }));
}

/** Counts an address the site does not have, and answers how many different ones this task has now tried. */
export function noteMissing(context: AgentContext, address: string): number {
  const missing = missingAddresses.get(context) ?? new Set<string>();
  missingAddresses.set(context, missing.add(address));
  return missing.size;
}
