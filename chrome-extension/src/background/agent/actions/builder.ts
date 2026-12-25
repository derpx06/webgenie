import { ActionResult, type AgentContext } from '@src/background/agent/types';
import {
  clickElementActionSchema,
  doneActionSchema,
  goBackActionSchema,
  goToUrlActionSchema,
  inputTextActionSchema,
  fillFormActionSchema,
  uploadFileActionSchema,
  viewScreenshotActionSchema,
  searchWebActionSchema,
  switchTabActionSchema,
  type ActionSchema,
  sendKeysActionSchema,
  saveFindingsActionSchema,
  taskNotesActionSchema,
  rememberActionSchema,
  assertActionSchema,
  calculateActionSchema,
  selectDropdownOptionActionSchema,
  applyFilterActionSchema,
  waitForActionSchema,
  scrollActionSchema,
  askHumanActionSchema,
  readPageActionSchema,
  findInPageActionSchema,
  extractActionSchema,
  sniffApiActionSchema,
  fetchJsonActionSchema,
  evalJsActionSchema,
  downloadActionSchema,
  readFileActionSchema,
  manageBookmarksActionSchema,
  manageReadingListActionSchema,
  manageHistoryActionSchema,
  manageDownloadsActionSchema,
  manageTabsActionSchema,
  manageWindowsActionSchema,
  managePrivacyActionSchema,
  manageExtensionsActionSchema,
  manageSystemActionSchema,
  manageSessionsActionSchema,
  handleDialogActionSchema,
} from './schemas';
import { z } from 'zod';
import { zodToToolParameters } from '@src/background/utils';
import { isUrlAllowed } from '@src/background/browser/util';
import { SystemHandler } from './handlers/system';
import { NavigationHandler } from './handlers/navigation';
import { InteractionHandler } from './handlers/interaction';
import { TabHandler } from './handlers/tabs';
import { ContentHandler } from './handlers/content';
import { NetworkHandler } from './handlers/network';
import { ScriptHandler } from './handlers/script';
import { FilesHandler } from './handlers/files';
import { KeyboardHandler } from './handlers/keyboard';
import { MemoryHandler } from './handlers/memory';
import { ManageBookmarksHandler } from './handlers/manage-bookmarks';
import { ManageReadingListHandler } from './handlers/manage-reading-list';
import { ManageHistoryHandler } from './handlers/manage-history';
import { ManageDownloadsHandler } from './handlers/manage-downloads';
import { ManageTabsHandler } from './handlers/manage-tabs';
import { ManageWindowsHandler } from './handlers/manage-windows';
import { ManagePrivacyHandler } from './handlers/manage-privacy';
import { ManageExtensionsHandler } from './handlers/manage-extensions';
import { ManageSystemHandler } from './handlers/manage-system';
import { ManageSessionsHandler } from './handlers/manage-sessions';

export class InvalidInputError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'InvalidInputError';
  }
}

/**
 * An action is a function that takes an input and returns an ActionResult
 */
export class Action {
  constructor(
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    public readonly handler: (input: any) => Promise<ActionResult>,
    public readonly schema: ActionSchema,
    // Whether this action has an index argument
    public readonly hasIndex: boolean = false,
  ) { }

  async call(input: unknown): Promise<ActionResult> {
    const schema = this.schema.schema;

    if (this.isEmptySchema(schema)) {
      const result = await this.handler({});
      return new ActionResult({ ...result, executed: true, executionStatus: 'executed' });
    }

    const parsedArgs = schema.safeParse(input);
    if (!parsedArgs.success) {
      throw new InvalidInputError(parsedArgs.error.message);
    }

    const result = await this.handler(parsedArgs.data);
    return new ActionResult({ ...result, executed: true, executionStatus: 'executed' });
  }

  private isEmptySchema(schema: z.ZodTypeAny): boolean {
    return (
      schema instanceof z.ZodObject &&
      Object.keys((schema as z.ZodObject<Record<string, z.ZodTypeAny>>).shape || {}).length === 0
    );
  }

  name(): string {
    return this.schema.name;
  }

  /**
   * The index argument of an action that has one; null when the action has none or this call omits it
   * (send_keys and scroll take an optional index).
   */
  getIndexArg(input: unknown): number | null {
    if (!this.hasIndex || !input || typeof input !== 'object') {
      return null;
    }
    const index = (input as { index?: unknown }).index;
    return typeof index === 'number' ? index : null;
  }

  /**
   * Set the index argument in the input if this action has an index
   * @param input The input to update the index in
   * @param newIndex The new index value to set
   * @returns Whether the index was set successfully
   */
  setIndexArg(input: unknown, newIndex: number): boolean {
    if (!this.hasIndex) {
      return false;
    }
    if (input && typeof input === 'object') {
      (input as { index: number }).index = newIndex;
      return true;
    }
    return false;
  }
}

/** OpenAI-format tool definition; every LangChain chat adapter accepts this shape in bindTools. */
export interface ToolDefinition {
  type: 'function';
  function: { name: string; description: string; parameters: Record<string, unknown> };
}

/** Extra field every navigator tool carries so the model's working memory rides along with each action. */
export const NAVIGATOR_TOOL_FIELDS = {
  memory: z.string().describe('Working memory, as the instructions describe.'),
};

/** Model-facing tool definitions, one per action. Deterministic, so the output is byte-stable for prompt caching. */
export function buildToolDefinitions(actions: ActionSchema[], extraFields: z.ZodRawShape = {}): ToolDefinition[] {
  return actions.map(action => ({
    type: 'function',
    function: {
      name: action.name,
      description: action.description,
      parameters: zodToToolParameters(action.schema.extend(extraFields)),
    },
  }));
}

/** Validators for tool-call arguments: the full internal schema plus the extra fields. */
export function buildToolValidators(
  actions: ActionSchema[],
  extraFields: z.ZodRawShape = {},
): Record<string, z.AnyZodObject> {
  return Object.fromEntries(actions.map(action => [action.name, action.schema.extend(extraFields)]));
}

export class ActionBuilder {
  private readonly systemHandler: SystemHandler;
  private readonly navigationHandler: NavigationHandler;
  private readonly interactionHandler: InteractionHandler;
  private readonly tabHandler: TabHandler;
  private readonly contentHandler: ContentHandler;
  private readonly networkHandler: NetworkHandler;
  private readonly scriptHandler: ScriptHandler;
  private readonly filesHandler: FilesHandler;
  private readonly keyboardHandler: KeyboardHandler;
  private readonly memoryHandler: MemoryHandler;
  private readonly manageBookmarksHandler: ManageBookmarksHandler;
  private readonly manageReadingListHandler: ManageReadingListHandler;
  private readonly manageHistoryHandler: ManageHistoryHandler;
  private readonly manageDownloadsHandler: ManageDownloadsHandler;
  private readonly manageTabsHandler: ManageTabsHandler;
  private readonly manageWindowsHandler: ManageWindowsHandler;
  private readonly managePrivacyHandler: ManagePrivacyHandler;
  private readonly manageExtensionsHandler: ManageExtensionsHandler;
  private readonly manageSystemHandler: ManageSystemHandler;
  private readonly manageSessionsHandler: ManageSessionsHandler;

  constructor(private readonly context: AgentContext) {
    this.systemHandler = new SystemHandler(context);
    this.navigationHandler = new NavigationHandler(context);
    this.interactionHandler = new InteractionHandler(context);
    this.tabHandler = new TabHandler(context);
    this.contentHandler = new ContentHandler(context);
    this.networkHandler = new NetworkHandler(context);
    this.scriptHandler = new ScriptHandler(context);
    this.filesHandler = new FilesHandler(context);
    this.keyboardHandler = new KeyboardHandler(context);
    this.memoryHandler = new MemoryHandler(context);
    this.manageBookmarksHandler = new ManageBookmarksHandler(context);
    this.manageReadingListHandler = new ManageReadingListHandler(context);
    this.manageHistoryHandler = new ManageHistoryHandler(context);
    this.manageDownloadsHandler = new ManageDownloadsHandler(context);
    this.manageTabsHandler = new ManageTabsHandler(context);
    this.manageWindowsHandler = new ManageWindowsHandler(context);
    this.managePrivacyHandler = new ManagePrivacyHandler(context);
    this.manageExtensionsHandler = new ManageExtensionsHandler(context);
    this.manageSystemHandler = new ManageSystemHandler(context);
    this.manageSessionsHandler = new ManageSessionsHandler(context);
  }

  buildDefaultActions(): Action[] {
    return [
      ...this.buildSystemActions(),
      ...this.buildNavigationActions(),
      ...this.buildInteractionActions(),
      ...this.buildTabActions(),
      ...this.buildContentActions(),
      // Running the page's JavaScript, reading its JSON endpoints and saving files off it: opt-in only.
      ...(this.context.options.enableAdvancedTools ? this.buildPowerActions() : []),
      ...this.buildKeyboardActions(),
      ...this.buildMemoryActions(),
      // They read or change the user's own browser data, which a page could try to talk the agent into: opt-in only.
      ...(this.context.options.enableBrowserDataTools ? this.buildChromeControlActions() : []),
    ];
  }

  /** Whether the browser's firewall settings let search_web open at least one of the engines it uses. */
  private searchEngineAllowed(): boolean {
    const config = this.context.browserContext?.getConfig?.();
    if (!config) return true;
    return ['https://duckduckgo.com/?q=search', 'https://www.google.com/search?q=search'].some(url =>
      isUrlAllowed(url, config.allowedUrls ?? [], config.deniedUrls ?? []),
    );
  }

  // --- Category Builders ---

  private buildSystemActions(): Action[] {
    return [
      new Action((input) => this.systemHandler.handleDone(input), doneActionSchema),
      new Action((input) => this.systemHandler.handleAskHuman(input), askHumanActionSchema),
    ];
  }

  private buildNavigationActions(): Action[] {
    return [
      // No web search when the firewall blocks both engines it can open: the tool could only fail.
      ...(this.searchEngineAllowed() ? [new Action((input) => this.navigationHandler.handleSearchWeb(input), searchWebActionSchema)] : []),
      new Action((input) => this.navigationHandler.handleGoToUrl(input), goToUrlActionSchema),
      new Action((input) => this.navigationHandler.handleGoBack(input), goBackActionSchema),
      new Action((input) => this.navigationHandler.handleWaitFor(input), waitForActionSchema),
    ];
  }

  private buildInteractionActions(): Action[] {
    return [
      new Action((input) => this.interactionHandler.handleClickElement(input), clickElementActionSchema, true),
      new Action((input) => this.interactionHandler.handleInputText(input), inputTextActionSchema, true),
      new Action((input) => this.interactionHandler.handleFillForm(input), fillFormActionSchema),
      new Action((input) => this.interactionHandler.handleUploadFile(input), uploadFileActionSchema, true),
      new Action((input) => this.interactionHandler.handleHandleDialog(input), handleDialogActionSchema),
      new Action(
        (input) => this.interactionHandler.handleSelectDropdownOption(input),
        selectDropdownOptionActionSchema,
        true,
      ),
      new Action((input) => this.interactionHandler.handleApplyFilter(input), applyFilterActionSchema, true),
    ];
  }

  private buildTabActions(): Action[] {
    return [
      new Action((input) => this.tabHandler.handleSwitchTab(input), switchTabActionSchema),
    ];
  }

  private buildContentActions(): Action[] {
    return [
      new Action((input) => this.contentHandler.handleSaveFindings(input), saveFindingsActionSchema),
      new Action((input) => this.contentHandler.handleScroll(input), scrollActionSchema, true),
      new Action((input) => this.contentHandler.handleReadPage(input), readPageActionSchema),
      new Action((input) => this.contentHandler.handleFindInPage(input), findInPageActionSchema),
      new Action((input) => this.contentHandler.handleExtract(input), extractActionSchema),
      // Only for a model that reads images, with vision on (index.ts decides both).
      ...(this.context.options.useVision ? [new Action((input) => this.contentHandler.handleViewScreenshot(input), viewScreenshotActionSchema)] : []),
    ];
  }

  /**
   * The power tools, off unless the user turns them on: the site's own JSON instead of its pages, the escape hatch for
   * what the accessibility tree cannot reach, and the files a page produces. Anthropic ships the same set disabled.
   * upload_file stays on: it is how a file the user attached in the side panel, at the start or in an answer, gets used.
   */
  private buildPowerActions(): Action[] {
    return [
      new Action((input) => this.networkHandler.handleSniffApi(input), sniffApiActionSchema),
      new Action((input) => this.networkHandler.handleFetchJson(input), fetchJsonActionSchema),
      // The escape hatch for what the accessibility tree cannot reach; read-only, and refused the moment it acts.
      new Action((input) => this.scriptHandler.handleEvalJs(input), evalJsActionSchema),
      // A file the page produces, and its text: pdf, csv, xlsx and docx are parsed inside the extension.
      new Action((input) => this.filesHandler.handleDownload(input), downloadActionSchema, true),
      new Action((input) => this.filesHandler.handleReadFile(input), readFileActionSchema),
    ];
  }

  private buildMemoryActions(): Action[] {
    return [
      new Action((input) => this.memoryHandler.handleTaskNotes(input), taskNotesActionSchema),
      // Personal memory, only when the user keeps it on (settings: personalMemory).
      ...(this.context.options.personalMemory ? [new Action((input) => this.memoryHandler.handleRemember(input), rememberActionSchema)] : []),
      new Action((input) => this.memoryHandler.handleAssert(input), assertActionSchema),
      new Action((input) => this.memoryHandler.handleCalculate(input), calculateActionSchema),
    ];
  }

  private buildKeyboardActions(): Action[] {
    return [new Action((input) => this.keyboardHandler.handleSendKeys(input), sendKeysActionSchema, true)];
  }

  private buildChromeControlActions(): Action[] {
    const need = this.withPermission.bind(this);
    return [
      new Action(need(['bookmarks'], input => this.manageBookmarksHandler.handleManageBookmarks(input)), manageBookmarksActionSchema),
      new Action(need(['readingList'], input => this.manageReadingListHandler.handleManageReadingList(input)), manageReadingListActionSchema),
      new Action(need(['history'], input => this.manageHistoryHandler.handleManageHistory(input)), manageHistoryActionSchema),
      new Action((input) => this.manageDownloadsHandler.handleManageDownloads(input), manageDownloadsActionSchema),
      new Action((input) => this.manageTabsHandler.handleManageTabs(input), manageTabsActionSchema),
      new Action((input) => this.manageWindowsHandler.handleManageWindows(input), manageWindowsActionSchema),
      new Action(need(['browsingData'], input => this.managePrivacyHandler.handleManagePrivacy(input)), managePrivacyActionSchema),
      new Action(need(['management'], input => this.manageExtensionsHandler.handleManageExtensions(input)), manageExtensionsActionSchema),
      new Action(need(['system.cpu', 'system.memory'], input => this.manageSystemHandler.handleManageSystem(input)), manageSystemActionSchema),
      new Action(need(['sessions'], input => this.manageSessionsHandler.handleManageSessions(input)), manageSessionsActionSchema)
    ];
  }

  /**
   * Runs a browser-data tool only once Chrome has granted its optional permission. Without it, the tool asks the user in
   * the panel, where an Allow button requests the permission (Chrome needs a click in an extension page for that); the
   * task waits, and after the answer the agent calls the tool again.
   */
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  private withPermission(permissions: string[], run: (input: any) => Promise<ActionResult>) {
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    return async (input: any): Promise<ActionResult> => {
      const browser = this.context.browserContext?.browser;
      if (!browser?.hasPermissions || (await browser.hasPermissions(permissions))) return run(input);
      return this.systemHandler.askForPermission(permissions);
    };
  }
}
