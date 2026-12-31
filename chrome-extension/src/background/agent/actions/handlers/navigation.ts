import { ActionResult } from '@src/background/agent/types';
import type { searchWebActionSchema, goToUrlActionSchema, goBackActionSchema, waitForActionSchema } from '../schemas';
import type { z } from 'zod';
import { t } from '@extension/i18n';
import { Actors, ExecutionState } from '../../event/types';
import { BaseHandler } from './base';
import { addressKey, challengeOnPage, urlKey } from '../../validation/service';
import { searchSettingsStore } from '@extension/storage';
import { renderResults, searchService } from '../../search/services';
import { wrapUntrustedContent } from '../../messages/utils';
import type { DOMElementNode } from '../../../browser/dom/views';
import type Page from '../../../browser/page';
import { linksLike, noteMissing } from '../../validation/seen-links';

const WAIT_POLL_MS = 500;

/**
 * Says where a navigation really landed when the site sent it elsewhere. Without it a live run opened a home page that
 * redirects 14 times, each result saying only "Navigated to" the address it asked for.
 */
export function redirectNote(requested: string, landed: string): string {
  const wanted = addressKey(requested);
  const final = addressKey(landed);
  return wanted && final && wanted !== final
    ? ` The site redirected to ${landed}; opening ${requested} again will land there again.`
    : '';
}

/**
 * The passage around the first occurrence of `wanted` as whole words (case and spacing aside), or null. A substring is
 * not a match: waiting for "loading" to go never ended while "loadingComplete" was on the page (seven waits in a live run).
 */
export function findWholeText(content: string, wanted: string): string | null {
  const flat = (text: string) => text.replace(/\s+/g, ' ').trim();
  const target = flat(wanted);
  if (!target) return null;
  const text = flat(content);
  const escaped = target.replace(/[.*+?^${}()|[\]\\]/g, '\\$&').replace(/ /g, '\\s+');
  // Word boundaries only where the wanted text starts or ends with a letter or digit ("$5" may follow a colon).
  const start = new RegExp('^[\\p{L}\\p{N}]', 'u').test(target) ? '(?<![\\p{L}\\p{N}])' : '';
  const end = new RegExp('[\\p{L}\\p{N}]$', 'u').test(target) ? '(?![\\p{L}\\p{N}])' : '';
  const match = new RegExp(`${start}${escaped}${end}`, 'iu').exec(text);
  if (!match) return null;
  return text.slice(Math.max(0, match.index - 40), match.index + match[0].length + 40).trim();
}

/**
 * What go_back or go_forward should say when the browser has nowhere to go.
 *
 * "History entry to navigate to not found" is the browser's own wording, and 6 of 271 tasks in the last round got nothing
 * else: a tab opened for the task has no earlier page, and a page that replaces its own history leaves nothing behind it.
 * The way out is an address or a link, so the message says so.
 */
export function explainHistoryFailure(raw: string, forward: boolean): string {
  if (/history entry to navigate to not found/i.test(raw)) {
    return forward
      ? 'There is no later page in this tab to go forward to. Use a link on this page, or go_to_url.'
      : 'There is no earlier page in this tab to go back to: it was opened for this task, or the site replaced its own history. Open the address you want with go_to_url, or use a link on this page.';
  }
  return raw;
}

/** How long an engine that showed a bot check or did not load is skipped, for every task in this browser session. */
const ENGINE_BLOCK_MS = 10 * 60_000;
const blockedEngines = new Map<string, number>();
let lastWorkingEngine: string | null = null;

/** Forgets which engines blocked; for tests, which each start from a fresh browser. */
export function resetSearchEngineMemory(): void {
  blockedEngines.clear();
  lastWorkingEngine = null;
}

export class NavigationHandler extends BaseHandler {
  async handleSearchWeb(input: z.infer<typeof searchWebActionSchema.schema>): Promise<ActionResult> {
    const intent = `Searching the web for: ${input.query}`;
    this.context.emitEvent(Actors.NAVIGATOR, ExecutionState.ACT_START, intent);

    // A search service the user added a key for, or Chrome's own search with their default engine, when they chose one.
    // Any failure falls back to the engines below, so search keeps working with no key at all.
    // An engine the model asked for by name is that engine; the user's choice applies when it names none.
    const viaChoice = input.engine ? null : await this.searchByChoice(input.query);
    if (viaChoice) return viaChoice;

    const q = encodeURIComponent(input.query);
    // Search engines answer automated browsing with bot checks, and which one does changes by the hour: the requested
    // engine first, then the others, ending with Wikipedia's own search, which does not. A bot check is moved past here
    // instead of being handed to the user; live research runs asked the user to solve a captcha on every question.
    const engines: Record<string, string> = {
      duckduckgo: `https://duckduckgo.com/?q=${q}`,
      'duckduckgo-html': `https://html.duckduckgo.com/html/?q=${q}`,
      bing: `https://www.bing.com/search?q=${q}`,
      google: `https://www.google.com/search?q=${q}`,
      wikipedia: `https://en.wikipedia.org/w/index.php?search=${q}&fulltext=1`,
    };
    // Engines that just blocked are skipped for a while and the one that last worked goes first: a live research run
    // walked the whole chain on every search, 35 blocked page loads in one task.
    const requested = input.engine || lastWorkingEngine || 'duckduckgo';
    const now = Date.now();
    const ranked = [requested, ...Object.keys(engines).filter(name => name !== requested)];
    const fresh = ranked.filter(name => (blockedEngines.get(name) ?? 0) <= now);
    const order = fresh.length > 0 ? fresh : ranked;
    const blocked: string[] = [];
    for (const name of order) {
      await this.context.browserContext.navigateTo(engines[name]).catch(() => {});
      const state = await this.context.browserContext.getState().catch(() => null);
      // The tab must really be on the engine's site: a load that failed quietly left a live research run on about:blank
      // while the search was reported as opened, and every worker concluded search did not work.
      const engineHost = new URL(engines[name]).hostname.replace(/^www\./, '');
      const landed = (() => {
        try {
          return !!state?.url && new URL(state.url).hostname.replace(/^www\./, '').endsWith(engineHost.split('.').slice(-2).join('.'));
        } catch {
          return false;
        }
      })();
      if (!state || !landed || challengeOnPage(state)) {
        blocked.push(name);
        blockedEngines.set(name, Date.now() + ENGINE_BLOCK_MS);
        continue;
      }
      lastWorkingEngine = name;
      blockedEngines.delete(name);
      const note = blocked.length > 0 ? ` (${blocked.join(', ')} did not open or showed a bot check, so ${name} was used)` : '';
      const msg = `Web search opened for: ${input.query}${note}`;
      this.context.emitEvent(Actors.NAVIGATOR, ExecutionState.ACT_OK, msg);
      return new ActionResult({ extractedContent: msg, includeInMemory: true });
    }
    const error = `No search engine opened for "${input.query}" (each failed to load or showed a bot check). Do not ask the user to solve it: open a source you know directly with go_to_url (the official site, or https://en.wikipedia.org/wiki/<Title>).`;
    this.context.emitEvent(Actors.NAVIGATOR, ExecutionState.ACT_FAIL, error);
    return new ActionResult({ error, includeInMemory: true });
  }

  /** The user's chosen search (settings: Web search), or null to use the built-in engines. */
  private async searchByChoice(query: string): Promise<ActionResult | null> {
    let settings;
    try {
      settings = await searchSettingsStore.getSettings();
    } catch {
      return null;
    }
    const service = settings.provider;
    if (service === 'brave' || service === 'tavily' || service === 'exa') {
      const label = { brave: 'Brave Search', tavily: 'Tavily', exa: 'Exa' }[service];
      try {
        const results = await searchService(service, settings.keys[service], query, this.context.controller.signal);
        for (const result of results) {
          this.context.offeredUrls.add(urlKey(result.url));
          this.context.offeredUrls.add(addressKey(result.url));
        }
        const msg = `Searched ${label} for: ${query} (${results.length} results)`;
        this.context.emitEvent(Actors.NAVIGATOR, ExecutionState.ACT_OK, msg);
        return new ActionResult({ extractedContent: wrapUntrustedContent(renderResults(label, query, results)), includeInMemory: true, executed: true, executionStatus: 'executed', validated: 'passed' });
      } catch (error) {
        // The key is wrong, the quota is spent or the service is down: the built-in engines still search.
        this.context.emitEvent(Actors.NAVIGATOR, ExecutionState.ACT_START, `${label} could not search (${error instanceof Error ? error.message : String(error)}); using the built-in search`);
        return null;
      }
    }
    if (service === 'browser') {
      const tabId = this.context.browserContext.getCurrentTabId();
      const search = (globalThis as { chrome?: { search?: { query?: (info: { text: string; tabId?: number }) => Promise<void> } } }).chrome?.search;
      // Without the permission (the user never granted it) or a tab, the built-in engines search instead.
      // A bot check from it is remembered like any engine's, so the next searches go straight to the fallback.
      if (!search?.query || tabId === null || (blockedEngines.get('browser') ?? 0) > Date.now()) return null;
      try {
        const before = await this.context.browserContext.getCurrentPage().then(page => page.url(), () => '');
        await search.query({ text: query, tabId });
        // The search is a navigation Chrome starts on its own: wait until the tab has left the page it was on.
        let moved = false;
        for (let waited = 0; waited < 8000 && !moved; waited += 250) {
          await new Promise(resolve => setTimeout(resolve, 250));
          moved = (await this.context.browserContext.getCurrentPage().then(page => page.url(), () => before)) !== before;
        }
        if (!moved) return null;
        await this.context.browserContext.waitForPageAndFramesLoad();
        const state = await this.context.browserContext.getState().catch(() => null);
        if (!state || challengeOnPage(state)) {
          blockedEngines.set('browser', Date.now() + ENGINE_BLOCK_MS);
          return null;
        }
        const msg = `Web search opened for: ${query} (your browser's default search engine)`;
        this.context.emitEvent(Actors.NAVIGATOR, ExecutionState.ACT_OK, msg);
        return new ActionResult({ extractedContent: msg, includeInMemory: true });
      } catch {
        return null;
      }
    }
    return null;
  }

  /** Opens an address, in this tab or in a new one that becomes the current tab. */
  async handleGoToUrl(input: z.infer<typeof goToUrlActionSchema.schema>): Promise<ActionResult> {
    const url = input.url.trim();
    const newTab = input.new_tab === true;
    // A person reads the site's name, not its whole address.
    const site = url.replace(/^https?:\/\/(www\.)?/i, '').replace(/[?#].*$/, '').replace(/\/$/, '');
    const shown = site.length > 60 ? `${site.slice(0, 59)}…` : site || url;
    this.context.emitEvent(Actors.NAVIGATOR, ExecutionState.ACT_START, t(newTab ? 'act_openTab_start' : 'act_goToUrl_start', [shown]));
    if (newTab && (!url || url.toLowerCase().startsWith('chrome://'))) {
      const error = `go_to_url opens web addresses only; "${url}" cannot be opened. Open an https:// address, or use search_web to search.`;
      this.context.emitEvent(Actors.NAVIGATOR, ExecutionState.ACT_FAIL, error);
      return new ActionResult({ error, includeInMemory: true });
    }

    if (newTab) {
      const page = await this.context.browserContext.openTab(url);
      const msg = t('act_openTab_ok', [url]);
      this.context.emitEvent(Actors.NAVIGATOR, ExecutionState.ACT_OK, msg);
      return new ActionResult({
        extractedContent: `${msg} in new tab ${page.tabId}, now the current tab.${redirectNote(url, page.url())}${this.missingNote(page, url)}`,
        includeInMemory: true,
      });
    }

    await this.context.browserContext.navigateTo(url);
    const msg = t('act_goToUrl_ok', [url]);
    this.context.emitEvent(Actors.NAVIGATOR, ExecutionState.ACT_OK, msg);
    const page = await this.context.browserContext.getCurrentPage().catch(() => null);
    return new ActionResult({
      extractedContent: `${msg}${redirectNote(url, page?.url() ?? '')}${page ? this.missingNote(page, url) : ''}`,
      includeInMemory: true,
    });
  }

  /**
   * What to say when the site has no page at `url`: the links already read that fit it, and from the second such address on
   * that guessing does not work here (a live run tried seven on one site while its home page linked what it wanted).
   */
  private missingNote(page: Page, url: string): string {
    if (!page.isMissing?.()) return '';
    const times = noteMissing(this.context, url);
    const links = linksLike(this.context, url);
    const fits = links.length
      ? ` Links you have already seen on this site that fit it: ${wrapUntrustedContent(links.map(link => `"${link.label}" ${link.url}`).join('\n'), false)}`
      : '';
    const stop = times > 1 ? ` ${times} addresses opened in this task do not exist: stop guessing addresses, and use the links, menus, search box or sitemap the site shows.` : '';
    return ` This address does not exist on the site (page not found).${stop}${fits}`;
  }

  /** One step through the tab's history, back by default and forward after a go_back. */
  async handleGoBack(input: z.infer<typeof goBackActionSchema.schema>): Promise<ActionResult> {
    const forward = input?.forward === true;
    this.context.emitEvent(Actors.NAVIGATOR, ExecutionState.ACT_START, t(forward ? 'act_goForward_start' : 'act_goBack_start'));
    const page = await this.context.browserContext.getCurrentPage();
    try {
      if (forward) await page.goForward();
      else await page.goBack();
    } catch (error) {
      // Thrown rather than returned, so it takes the same path as any other failed action.
      throw new Error(explainHistoryFailure(error instanceof Error ? error.message : String(error), forward));
    }
    const msg = t(forward ? 'act_goForward_ok' : 'act_goBack_ok');
    this.context.emitEvent(Actors.NAVIGATOR, ExecutionState.ACT_OK, msg);
    return new ActionResult({
      extractedContent: msg,
      includeInMemory: true,
    });
  }

  /** Sleeps, and returns early when the task is cancelled. */
  private sleep(ms: number): Promise<void> {
    const signal = this.context.controller.signal;
    return new Promise<void>(resolve => {
      const timeout = setTimeout(resolve, ms);
      signal.addEventListener('abort', () => {
        clearTimeout(timeout);
        resolve();
      }, { once: true });
    });
  }

  /**
   * Waits for a named condition and returns as soon as it holds. Blind waits were 107 wasted steps across the reviewed
   * tasks, and a `text_gone` that resolved instantly was read as proof a blocker had cleared, so a condition that was
   * already true when the wait started says so instead of reporting a wait.
   */
  async handleWaitFor(input: z.infer<typeof waitForActionSchema.schema>): Promise<ActionResult> {
    // A wait with nothing named is a wait for the page to stop loading, and it returns the moment it has: a blind
    // sleep spent its whole budget every time (0 of 63 returned early in the r3 run, median 3.00 s).
    const condition = input.condition ?? 'network_idle';
    const seconds = Math.min(Math.max(input.seconds ?? (input.condition ? 10 : 3), 1), 30);
    this.context.emitEvent(Actors.NAVIGATOR, ExecutionState.ACT_START, t('overlay_waitingPage'));
    const page = await this.context.browserContext.getCurrentPage();

    let wanted = input.text?.trim() ?? '';
    // An element the page does not name in its text (a spinner, an icon) is looked for itself.
    let unnamed: DOMElementNode | null = null;
    if (condition === 'element_gone') {
      // The index is from the model's own read, and the element may have moved or gone since: its words come from that read.
      const node = input.index === undefined ? undefined : (this.context.promptState ?? (await this.context.browserContext.getCachedState())).selectorMap.get(input.index);
      if (!node) {
        const msg = input.index === undefined
          ? 'Not waited: element_gone needs the index of the element to wait for.'
          : `Not waited: [${input.index}] is not in the element list you were given. Read the page state again.`;
        this.context.emitEvent(Actors.NAVIGATOR, ExecutionState.ACT_FAIL, msg);
        return new ActionResult({ error: msg, includeInMemory: true });
      }
      wanted = node.getAllTextTillNextClickableElement(2).replace(/\s+/g, ' ').trim();
      if (!wanted) {
        unnamed = node;
        wanted = node.attributes['aria-label'] || node.tagName || 'element';
      }
    }

    if (condition === 'network_idle') {
      const loaded = await Promise.race([
        this.context.browserContext.waitForPageAndFramesLoad().then(() => true),
        this.sleep(seconds * 1000).then(() => false),
      ]);
      const msg = loaded
        ? 'The page and its frames finished loading. If what you expect is still missing, it is drawn after loading: wait_for the text itself.'
        : `The page is still loading after ${seconds} s. Use what is there, or wait_for the text you need.`;
      this.context.emitEvent(Actors.NAVIGATOR, ExecutionState.ACT_OK, msg);
      return new ActionResult({ extractedContent: msg, includeInMemory: true });
    }

    if (!wanted) {
      const msg = `Not waited: ${condition} needs the text to wait for.`;
      this.context.emitEvent(Actors.NAVIGATOR, ExecutionState.ACT_FAIL, msg);
      return new ActionResult({ error: msg, includeInMemory: true });
    }

    const gone = condition !== 'text';
    const what = condition === 'element_gone' ? `[${input.index}] "${wanted}"` : `"${wanted}"`;
    const signal = this.context.controller.signal;
    const startedAt = Date.now();
    let msg: string;
    for (;;) {
      const content = unnamed ? '' : await page.getCompletePageContent().catch(() => '');
      const found = findWholeText(content, wanted);
      const elapsed = (Date.now() - startedAt) / 1000;
      // A page that could not be read (it is changing) shows nothing, which is not the same as the text being gone.
      const holds = unnamed ? (await page.viewportBoxOf(unnamed)) === null : gone ? found === null && content.trim() !== '' : found !== null;
      if (holds) {
        msg = elapsed < 0.2
          ? `${what} was ${gone ? 'already gone' : 'already on the page'} before the wait began, so nothing was waited for and this proves nothing about what you did. Read the page state instead.`
          : `${what} ${gone ? 'is gone from the page' : 'appeared on the page'} after ${elapsed.toFixed(1)} s.`;
        break;
      }
      if (elapsed >= seconds || signal.aborted) {
        msg = gone
          ? `${what} is still on the page after ${seconds} s${found ? `, in: "${found}"` : ''}.`
          : `${what} did not appear on the page after ${seconds} s.`;
        break;
      }
      await this.sleep(WAIT_POLL_MS);
    }

    this.context.emitEvent(Actors.NAVIGATOR, ExecutionState.ACT_OK, msg);
    return new ActionResult({ extractedContent: msg, includeInMemory: true });
  }
}
