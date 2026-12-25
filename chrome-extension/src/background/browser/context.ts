import 'webextension-polyfill';
import {
  type BrowserContextConfig,
  type BrowserState,
  DEFAULT_BROWSER_CONTEXT_CONFIG,
  type TabInfo,
  URLNotAllowedError,
} from './views';
import Page, { build_initial_state } from './page';
import { createLogger } from '@src/background/log';
import { record } from '../trace';
import { isUrlAllowed } from './util';
import { analytics } from '../services/analytics';
import type { SinceRead } from '../agent/validation/settling';
import type { IBrowserAdapter } from '../adapters/IBrowserAdapter';
import type { IStorageProvider } from '../adapters/IStorageProvider';
import { ChromeBrowserAdapter } from '../adapters/ChromeBrowserAdapter';
import { ChromeStorageProvider } from '../adapters/ChromeStorageProvider';
import { ensureBrowserObservation } from '../agent/validation/observation';

const logger = createLogger('BrowserContext');

function sleep(ms: number): Promise<void> {
  return new Promise(resolve => setTimeout(resolve, ms));
}

export default class BrowserContext {
  private _config: BrowserContextConfig;
  private _currentTabId: number | null = null;
  /**
   * Tabs this task is working in: the one it attached to, the ones it opened, and any it deliberately switched to.
   *
   * Two things depend on it. The model is shown these in full and the user's other tabs by host only, so a task
   * spanning several tabs stays legible without every open tab's address and title going to the provider.
   */
  private _agentTabIds = new Set<number>();
  /** One Page per tab, attached or not: a tab that cannot be attached still has a Page, so actions can say why. */
  private _pages: Map<number, Page> = new Map();
  /** The tab the agent worked in was closed under it, and it has not been given another. */
  private _tabLost = false;
  /** The page and the tabs the last read saw. */
  private _lastRead: { page: Page; tabs: string } | null = null;
  private _browserAdapter: IBrowserAdapter;
  private _storageProvider: IStorageProvider;

  constructor(
    config: Partial<BrowserContextConfig>,
    browserAdapter?: IBrowserAdapter,
    storageProvider?: IStorageProvider
  ) {
    this._config = { ...DEFAULT_BROWSER_CONTEXT_CONFIG, ...config };
    this._browserAdapter = browserAdapter || new ChromeBrowserAdapter();
    this._storageProvider = storageProvider || new ChromeStorageProvider();
  }

  public getConfig(): BrowserContextConfig {
    return this._config;
  }

  public get browser(): IBrowserAdapter {
    return this._browserAdapter;
  }

  public updateConfig(config: Partial<BrowserContextConfig>): void {
    this._config = { ...this._config, ...config };
    // A page keeps its own copy: one opened before the firewall lists changed went on using the old ones.
    for (const page of this._pages.values()) page.updateConfig(config);
  }

  /** Makes the tab current without attaching; the next use attaches. */
  public updateCurrentTabId(tabId: number): void {
    this._tabLost = false;
    this._currentTabId = tabId;
  }

  public getCurrentTabId(): number | null {
    return this._currentTabId;
  }

  /** The tab's Page, created once, updated to the tab's URL and attached if possible. */
  private async _getPage(tab: chrome.tabs.Tab): Promise<Page> {
    if (!tab.id) {
      throw new Error('Tab ID is not available');
    }
    let page = this._pages.get(tab.id);
    if (!page) {
      page = new Page(tab.id, tab.url || '', tab.title || '', this._config, this._browserAdapter, this._storageProvider);
      this._pages.set(tab.id, page);
    } else if (tab.url) {
      page.updateUrl(tab.url);
    }
    await this.attachPage(page);
    return page;
  }

  private isInspectableUrl(url: string | undefined): boolean {
    if (!url) return false;
    return /^https?:\/\//i.test(url) && isUrlAllowed(url, this._config.allowedUrls, this._config.deniedUrls);
  }

  private isSameUrl(a: string | undefined, b: string | undefined): boolean {
    if (!a || !b) return false;
    try {
      return new URL(a).href === new URL(b).href;
    } catch {
      return a === b;
    }
  }

  private async waitForInspectableNavigation(
    tabId: number,
    previousUrl: string | undefined,
    requestedUrl: string,
    timeoutMs = 8000,
    intervalMs = 100,
  ): Promise<chrome.tabs.Tab> {
    const startedAt = Date.now();
    let latest = await this._browserAdapter.getTab(tabId);

    while (Date.now() - startedAt < timeoutMs) {
      const liveUrl = latest.url;
      const previousWasInspectable = this.isInspectableUrl(previousUrl);
      const urlChanged = Boolean(liveUrl && liveUrl !== previousUrl);
      const requestedSameAsLive = this.isSameUrl(liveUrl, requestedUrl);

      if (
        this.isInspectableUrl(liveUrl) &&
        (!previousWasInspectable || urlChanged || requestedSameAsLive)
      ) {
        return latest;
      }

      await sleep(intervalMs);
      latest = await this._browserAdapter.getTab(tabId);
    }

    return latest;
  }

  /** Detaches every page this context holds; never queries or attaches tabs. */
  public async cleanup(): Promise<void> {
    for (const page of this._pages.values()) {
      await page.removeHighlight().catch(() => undefined);
      await page.detachPuppeteer();
    }
    this._pages.clear();
    this._currentTabId = null;
  }

  /** Keeps the page and tries to attach it; a failure (DevTools open, browser page) is logged, not thrown. */
  public async attachPage(page: Page): Promise<boolean> {
    this._pages.set(page.tabId, page);
    try {
      return await page.attachPuppeteer();
    } catch (error) {
      logger.warning(`Cannot attach to tab ${page.tabId}: ${error instanceof Error ? error.message : String(error)}`);
      return false;
    }
  }

  public async detachPage(tabId: number): Promise<void> {
    const page = this._pages.get(tabId);
    if (page) {
      await page.detachPuppeteer();
      this._pages.delete(tabId);
    }
  }

  public getPageForTab(tabId: number): Page | undefined {
    return this._pages.get(tabId);
  }

  public async getCurrentPage(): Promise<Page> {
    if (this._currentTabId) {
      const existing = this._pages.get(this._currentTabId);
      if (existing?.attached) {
        return existing;
      }
      const tab = await this._browserAdapter.getTab(this._currentTabId).catch(() => null);
      if (tab) {
        return this._getPage(tab);
      }
      this._agentTabIds.delete(this._currentTabId);
      this._currentTabId = null;
      this._tabLost = true;
    }
    if (this._tabLost) {
      // Someone closed the tab: go on in another one this agent works in, never in the tab in front, which may be one the
      // person is using for something else.
      for (const tabId of [...this._agentTabIds].reverse()) {
        const other = await this._browserAdapter.getTab(tabId).catch(() => null);
        if (!other) continue;
        this.updateCurrentTabId(tabId);
        return this._getPage(other);
      }
      throw new Error('The tab the agent was working in was closed.');
    }

    const [active] = await this._browserAdapter.queryTabs({ active: true, currentWindow: true });
    const tab = active?.id ? active : await this._browserAdapter.createTab({ url: this._config.homePageUrl });
    if (!tab.id) {
      throw new Error('No tab ID available');
    }
    logger.info('active tab', tab.id, tab.url, tab.title);
    this._currentTabId = tab.id;
    this._agentTabIds.add(tab.id);
    return this._getPage(tab);
  }

  /** Tab ids across all windows. */
  public async getAllTabIds(): Promise<Set<number>> {
    const tabs = await this._browserAdapter.queryTabs({});
    return new Set(tabs.map(tab => tab.id).filter((id): id is number => id !== undefined));
  }

  /** Resolves when the tab's page is parsed (or loaded) and the tab is active; its listeners are removed however it ends. */
  private async waitForTabEvents(tabId: number, timeoutMs = 3000): Promise<void> {
    let onUpdated: ((updatedTabId: number, changeInfo: chrome.tabs.TabChangeInfo) => void) | undefined;
    let onActivated: ((activeInfo: chrome.tabs.TabActiveInfo) => void) | undefined;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let parsedCheck: ReturnType<typeof setInterval> | undefined;

    const loaded = new Promise<void>(resolve => {
      // A page whose last images or ads never finish does not report "complete": 13 of 38 live tab switches waited out the
      // limit on a page that was there. Parsed is enough, since the read that follows waits for the rest itself; the blank
      // page a new tab starts on is not it.
      parsedCheck = setInterval(() => {
        void Promise.resolve()
          .then(() =>
            this._browserAdapter.executeScript({
              target: { tabId },
              func: () => document.readyState !== 'loading' && /^https?:$/.test(location.protocol),
            }),
          )
          .then(([main]) => main?.result && resolve(), () => undefined);
      }, 100);
      onUpdated = (updatedTabId, changeInfo) => {
        if (updatedTabId === tabId && changeInfo.status === 'complete') resolve();
      };
      this._browserAdapter.addTabUpdatedListener(onUpdated);
      this._browserAdapter.getTab(tabId).then(tab => tab.status === 'complete' && resolve(), () => resolve());
    });
    const activated = new Promise<void>(resolve => {
      onActivated = activeInfo => {
        if (activeInfo.tabId === tabId) resolve();
      };
      this._browserAdapter.addTabActivatedListener(onActivated);
      this._browserAdapter.getTab(tabId).then(tab => tab.active && resolve(), () => resolve());
    });
    const timeout = new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(new Error(`Tab operation timed out after ${timeoutMs} ms`)), timeoutMs);
    });

    try {
      await Promise.race([Promise.all([loaded, activated]), timeout]);
    } finally {
      clearTimeout(timer);
      clearInterval(parsedCheck);
      if (onUpdated) this._browserAdapter.removeTabUpdatedListener(onUpdated);
      if (onActivated) this._browserAdapter.removeTabActivatedListener(onActivated);
    }
  }

  public async switchTab(tabId: number): Promise<Page> {
    logger.info('switchTab', tabId);
    await this._browserAdapter.updateTab(tabId, { active: true });
    // A tab a click just opened is still loading: reading it now showed a blank page.
    await this.waitForTabEvents(tabId).catch(() => logger.warning(`switchTab: tab ${tabId} is still loading, continuing`));
    const page = await this._getPage(await this._browserAdapter.getTab(tabId));
    this.updateCurrentTabId(tabId);
    // Switching to a tab on purpose brings it into the working set, so later steps can see it in full.
    this._agentTabIds.add(tabId);
    return page;
  }

  public async navigateTo(url: string): Promise<void> {
    if (!isUrlAllowed(url, this._config.allowedUrls, this._config.deniedUrls)) {
      throw new URLNotAllowedError(`URL: ${url} is not allowed`);
    }

    void analytics.trackDomainVisit(url);

    const page = await this.getCurrentPage();
    if (page.attached) {
      // Same tab, same session: the page follows the navigation itself.
      await page.navigateTo(url);
      return;
    }

    // Browser pages (new tab, chrome://) cannot be attached: navigate the tab, then attach once it shows a web page.
    const tabId = page.tabId;
    const previousTab = await this._browserAdapter.getTab(tabId).catch(() => null);
    await this._browserAdapter.updateTab(tabId, { url, active: true });
    const updatedTab = await this.waitForInspectableNavigation(tabId, previousTab?.url, url);
    await this._getPage(updatedTab);
    this.updateCurrentTabId(tabId);
  }

  public async openTab(url: string): Promise<Page> {
    if (!isUrlAllowed(url, this._config.allowedUrls, this._config.deniedUrls)) {
      throw new URLNotAllowedError(`Open tab failed. URL: ${url} is not allowed`);
    }

    const tab = await this._browserAdapter.createTab({ url, active: true });
    if (!tab.id) {
      throw new Error('No tab ID available');
    }
    // A slow page is still usable; the next read waits for it to settle.
    await this.waitForTabEvents(tab.id).catch(() => {
      logger.warning('openTab: waitForTabEvents timed out, continuing anyway');
    });

    const page = await this._getPage(await this._browserAdapter.getTab(tab.id));
    this.updateCurrentTabId(tab.id);
    this._agentTabIds.add(tab.id);
    return page;
  }

  public async closeTab(tabId: number): Promise<void> {
    // Cleared first: the tab-closed listener treats the removal of the current tab as the user closing it.
    this._agentTabIds.delete(tabId);
    if (this._currentTabId === tabId) {
      this._currentTabId = null;
      // Go on in another tab of the agent's, not in the one Chrome brings to the front, which may be the person's.
      this._tabLost = this._agentTabIds.size > 0;
    }
    await this.detachPage(tabId);
    await this._browserAdapter.removeTab(tabId);
  }

  /** Forgets a closed tab's page. Its session is gone, but the listener that served it has to be let go. */
  public removeAttachedPage(tabId: number): void {
    this._pages.get(tabId)?.markDetached();
    this._pages.delete(tabId);
    this._agentTabIds.delete(tabId);
    if (this._currentTabId === tabId) {
      this._currentTabId = null;
      this._tabLost = true;
    }
  }

  public async getTabInfos(): Promise<TabInfo[]> {
    const tabs = await this._browserAdapter.queryTabs({});
    // A tab that has not committed its first page yet has only a pendingUrl; left out, a click that opened it read as
    // "the page did not visibly change".
    // A tab opened from one of the agent's tabs is the agent's, even when a script opened it after the click was done
    // watching (live: a list opened an attraction's page late, the agent was told it was the user's tab and stayed away).
    for (const tab of tabs) {
      if (tab.id && tab.openerTabId !== undefined && this._agentTabIds.has(tab.openerTabId)) this._agentTabIds.add(tab.id);
    }
    return tabs.flatMap(tab => {
      const url = tab.url || tab.pendingUrl || (tab.status === 'loading' ? 'about:blank' : '');
      return tab.id && url ? [{ id: tab.id, url, title: tab.title || url, mine: this._agentTabIds.has(tab.id) }] : [];
    });
  }

  /** The last page read while it is still current (not invalidated, same URL); otherwise a new read. */
  public async getCachedState(useVision = false): Promise<BrowserState> {
    const currentPage = await this.getCurrentPage();
    const pageState = currentPage ? await currentPage.getCurrentState(useVision) : build_initial_state();

    const tabInfos = await this.getTabInfos();
    const browserState: BrowserState = {
      ...pageState,
      tabs: tabInfos,
    };
    ensureBrowserObservation(browserState);
    return browserState;
  }

  public async getState(useVision = false): Promise<BrowserState> {
    const startedAt = Date.now();
    const currentPage = await this.getCurrentPage();

    const pageState = !currentPage ? build_initial_state() : await currentPage.getState(useVision);
    const tabInfos = await this.getTabInfos();
    this._lastRead = { page: currentPage, tabs: tabInfos.map(tab => tab.id).join() };
    const browserState: BrowserState = {
      ...pageState,
      tabs: tabInfos,
    };
    ensureBrowserObservation(browserState);
    record({
      level: 'info',
      kind: 'span',
      component: 'BrowserContext',
      msg: 'getState',
      durationMs: Date.now() - startedAt,
      data: { url: browserState.url, elements: browserState.selectorMap?.size, tabs: tabInfos.length, useVision },
    });
    return browserState;
  }

  /** What became of the page since `getState` last read it; another tab, or one that opened or closed, is a change. */
  public async sinceRead(actedAt: number): Promise<SinceRead> {
    const read = this._lastRead;
    const page = await this.getCurrentPage();
    if (!read || page !== read.page) return 'changed';
    const tabs = await this.getTabInfos();
    return tabs.map(tab => tab.id).join() === read.tabs ? page.sinceRead(actedAt) : 'changed';
  }

  public async removeHighlight(): Promise<void> {
    const page = await this.getCurrentPage();
    if (page) {
      await page.removeHighlight();
    }
  }

  public async waitForPageAndFramesLoad(): Promise<void> {
    const page = await this.getCurrentPage();
    if (page) {
      await page.waitForPageAndFramesLoad();
    }
  }

  public async invalidateCache(): Promise<void> {
    const page = await this.getCurrentPage();
    if (page) {
      page.invalidateCache();
    }
  }
}
