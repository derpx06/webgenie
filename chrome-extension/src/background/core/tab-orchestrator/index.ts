/**
 * Tab Orchestrator — Main Singleton
 *
 * The central coordination point for all tab intelligence in WebGenie.
 * Composes all core modules:
 *   - TabEventBridge   (raw Chrome event normalization)
 *   - TabRegistry      (in-memory + persistent tab state)
 *   - ActivityEngine   (AgentEvent → WorkflowStage translation)
 *   - TaskGroupManager (chrome.tabGroups CRUD)
 *   - TabReuseEngine   (duplicate/reuse detection)
 *
 * Lifecycle:
 *   TabOrchestrator.getInstance().init()  ← call once in background/index.ts
 *   orchestrator.beginTask(taskId, description, settings)  ← on new_task
 *   orchestrator.onAgentEvent(event)  ← wired into subscribeExecutionEvents
 *   orchestrator.dispose()  ← on extension unload (optional, SW auto-cleans)
 *
 * Thread-safety: service workers are single-threaded; no mutex needed.
 */

import { createLogger } from '../../log';
import { TabEventBridge } from '../event-bridge/bridge';
import type { TabUpdatedEvent, TabRemovedEvent } from '../event-bridge/bridge';
import { TabRegistry } from '../tab-registry/registry';
import { ActivityEngine } from '../activity-engine/engine';
import { TaskGroupManager, titleFromTask } from '../task-groups/manager';
import { TabReuseEngine } from '../tab-reuse/engine';
import type { AgentEvent } from '../../agent/event/types';
import { TabState, WorkflowStage, tabOrchestrationStore } from '@extension/storage';
import type { GeneralSettingsConfig } from '@extension/storage';

const logger = createLogger('TabOrchestrator');

// ---------------------------------------------------------------------------
// TabOrchestrator
// ---------------------------------------------------------------------------

export class TabOrchestrator {
  private static _instance: TabOrchestrator | null = null;

  private readonly _bridge: TabEventBridge;
  private readonly _registry: TabRegistry;
  private readonly _activityEngine: ActivityEngine;
  private readonly _groupManager: TaskGroupManager;
  private readonly _reuseEngine: TabReuseEngine;

  // Unsubscribe functions for event bridge listeners
  private readonly _unsubscribeFns: Array<() => void> = [];

  // Current task context
  private _currentTaskId: string | null = null;
  private _currentGroupId: string | null = null;
  /** Tabs that were open when the task began: the user's, never closed by tidying up even if the agent used them. */
  private _tabsBeforeTask = new Set<number>();
  private _initialized = false;

  private constructor() {
    this._bridge = TabEventBridge.getInstance();
    this._registry = new TabRegistry();
    this._groupManager = new TaskGroupManager();
    this._reuseEngine = new TabReuseEngine(this._registry);
    this._activityEngine = new ActivityEngine(this._registry, this._groupManager);
  }

  static getInstance(): TabOrchestrator {
    if (!TabOrchestrator._instance) {
      TabOrchestrator._instance = new TabOrchestrator();
    }
    return TabOrchestrator._instance;
  }

  // ---------------------------------------------------------------------------
  // Lifecycle
  // ---------------------------------------------------------------------------

  /**
   * Initialize the orchestrator. Call once when the background service worker starts.
   * Safe to call multiple times — subsequent calls are no-ops.
   */
  async init(): Promise<void> {
    if (this._initialized) return;
    this._initialized = true;

    // Rehydrate tab registry from storage (handles SW restarts)
    await this._registry.restore();

    // Wire up Chrome tab event handlers through the bridge
    this._unsubscribeFns.push(
      this._bridge.subscribe<TabUpdatedEvent>('tab_updated', (evt) => {
        this._onTabUpdated(evt);
      }),
      this._bridge.subscribe<TabRemovedEvent>('tab_removed', (evt) => {
        this._onTabRemoved(evt);
      }),
    );

    logger.info('TabOrchestrator: initialized');
  }

  // ---------------------------------------------------------------------------
  // Task lifecycle
  // ---------------------------------------------------------------------------

  /**
   * Called when a new task begins (new_task or follow_up_task message).
   * Creates a task group, registers the active tab, and wires the activity engine.
   *
   * @param taskId - Session ID (matches chatHistoryStore)
   * @param description - The task description string (used for group title + color)
   * @param settings - Current GeneralSettingsConfig snapshot
   * @param activeTabId - The browser tab where the task starts
   */
  async beginTask(
    taskId: string,
    description: string,
    settings: GeneralSettingsConfig,
    activeTabId?: number,
  ): Promise<void> {
    this._currentTaskId = taskId;
    this._activityEngine.setCurrentTask(taskId, description, settings);
    this._tabsBeforeTask = new Set(
      (await chrome.tabs.query({}).catch(() => [] as chrome.tabs.Tab[])).flatMap(tab => (tab.id === undefined ? [] : [tab.id])),
    );

    // Register the initial tab if provided
    if (activeTabId !== undefined) {
      const existing = this._registry.get(activeTabId);
      const startTab = await chrome.tabs.get(activeTabId).catch(() => null);
      // A start tab in a group of the user's own stays there; the task's group then starts with the first tab the agent opens.
      const startGroup = startTab?.groupId ?? -1;
      const inUserGroup =
        startGroup !== -1 &&
        !Object.values((await tabOrchestrationStore.getState().catch(() => null))?.groups ?? {}).some(group => group.chromeGroupId === startGroup);
      if (!existing) {
        const tabUrl = startTab?.url ?? '';
        const tabTitle = startTab?.title ?? '';

        this._registry.register(activeTabId, taskId, titleFromTask(description));
        this._registry.update(activeTabId, {
          state: TabState.PRIMARY_ACTIVE,
          workflowStage: WorkflowStage.PLANNING,
          url: tabUrl,
          pageTitle: tabTitle,
        });
        logger.info(`TabOrchestrator: registered tab ${activeTabId} for task ${taskId}`);
      } else {
        // Update existing tab to new task; the tab a task starts from is the user's, never one to close.
        this._registry.update(activeTabId, {
          taskId,
          temporary: false,
          state: TabState.PRIMARY_ACTIVE,
          workflowStage: WorkflowStage.PLANNING,
        });
      }

      // Create chrome.tabGroups group for this task (if grouping enabled)
      if (settings.enableTabGrouping) {
        try {
          // Create the group with standard fallback first to avoid blocking the task execution start
          const group = await this._groupManager.createGroup(taskId, description, inUserGroup ? [] : [activeTabId]);
          this._currentGroupId = group.groupId;

          // Update tab record with groupId
          this._registry.update(activeTabId, {
            groupId: group.chromeGroupId,
          });

          // Collapse other active groups
          await this._groupManager.collapseInactiveGroups(group.groupId);
          // The group keeps the title made from the task text: a model call for it would compete with the task for quota.
        } catch (err) {
          logger.warning('TabOrchestrator: failed to create tab group:', err);
        }
      }

      await tabOrchestrationStore.setActive(activeTabId, this._currentGroupId);
    }
  }

  /**
   * Called when a saved task goes on: its tabs and group are already registered, from this service worker or restored
   * from the one before, and only which task is current has to be set again.
   */
  async resumeTask(taskId: string, description: string, settings: GeneralSettingsConfig): Promise<void> {
    const groups = (await tabOrchestrationStore.getState().catch(() => null))?.groups ?? {};
    const open = await chrome.tabs.query({}).catch(() => [] as chrome.tabs.Tab[]);
    this._currentTaskId = taskId;
    this._currentGroupId = groups[`tg-${taskId}`] ? `tg-${taskId}` : null;
    this._activityEngine.setCurrentTask(taskId, description, settings);
    this._tabsBeforeTask = new Set(open.flatMap(tab => (tab.id === undefined ? [] : [tab.id])));
  }

  /**
   * Process an AgentEvent from the executor. Wire this into subscribeExecutionEvents.
   *
   * This replaces the old broadcast logic in background/index.ts — the ActivityEngine
   * handles all AGENT_STATUS broadcasting with richer stage-aware data.
   *
   * @param stopped - The agent has been stopped: a pause it reports is its end (saved to be resumed), not a wait.
   */
  async onAgentEvent(event: AgentEvent, stopped = false): Promise<void> {
    // Keep the active tab synchronized with browserContext
    // The executor.getCurrentTabId() call is done in background/index.ts and
    // the tabId is updated via updateActiveTab() below.
    await this._activityEngine.processEvent(event, stopped);
  }

  /**
   * Update which tab is currently the primary active tab.
   * Called from background/index.ts whenever executor.getCurrentTabId() changes.
   */
  async updateActiveTab(tabId: number | null): Promise<void> {
    if (tabId === null || !this._currentTaskId) return;

    // One tab is the task's current one: the one before it steps back, so the tab the task ends on is the result tab.
    for (const record of this._registry.getByState(TabState.PRIMARY_ACTIVE)) {
      if (record.tabId !== tabId && record.taskId === this._currentTaskId) this._registry.update(record.tabId, { state: TabState.BACKGROUND_ACTIVE });
    }

    const existing = this._registry.get(tabId);
    if (!existing) {
      // A tab the task has not used yet: one the agent opened, or one of the user's it switched to.
      let tabUrl = '';
      let tabTitle = '';
      let userGroup = false;
      try {
        const tab = await chrome.tabs.get(tabId);
        tabUrl = tab.url ?? '';
        tabTitle = tab.title ?? '';
        userGroup = (tab.groupId ?? -1) !== -1;
      } catch { /* ignore */ }

      // Only a tab opened during the task is temporary (tidying up may close it); a tab the user already had never is.
      const openedByAgent = !this._tabsBeforeTask.has(tabId);
      this._registry.register(tabId, this._currentTaskId, 'Navigating...', openedByAgent);
      this._registry.update(tabId, {
        state: TabState.PRIMARY_ACTIVE,
        workflowStage: WorkflowStage.RESEARCHING,
        url: tabUrl,
        pageTitle: tabTitle,
      });

      // Into the task's group, except a tab of the user's that already sits in a group of their own.
      if (this._currentGroupId && (openedByAgent || !userGroup)) {
        await this._groupManager.addTabToGroup(this._currentGroupId, tabId);
        this._registry.update(tabId, { groupId: null }); // chromeGroupId resolved inside manager
      }
    } else if (existing.state !== TabState.PRIMARY_ACTIVE) {
      this._registry.update(tabId, { state: TabState.PRIMARY_ACTIVE });
    }

    await tabOrchestrationStore.setActive(tabId, this._currentGroupId);
  }

  /**
   * Expose the tab reuse engine so background/index.ts can check before openTab.
   */
  get reuseEngine(): TabReuseEngine {
    return this._reuseEngine;
  }

  /**
   * Expose registry for read queries (e.g., for side panel state message).
   */
  get registry(): TabRegistry {
    return this._registry;
  }

  // ---------------------------------------------------------------------------
  // Chrome tab event handlers
  // ---------------------------------------------------------------------------

  private _onTabUpdated(evt: TabUpdatedEvent): void {
    const record = this._registry.get(evt.tabId);
    if (!record) return; // Not an AI-managed tab

    const patch: Partial<typeof record> = {};
    if (evt.tab.url) patch.url = evt.tab.url;
    if (evt.tab.title) patch.pageTitle = evt.tab.title;
    this._registry.update(evt.tabId, patch);
  }

  private _onTabRemoved(evt: TabRemovedEvent): void {
    const record = this._registry.get(evt.tabId);
    if (!record) return;

    logger.info(`TabOrchestrator: tab ${evt.tabId} removed (${record.purpose})`);
    this._registry.remove(evt.tabId);

    // If the active tab was closed, clear it from storage
    if (evt.tabId === this._registry.getByState(TabState.PRIMARY_ACTIVE)[0]?.tabId) {
      tabOrchestrationStore.setActive(null, this._currentGroupId).catch(() => { });
    }
  }

  // ---------------------------------------------------------------------------
  // Cleanup
  // ---------------------------------------------------------------------------

  async dispose(): Promise<void> {
    for (const unsub of this._unsubscribeFns) unsub();
    this._unsubscribeFns.length = 0;

    await this._registry.flushNow();
    this._registry.dispose();
    this._groupManager.dispose();
    this._bridge.dispose();

    TabOrchestrator._instance = null;
    logger.info('TabOrchestrator: disposed');
  }
}
