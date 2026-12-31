import type { z } from 'zod';
import type { BaseChatModel } from '@langchain/core/language_models/chat_models';
import { AIMessage, HumanMessage, SystemMessage, ToolMessage, type BaseMessage } from '@langchain/core/messages';
import type { LlmCapabilities } from '@extension/storage';
import type { AgentContext, AgentOutput } from '../types';
import type { BasePrompt } from '../prompts/base';
import { t } from '@extension/i18n';
import { Actors, ExecutionState } from '../event/types';
import { record } from '@src/background/trace';
import type { ToolDefinition } from '../actions/builder';
import {
  convertMessagesForNonFunctionCallingModels,
  extractJsonFromModelOutput,
  mergeSuccessiveMessages,
  removeThinkTags,
} from '../messages/utils';
import { isBadRequestError, isModelNotFoundError, isNetworkError, isRateLimitError, ResponseParseError } from './errors';

// eslint-disable-next-line @typescript-eslint/no-explicit-any
export type CallOptions = Record<string, any>;

/**
 * Call options that let the provider reuse this role's prefix. A provider that caches on a key (OpenAI) needs the same
 * key on every call of one task and role, and nothing else: the prefix itself is what is matched, the key only steers
 * the request to the machine holding it. Providers that cache on the prefix alone, or not at all, get nothing.
 */
export function promptCacheOptions(toolMode: ToolMode, taskId: string, role: string): CallOptions {
  return toolMode.promptCache === 'implicit-key' ? { promptCacheKey: `webgenie-${taskId}-${role}` } : {};
}

/**
 * Marks where the reusable prefix ends, for providers that cache nothing without a marker: the system prompt (the
 * provider caches the tools with it), the last plain user message before the final state message (the task, the user's
 * answers, the planner's finished blocks of steps), and the newest tool result, so the navigator's history is read back
 * on the next call. The final message holds the page and changes on every call, so it never carries one: a marker there
 * is a paid cache write that no later call can read.
 */
export function markCachePrefix(messages: BaseMessage[], kind: LlmCapabilities['promptCache'] | undefined): BaseMessage[] {
  if ((kind !== 'explicit-marker' && kind !== 'cache-point') || messages.length < 2) return messages;
  const newest = (type: string) => {
    for (let i = messages.length - 2; i > 0; i--) if (messages[i]._getType() === type) return i;
    return -1;
  };
  const history = newest('human');
  // Not for Bedrock: Converse takes no cachePoint inside a tool result.
  const turn = kind === 'explicit-marker' ? newest('tool') : -1;
  const mark = (message: BaseMessage): BaseMessage => {
    const parts: Array<Record<string, unknown>> =
      typeof message.content === 'string' ? [{ type: 'text', text: message.content }] : (message.content as Array<Record<string, unknown>>).map(part => ({ ...part }));
    if (parts.length === 0) return message;
    if (kind === 'explicit-marker') parts[parts.length - 1] = { ...parts[parts.length - 1], cache_control: { type: 'ephemeral' } };
    else parts.push({ cachePoint: { type: 'default' } });
    const content = parts as unknown as HumanMessage['content'];
    if (message._getType() === 'tool') return new ToolMessage({ content, tool_call_id: (message as ToolMessage).tool_call_id });
    return message._getType() === 'system' ? new SystemMessage({ content }) : new HumanMessage({ content });
  };
  // By type name: an adapter can bring its own copy of the message classes, so instanceof is not reliable here.
  return messages.map((message, i) => ((i === 0 && message._getType() === 'system') || i === history || i === turn ? mark(message) : message));
}

/** Models that refused a request because of its cache markers, for this worker's lifetime. */
export const MARKER_REFUSED_MODELS = new Set<string>();

export type ToolMode = Pick<LlmCapabilities, 'nativeTools' | 'forceToolChoice'> &
  Partial<Pick<LlmCapabilities, 'callTimeoutMs' | 'hedge' | 'endpoints' | 'promptCache' | 'minCacheTokens' | 'rateLimitSignals' | 'provider'>>;

export interface BaseAgentOptions {
  chatLLM: BaseChatModel;
  /** The same model set to think longer, for the calls made while `thinkHarder` is on. */
  deepLLM?: BaseChatModel;
  context: AgentContext;
  prompt: BasePrompt;
  /** From the capability table; defaults to native, forced tool calling. */
  toolMode?: ToolMode;
  /** The backup model: takes over this agent for the rest of the task once its own model is down or keeps refusing. */
  fallback?: BackupModel;
}

export interface BackupModel {
  chatLLM: BaseChatModel;
  toolMode?: ToolMode;
  /** Not chosen by the user but the next model at the same service: no help when the service itself is out of reach. */
  sameService?: boolean;
}

/**
 * Models that just failed on their own side, and until when to leave them alone: the planner, the navigator, the parts of
 * a split run and the next task would each spend half a minute finding out what one of them already knows.
 */
const unwellUntil = new Map<string, number>();
export const UNWELL_MS = 5 * 60_000;
export const isUnwell = (model: string): boolean => (unwellUntil.get(model) ?? 0) > Date.now();
export const markUnwell = (model: string): void => void unwellUntil.set(model, Date.now() + UNWELL_MS);
/** Forgets which models failed (tests). */
export const resetUnwell = (): void => unwellUntil.clear();
export const nameOfModel = (chatLLM: BaseChatModel): string => {
  const model = chatLLM as unknown as Record<string, unknown>;
  return String(model.modelName ?? model.model_name ?? model.model ?? 'Unknown');
};

/**
 * Whether a call that has already spent its own retries should move to the backup model: the provider kept refusing (rate
 * limit), could not be reached, or kept failing on its side (timeouts, 5xx). A bad key, a bad request, a billing stop or a
 * cancel would fail the same way on any model the user's settings name, or are the user's to fix, so they end the task.
 */
export function shouldUseFallback(error: unknown, sameService = false): boolean {
  if (sameService && isNetworkError(error)) return false;
  // A retired model is the clearest case for the backup: the main one will never answer again.
  return isRateLimitError(error) || isNetworkError(error) || isTransientLLMError(error) || isModelNotFoundError(error);
}
export interface ExtraAgentOptions {
  id?: string;
  callOptions?: CallOptions;
}

/**
 * Base class for all agents
 * @param M - The type of the result field of the agent output
 */
export abstract class BaseAgent<M = unknown> {
  protected id: string;
  protected chatLLM: BaseChatModel;
  protected prompt: BasePrompt;
  protected context: AgentContext;
  protected modelName: string;
  protected toolMode: ToolMode;
  protected callOptions?: CallOptions;
  private fallback?: BackupModel;
  private deepLLM?: BaseChatModel;
  /** On for a call made in trouble (a plan sent back, a stall): thinking longer there costs little and pays most. */
  thinkHarder = false;
  /** Set while a call is retried without cache markers. */
  private cacheMarkersOff = false;

  private marksCache(): boolean {
    return (
      !this.cacheMarkersOff &&
      !MARKER_REFUSED_MODELS.has(this.modelName) &&
      (this.toolMode.promptCache === 'explicit-marker' || this.toolMode.promptCache === 'cache-point')
    );
  }

  constructor(options: BaseAgentOptions, extraOptions?: Partial<ExtraAgentOptions>) {
    this.chatLLM = options.chatLLM;
    this.prompt = options.prompt;
    this.context = options.context;
    this.toolMode = options.toolMode ?? { nativeTools: true, forceToolChoice: true };
    this.id = extraOptions?.id || 'agent';
    this.fallback = options.fallback;
    this.deepLLM = options.deepLLM;
    this.callOptions = { ...extraOptions?.callOptions, ...promptCacheOptions(this.toolMode, this.context.taskId, this.id) };
    this.modelName = nameOfModel(this.chatLLM);
  }

  /** Moves this agent to its backup model for the rest of the task, and says so in the task's progress. */
  private takeBackup(backup: BackupModel, error?: unknown): void {
    const from = this.modelName;
    this.chatLLM = backup.chatLLM;
    this.deepLLM = undefined;
    this.toolMode = backup.toolMode ?? { nativeTools: true, forceToolChoice: true };
    this.modelName = nameOfModel(this.chatLLM);
    this.callOptions = { ...this.callOptions, ...promptCacheOptions(this.toolMode, this.context.taskId, this.id) };
    this.fallback = undefined;
    record({ level: 'warning', kind: 'llm', component: this.id, msg: `switching to the backup model for the rest of the task`, data: { from, to: this.modelName, error } });
    if (!this.context.toldOfBackup) {
      this.context.toldOfBackup = true;
      void this.context.emitEvent(Actors.NAVIGATOR, ExecutionState.ACT_START, t('exec_model_backup', [from, this.modelName]));
    }
  }

  public getChatLLM(): BaseChatModel {
    return this.chatLLM;
  }

  /** One validated round of tool calls. A provider that rejects the tools payload moves this agent to the prompt fallback. */
  protected async invokeWithTools(
    messages: BaseMessage[],
    tools: ToolDefinition[],
    validators: Record<string, z.AnyZodObject>,
  ): Promise<{ message: AIMessage; calls: ToolCallRequest[]; attempts: number }> {
    if (this.fallback && isUnwell(this.modelName)) this.takeBackup(this.fallback);
    const run = () => {
      const deep = this.thinkHarder ? this.deepLLM : undefined;
      return invokeTools({
        // The same model at its usual effort stands behind a deep call, so one that runs out its time is not asked twice.
        hasBackup: !!deep || !!this.fallback,
        deep: !!deep,
        chatModel: deep ?? this.chatLLM,
        messages: this.marksCache() ? markCachePrefix(messages, this.toolMode.promptCache) : messages,
        tools,
        validators,
        native: this.toolMode.nativeTools && typeof this.chatLLM.bindTools === 'function',
        forceToolChoice: this.toolMode.forceToolChoice,
        timeoutMs: deep ? Math.max(this.toolMode.callTimeoutMs ?? 0, 90_000) : this.toolMode.callTimeoutMs,
        // Slower on purpose: its time says nothing about a stuck call, so no duplicate is sent.
        hedge: deep ? 'off' : this.toolMode.hedge,
        endpoints: this.toolMode.endpoints,
        component: this.id,
        model: this.modelName,
        provider: this.toolMode.provider,
        signal: this.context.controller.signal,
        callbacks: this.context.traceCallbacks,
        callOptions: this.callOptions,
        onUsage: usage => this.context.messageManager.recordTokenUsage(usage.inputTokens, usage.outputTokens, usage.cacheReadTokens),
      });
    };
    try {
      return this.recordSession(messages, await run());
    } catch (caught) {
      let error = caught;
      // Thinking longer is an extra: a service that refuses the setting or is too slow with it gets the usual call, and the
      // model is not called unwell for it.
      if (this.thinkHarder && this.deepLLM && !this.context.controller.signal.aborted && (isBadRequestError(error) || isOverloadError(error) || /timed out/i.test(String(error)))) {
        this.deepLLM = undefined;
        try {
          return this.recordSession(messages, await run());
        } catch (usualError) {
          error = usualError;
        }
      }
      // Which models take cache markers is learned, not listed: a request with markers that is refused as malformed goes
      // once more without them. If that one succeeds the markers were the problem, and this model gets none for the rest
      // of the session; if it fails too, its error is the real one, nothing is remembered, and it is handled as before.
      if (this.marksCache() && isBadRequestError(error)) {
        this.cacheMarkersOff = true;
        try {
          const result = this.recordSession(messages, await run());
          MARKER_REFUSED_MODELS.add(this.modelName);
          record({ level: 'warning', kind: 'llm', component: this.id, msg: 'model refused cache markers; calling it without them', data: { model: this.modelName, error } });
          return result;
        } catch (retryError) {
          // Not the markers: the other recoveries below (backup model, prompt-rendered tools) get the real error.
          this.cacheMarkersOff = false;
          error = retryError;
        }
      }
      if (this.fallback && !this.context.controller.signal.aborted && shouldUseFallback(error, this.fallback.sameService)) {
        markUnwell(this.modelName);
        this.takeBackup(this.fallback, error);
        return this.invokeWithTools(messages, tools, validators);
      }
      if (!this.toolMode.nativeTools || !isToolsUnsupportedError(error)) throw error;
      record({
        level: 'warning',
        kind: 'llm',
        component: this.id,
        msg: 'provider rejected tools; using prompt-rendered tools for this task',
        data: { model: this.modelName, error },
      });
      // Spread, not replace: `callTimeoutMs`, `hedge`, `promptCache`, `minCacheTokens`, `endpoints` and
      // `rateLimitSignals` all live here. Replacing the object dropped them, so a local model that needs 90 s got
      // the 25 s default and was hedged into its own single-slot queue — only on the providers that take this path.
      this.toolMode = { ...this.toolMode, nativeTools: false, forceToolChoice: false };
      return this.recordSession(messages, await run());
    }
  }

  /**
   * With captureSessions on, one `session` trace per model call: the last message as sent (header and page state; image
   * parts counted, not stored) and the validated tool calls with their full arguments (memory, typed text). The trace
   * sink redacts registered secrets and keys named like credentials.
   */
  private recordSession<T extends { calls: ToolCallRequest[] }>(messages: BaseMessage[], result: T): T {
    if (!this.context.options?.captureSessions) return result;
    const content = messages.at(-1)?.content;
    const parts = Array.isArray(content) ? (content as Array<{ type?: string; text?: string }>) : [];
    record({
      level: 'info',
      kind: 'session',
      component: this.id,
      msg: `model call: ${result.calls.map(call => call.name).join(', ')}`,
      data: {
        model: this.modelName,
        messages: messages.length,
        state: typeof content === 'string' ? content : parts.filter(part => part.type === 'text').map(part => part.text ?? '').join('\n'),
        images: parts.filter(part => part.type === 'image_url').length,
        calls: result.calls.map(call => ({ name: call.name, args: call.args })),
      },
    });
    return result;
  }

  abstract execute(state: HumanMessage): Promise<AgentOutput<M>>;
}

// ── Provider-neutral LLM calls ───────────────────────────────────────────────
// Everything below consumes LangChain's normalized AIMessage (tool_calls, usage_metadata,
// response_metadata), so it behaves the same for every chat model adapter.

/** Limit for each attempt without a per-model limit: a response this slow is usually a one-off, so the retry starts fresh. */
export const LLM_CALL_TIMEOUTS_MS = [25_000, 37_500];
/**
 * What this worker has seen each model take, newest last. The window follows a model that speeds up or slows down, and
 * it is what the call limit and the hedge point are set from: a fixed 25 s limit abandons a model whose p99 is 40 s and
 * waits 25 s for one whose p99 is 6 s (timeouts cost 18.2 s a task in run r3).
 */
const LATENCY_WINDOW = 64;
/** Below this many samples the capability's own numbers are used: a handful of calls says nothing about a tail. */
const MIN_LATENCY_SAMPLES = 8;
/** No call is abandoned sooner than this, however fast the model has been. */
export const MIN_CALL_TIMEOUT_MS = 10_000;
/** No duplicate is sent sooner than this, however fast the model has been. */
export const MIN_HEDGE_AFTER_MS = 3_000;
/** The earliest a duplicate of a large prompt (a full page state) is sent. */
export const LARGE_MIN_HEDGE_AFTER_MS = 8_000;
const latencies = new Map<string, number[]>();

/** A prompt's size class for latency: small (checks, short packets) or large (full page states). */
export function promptSize(messages: BaseMessage[]): 'small' | 'large' {
  let chars = 0;
  for (const message of messages) chars += typeof message.content === 'string' ? message.content.length : JSON.stringify(message.content).length;
  return chars < 8_000 ? 'small' : 'large';
}

/** Remembers how long one call took, for the model's own limits. */
export function recordCallLatency(model: string, ms: number): void {
  const samples = latencies.get(model) ?? [];
  samples.push(ms);
  if (samples.length > LATENCY_WINDOW) samples.shift();
  latencies.set(model, samples);
}

/** The model's observed quantile in ms, or null while too little has been seen to know it. */
export function callLatencyQuantile(model: string, quantile: number): number | null {
  const samples = latencies.get(model);
  if (!samples || samples.length < MIN_LATENCY_SAMPLES) return null;
  const sorted = [...samples].sort((a, b) => a - b);
  return sorted[Math.min(sorted.length - 1, Math.ceil(quantile * sorted.length) - 1)];
}

/**
 * When to send a duplicate of a call still running: the size class's p95. A duplicate of a large prompt bills the whole
 * prompt again (aborted duplicates were 5-10% of input tokens, up to 22% on the planner), so a large call waits for twice
 * its median as well: a tail of a few seconds is cheaper than a second full call.
 */
export function hedgeDelayMs(latencyKey: string): number {
  const p95 = callLatencyQuantile(latencyKey, 0.95) ?? HEDGE_AFTER_MS;
  const median = callLatencyQuantile(latencyKey, 0.5);
  const large = latencyKey.endsWith('|large');
  if (!large) return Math.max(MIN_HEDGE_AFTER_MS, p95);
  // Live suites still sent a duplicate on 5-8% of calls, each billing a whole page again: a large call gets 8 s at least.
  return Math.max(LARGE_MIN_HEDGE_AFTER_MS, p95, median === null ? 0 : 2 * median);
}

/** Forgets every model's history; tests and a new worker start clean. */
export function resetCallLatencies(): void {
  latencies.clear();
}

// ── Pacing: how fast this worker may start calls ─────────────────────────────
/**
 * A rate this worker keeps to per (provider endpoint, model), learned from refusals: our own first-attempt 429 rate
 * rose from 0.09-0.13 to 0.29 as our request rate went from under 4 to 12 or more fresh requests a minute, so the
 * burst is partly self-inflicted. Nothing is paced until the provider refuses once (a local server never does), and
 * from then on it is additive increase on every accepted call, halving on every refusal — AIMD, with the 429 as the
 * only loss signal. A provider that sends its own limit in a header is believed over the estimate.
 */
const PACE_WINDOW_MS = 60_000;
const PACE_MIN_PER_MINUTE = 4;
const PACE_MAX_PER_MINUTE = 240;
/** Longest a call is held back for pacing: this smooths a burst, it never parks a task for a minute. */
export const PACE_MAX_HOLD_MS = 15_000;

interface Pace {
  /** Starts allowed per minute, or null while this endpoint has never refused a call. */
  limit: number | null;
  /** When calls were started, within the window. */
  starts: number[];
}
const paces = new Map<string, Pace>();

/** One pace per provider endpoint and model: a limit is a property of the queue behind them, not of the caller. */
export function paceKey(model: string | undefined, endpoint?: string): string {
  return `${endpoint ?? ''}|${model ?? 'default'}`;
}

function paceFor(key: string, now: number): Pace {
  const pace = paces.get(key) ?? { limit: null, starts: [] };
  pace.starts = pace.starts.filter(at => now - at < PACE_WINDOW_MS);
  paces.set(key, pace);
  return pace;
}

/** How long to hold a call back so this worker stays under the rate the provider last refused; 0 to start now. */
export function startDelayMs(key: string, now: number = Date.now()): number {
  const pace = paceFor(key, now);
  if (pace.limit === null || pace.starts.length < pace.limit) return 0;
  const oldestThatCounts = pace.starts[pace.starts.length - pace.limit];
  return Math.min(PACE_MAX_HOLD_MS, Math.max(0, oldestThatCounts + PACE_WINDOW_MS - now));
}

export function noteCallStarted(key: string, now: number = Date.now()): void {
  paceFor(key, now).starts.push(now);
}

/** A call the provider accepted: allow one more a minute, up to the ceiling. */
export function noteCallAccepted(key: string, now: number = Date.now()): void {
  const pace = paceFor(key, now);
  if (pace.limit !== null) pace.limit = Math.min(PACE_MAX_PER_MINUTE, pace.limit + 1);
}

/** A refusal: take the provider's own limit when it sent one, otherwise halve the rate we were running at. */
export function noteCallRefused(key: string, allowedPerMinute: number | null = null, now: number = Date.now()): void {
  const pace = paceFor(key, now);
  const halved = Math.floor((pace.limit ?? pace.starts.length) / 2);
  pace.limit = Math.min(PACE_MAX_PER_MINUTE, Math.max(PACE_MIN_PER_MINUTE, allowedPerMinute ?? halved));
}

/** Forgets every pace; tests and a new worker start unthrottled. */
export function resetPacing(): void {
  paces.clear();
}
/**
 * A call still running after this long gets a duplicate request, and the first answer wins. Provider latency has a
 * long tail unrelated to the request (flash: median 2-3 s, yet some calls take 25-36 s for 70 output tokens), and a
 * second request usually escapes it. Roughly the p95 of successful calls, so few calls are duplicated.
 */
export const HEDGE_AFTER_MS = 10_000;
const SUPERSEDED = 'superseded by a faster duplicate request';
/**
 * Longest total wait for one call across rate-limit retries; after that the error goes up and the task pauses, saved.
 * A per-minute quota recovers in 20-60 s (run A: 38 of 63 rate-limited calls needed three or four retries, up to
 * about a minute), so a shorter budget paused long unattended tasks that would have gone on (B5).
 */
export const RATE_LIMIT_BUDGET_MS = 180_000;
/** When a model may be called again after a rate limit, shared by every caller in this worker (planner, navigator, checks). */
const cooldownUntil = new Map<string, number>();
/**
 * No duplicate of a slow call for this long after the model's last rate limit: against a spent quota the duplicate only
 * adds a request that is refused too (mind2web run: 670 duplicates among 6,624 rate limits, 44% of task time waiting).
 */
export const NO_HEDGE_AFTER_RATE_LIMIT_MS = 60_000;
const rateLimitedAt = new Map<string, number>();

/**
 * The response headers an error carries, however the adapter wrapped them (a `Headers` object, a plain object, on the
 * error, its response or its cause). Lower-cased, so a caller reads one spelling.
 */
export function errorHeaders(error: unknown): Record<string, string> {
  const source = error as { headers?: unknown; response?: { headers?: unknown }; cause?: { headers?: unknown } } | null;
  for (const raw of [source?.headers, source?.response?.headers, source?.cause?.headers]) {
    if (!raw || typeof raw !== 'object') continue;
    const headers: Record<string, string> = {};
    if (typeof (raw as Headers).forEach === 'function' && typeof (raw as Headers).get === 'function') {
      (raw as Headers).forEach((value, key) => {
        headers[key.toLowerCase()] = String(value);
      });
    } else {
      for (const [key, value] of Object.entries(raw as Record<string, unknown>)) headers[key.toLowerCase()] = String(value);
    }
    if (Object.keys(headers).length > 0) return headers;
  }
  return {};
}

/**
 * A wait the provider asked for, from the error object first: OpenAI and Anthropic send `retry-after` as a header and
 * only the header is authoritative, while Gemini puts a `retryDelay` in the body and Vertex sends nothing at all.
 * Falls back to the message text, which is where these values landed before adapters passed the headers through.
 */
export function retryDelayHint(error: unknown): number | null {
  const header = errorHeaders(error)['retry-after'];
  if (header !== undefined) {
    const seconds = Number(header);
    if (Number.isFinite(seconds) && seconds >= 0) return Math.round(seconds * 1000);
    // HTTP-date form: what matters is how long from now.
    const at = Date.parse(header);
    if (!Number.isNaN(at)) return Math.max(0, at - Date.now());
  }
  const text = error instanceof Error ? `${error.message} ${JSON.stringify((error as { cause?: unknown }).cause ?? '')}` : String(error);
  const google = /retryDelay\\?"?\s*:\s*\\?"(\d+(?:\.\d+)?)s/.exec(text);
  if (google) return Math.round(Number(google[1]) * 1000);
  const inText = /retry-after\\?"?\s*[:=]\s*\\?"?(\d+)/i.exec(text);
  return inText ? Number(inText[1]) * 1000 : null;
}

/** The request rate this provider says it allows, per minute, when it sends one; null when it does not. */
export function rateLimitHint(error: unknown): number | null {
  const headers = errorHeaders(error);
  for (const name of ['x-ratelimit-limit-requests', 'anthropic-ratelimit-requests-limit', 'ratelimit-limit']) {
    const value = Number(headers[name]);
    if (Number.isFinite(value) && value > 0) return value;
  }
  return null;
}

/** With a backup model ready, a rate-limited model is waited for this long in all before the backup answers. */
export const BACKUP_AFTER_RATE_LIMIT_MS = 15_000;

/** However soon a provider says to retry, a rate-limited call waits this long first. */
export const MIN_RATE_LIMIT_DELAY_MS = 1_000;

/**
 * The wait before rate-limit retry `attempt` (0-based): the provider's hint, else exponential backoff with **full**
 * jitter, `rand(0, ceiling)`. AWS measured every jittered variant against 100 contending clients: full jitter finished
 * first, and equal jitter — half the ceiling plus a random half, which this was — was "significantly slower".
 */
export function rateLimitDelayMs(error: unknown, attempt: number, random: () => number = Math.random): number {
  const hint = retryDelayHint(error);
  // A hint of zero is a provider saying "immediately", which spends the whole rate-limit budget in a tight loop of
  // round trips and never recovers. Wait at least a second however eager the hint.
  if (hint !== null) return Math.min(Math.max(hint, MIN_RATE_LIMIT_DELAY_MS), 30_000);
  const ceiling = Math.min(30_000, 2_000 * 3 ** attempt);
  return Math.round(random() * ceiling);
}
const DEFAULT_MAX_REASKS = 2;

export interface ToolCallRequest {
  id: string;
  name: string;
  args: Record<string, unknown>;
}

export interface LLMUsage {
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens: number;
  reasoningTokens: number;
}

export interface InvokeLLMOptions {
  component: string;
  model?: string;
  signal?: AbortSignal;
  callbacks?: CallOptions['callbacks'];
  callOptions?: CallOptions;
  timeoutMs?: number;
  onUsage?: (usage: LLMUsage) => void;
  /** Fixed waits before each retry of a rate-limited call (tests); by default the provider's hint or jittered backoff. */
  rateLimitDelaysMs?: number[];
  /** When to send a duplicate of a slow call (defaults to the model's observed p95); 0 never duplicates. */
  hedgeAfterMs?: number;
  /** Where this call's latency is recorded and read: the model and the prompt's size class. Set by invokeLLM. */
  latencyKey?: string;
  /** From the capability table: `off` for a provider that serves one request at a time, where a duplicate only waits. */
  hedge?: 'off' | 'auto';
  /** The endpoints this model is served from, the one in use first; with a second one, a failed call retries there. */
  endpoints?: string[];
  /** The same model on another endpoint; without it there is nowhere to fail over to. */
  withEndpoint?: (endpoint: string) => InvokableModel | null;
  /**
   * Another model is ready to answer: one short retry of an overloaded model, and none of a call that ran out its time
   * (its duplicate had not answered either). Without it a new user on a busy model waited over a minute per call.
   */
  hasBackup?: boolean;
  /** Asked to think longer: its time is not measured against the usual calls, nor theirs against it. */
  deep?: boolean;
  /** Which provider serves this model, for the trace: a run must say what it ran on, not only which model. */
  provider?: string;
}

export interface InvokeToolsOptions extends InvokeLLMOptions {
  chatModel: BaseChatModel;
  messages: BaseMessage[];
  tools: ToolDefinition[];
  validators: Record<string, z.AnyZodObject>;
  /** Use native tool calling (bindTools); otherwise tools are rendered into the prompt and parsed from text. */
  native: boolean;
  /** Force the model to call a tool (LangChain tool_choice "any"). Ignored in fallback mode. */
  forceToolChoice?: boolean;
  maxReasks?: number;
}

interface InvokableModel {
  invoke(messages: BaseMessage[], options?: CallOptions): Promise<unknown>;
}

/** Reads the finish reason under any provider's key name. */
export function readFinish(meta: Record<string, unknown> | undefined): {
  reason: string;
  truncated: boolean;
  malformed: boolean;
} {
  const m = meta ?? {};
  const reason = String(m.finish_reason ?? m.finishReason ?? m.stop_reason ?? m.stopReason ?? m.done_reason ?? '');
  return {
    reason,
    truncated: /^(length|max_tokens)$/i.test(reason),
    malformed: /MALFORMED_FUNCTION_CALL/i.test(reason),
  };
}

/**
 * Token counts that mean the same on every provider: input includes the cached part, and cacheReadTokens is the part
 * read from the cache. Anthropic and Bedrock report input without the cached and newly cached tokens; Bedrock, DeepSeek,
 * Groq, Cerebras and xAI report cache reads only in the raw usage, which LangChain does not map.
 */
export function readUsage(message: AIMessage): LLMUsage | null {
  const usage = message.usage_metadata as
    | {
        input_tokens?: number;
        output_tokens?: number;
        input_token_details?: { cache_read?: number; cache_creation?: number };
        output_token_details?: { reasoning?: number };
      }
    | undefined;
  if (!usage) return null;
  const raw = ((message.response_metadata as Record<string, unknown> | undefined)?.usage ?? {}) as Record<string, unknown>;
  const num = (value: unknown) => (typeof value === 'number' && Number.isFinite(value) ? value : 0);
  const details = usage.input_token_details;
  let input = usage.input_tokens ?? 0;
  let cacheRead = details?.cache_read ?? 0;
  if (details && details.cache_creation !== undefined) {
    // Anthropic: input_tokens counts only what came after the last cache breakpoint.
    input += num(details.cache_read) + num(details.cache_creation);
  } else if (raw.cacheReadInputTokens !== undefined || raw.cacheWriteInputTokens !== undefined) {
    // Bedrock Converse: the same split, reported only in the raw usage.
    cacheRead = num(raw.cacheReadInputTokens);
    input += cacheRead + num(raw.cacheWriteInputTokens);
  } else if (cacheRead === 0) {
    const promptDetails = raw.prompt_tokens_details as Record<string, unknown> | undefined;
    cacheRead = num(raw.prompt_cache_hit_tokens) || num(promptDetails?.cached_tokens);
  }
  return {
    inputTokens: input,
    outputTokens: usage.output_tokens ?? 0,
    cacheReadTokens: cacheRead,
    reasoningTokens: usage.output_token_details?.reasoning ?? 0,
  };
}

export function formatIssues(issues: z.ZodIssue[]): string {
  return issues.map(issue => `${issue.path.join('.') || '(root)'}: ${issue.message}`).join('; ');
}

/** A provider or OpenAI-compatible server that rejected the tools/tool_choice payload itself. */
export function isToolsUnsupportedError(error: unknown): boolean {
  const message = error instanceof Error ? error.message : String(error ?? '');
  return isBadRequestError(error) && /tool|function/i.test(message);
}

/** The shape a model without native tool calling must reply in. Short, and kept last in the prompt (see withRenderedTools). */
const TOOL_REPLY_FORMAT = [
  'Respond with ONLY a JSON object of this exact shape and nothing else:',
  '{"tool_calls":[{"name":"<tool name>","args":{...}}]}',
].join('\n');

/** Every tool with the JSON Schema of its arguments. The same bytes on every call of a task. */
function renderToolSchemas(tools: ToolDefinition[]): string {
  return [
    'Available tools, with JSON Schema for args:',
    JSON.stringify(
      tools.map(tool => ({ name: tool.function.name, description: tool.function.description, args: tool.function.parameters })),
    ),
  ].join('\n');
}

/** Instruction used when the model cannot call tools natively. */
export function renderToolsForPrompt(tools: ToolDefinition[]): string {
  return [TOOL_REPLY_FORMAT, renderToolSchemas(tools)].join('\n');
}

/**
 * The messages for a model that cannot call tools natively, with the tools rendered into the prompt.
 *
 * The schemas used to be appended after everything else: roughly 2,800 tokens of the most stable content in the packet,
 * placed after the page state, which changes every step. Every provider's prompt cache matches a prefix, so that put the
 * bytes that never change in the one position where they could never be cached. They ride at the end of the system
 * message now, ahead of everything volatile.
 *
 * The reply format stays last, as a short reminder. Models that need this path are the small and local ones, and they
 * follow a format instruction better when it is the last thing they read; only the large, unchanging part moved.
 */
export function withRenderedTools(messages: BaseMessage[], tools: ToolDefinition[]): BaseMessage[] {
  const schemas = renderToolSchemas(tools);
  const [first, ...rest] = messages;
  const prefixed =
    first instanceof SystemMessage
      ? [new SystemMessage(`${String(first.content)}\n\n${schemas}`), ...rest]
      : [new SystemMessage(schemas), ...messages];
  return [...prefixed, new HumanMessage(`${TOOL_REPLY_FORMAT}\nThe tools, with the schema of each one's args, are listed in the system message.`)];
}

/** Tool calls from a reply: native tool_calls, or JSON parsed from the text in fallback mode. */
export function collectCalls(
  message: AIMessage,
  native: boolean,
): { calls: ToolCallRequest[]; parseErrors: Array<{ id: string; name: string; error: string }> } {
  if (native) {
    return {
      calls: (message.tool_calls ?? []).map((call, i) => ({
        id: call.id ?? `call_${i}`,
        name: call.name,
        args: (call.args ?? {}) as Record<string, unknown>,
      })),
      parseErrors: (message.invalid_tool_calls ?? []).map((call, i) => ({
        id: call.id ?? `invalid_${i}`,
        name: call.name ?? 'unknown',
        error: `arguments are not valid JSON (${call.error ?? 'parse error'})`,
      })),
    };
  }
  const text = removeThinkTags(message.text ?? '');
  if (!text.trim()) return { calls: [], parseErrors: [] };
  try {
    const json = extractJsonFromModelOutput(text);
    const raw = Array.isArray(json.tool_calls) ? json.tool_calls : 'name' in json ? [json] : [];
    const calls = raw
      .filter((c): c is { name: string; args?: unknown } => !!c && typeof c === 'object' && typeof c.name === 'string')
      .map((c, i) => ({
        id: `fb_${i}`,
        name: c.name,
        args: c.args && typeof c.args === 'object' ? (c.args as Record<string, unknown>) : {},
      }));
    return { calls, parseErrors: [] };
  } catch (error) {
    return {
      calls: [],
      parseErrors: [
        { id: 'fb_0', name: 'unknown', error: `reply is not valid JSON (${error instanceof Error ? error.message : String(error)})` },
      ],
    };
  }
}

/** Fallback transcripts carry no tool roles and never two same-role messages in a row (DeepSeek R1 rejects both). */
function asPlainTranscript(messages: BaseMessage[]): BaseMessage[] {
  const plain = convertMessagesForNonFunctionCallingModels(messages);
  return mergeSuccessiveMessages(mergeSuccessiveMessages(plain, HumanMessage), AIMessage);
}

function waitUnlessAborted(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(new Error('Aborted'));
      return;
    }
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    function onAbort() {
      clearTimeout(timer);
      reject(new Error('Aborted'));
    }
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

/** A failure worth one immediate retry: a timeout, a 5xx or an interrupted connection. */
export function isTransientLLMError(error: unknown): boolean {
  const text = error instanceof Error ? `${error.name} ${error.message}` : String(error);
  return /timed out|\b(500|502|503|504)\b|UNAVAILABLE|\bINTERNAL\b|ECONNRESET|ETIMEDOUT|fetch failed|network ?error|socket hang up/i.test(text);
}

/**
 * A provider that answers "overloaded" (503, 529, UNAVAILABLE, "high demand"): a burst that clears on its own within
 * seconds. Not a timeout, 500, 502 or 504, which keep the single immediate retry.
 */
export function isOverloadError(error: unknown): boolean {
  const text = error instanceof Error ? `${error.name} ${error.message}` : String(error);
  return /\b(503|529)\b|UNAVAILABLE|overloaded|high demand/i.test(text);
}

/** Waits before the retries of an overloaded provider, longest last; tests set them short. */
export const LLM_RETRY_DELAYS = {
  overloadMs: [1_000, 3_000, 8_000],
  /** Waits before asking again a model that let both attempts time out: a slow spell lasts minutes, not seconds. */
  timeoutMs: [15_000, 45_000],
};

/** The single path for every LLM request: timeout, abort, retries, trace record and usage accounting. */
export async function invokeLLM(
  model: InvokableModel,
  messages: BaseMessage[],
  options: InvokeLLMOptions,
): Promise<AIMessage> {
  // A screenshot makes a call slower: V1's image call timed out four times at the text-only limits.
  const withImage = messages.some(message => Array.isArray(message.content) && message.content.some(part => (part as { type?: string }).type === 'image_url'));
  const scale = withImage ? 2 : 1;
  const cooldownKey = options.model ?? 'default';
  // Latency is learned per model and prompt size: one pool let quick 600-character checks set the p95 that 40k-character
  // plans were hedged at, so a third of the large calls were sent twice (live, gemini-3.8-flash, duplicates at 4.6 s).
  const latencyKey = `${cooldownKey}|${promptSize(messages)}${options.deep ? '|deep' : ''}`;
  // The capability's limit is the ceiling; what this model is measured to need sets the limit under it.
  const ceiling = options.timeoutMs ?? LLM_CALL_TIMEOUTS_MS[0];
  const p99 = options.deep ? null : callLatencyQuantile(latencyKey, 0.99);
  const limit = p99 === null ? ceiling : Math.min(ceiling, Math.max(MIN_CALL_TIMEOUT_MS, Math.round(1.5 * p99)));
  // The retry after a timeout gets at least the provider's whole allowance: the measured limit predicts a normal call,
  // and one that just timed out is not one (V1 failed on three timeouts at 10 s and 15 s under a 25 s ceiling).
  const timeouts = [limit, Math.max(Math.round(limit * 1.5), ceiling)].map(ms => ms * scale);
  // A duplicate at the model's own p95 rather than a fixed 10 s, and none at all where a duplicate would only queue.
  const hedgeAfterMs =
    options.hedge === 'off'
      ? 0
      : (options.hedgeAfterMs ?? hedgeDelayMs(latencyKey)) * scale;
  options = { ...options, hedgeAfterMs, latencyKey };
  let rateLimitRetries = 0;
  let rateLimitWaitedMs = 0;
  let transientRetries = 0;
  let overloadRetries = 0;
  let timeoutWaits = 0;
  // With more than one endpoint to serve this model, a refused or timed-out call is retried on the next one instead of
  // the one that just failed: same-endpoint retries failed 71-73% of the time, and timeouts cluster by region and hour.
  const endpoints = options.endpoints ?? [];
  let endpoint = 0;
  let attemptModel = model;
  const moveToNextEndpoint = (): boolean => {
    if (endpoints.length < 2 || !options.withEndpoint) return false;
    endpoint = (endpoint + 1) % endpoints.length;
    const next = options.withEndpoint(endpoints[endpoint]);
    if (!next) return false;
    attemptModel = next;
    record({
      level: 'warning',
      kind: 'llm',
      component: options.component,
      msg: `retrying on ${endpoints[endpoint]}`,
      data: { model: options.model, endpoint: endpoints[endpoint] },
    });
    return true;
  };
  for (;;) {
    // Another call to this model was just rate limited: wait it out instead of spending a request on another 429.
    const cooling = (cooldownUntil.get(cooldownKey) ?? 0) - Date.now();
    if (cooling > 0) await waitUnlessAborted(cooling, options.signal);
    // Keep under the rate this endpoint last refused, so the request is not spent on a refusal and its backoff. Only
    // a first attempt is paced: a retry has already waited out the backoff the provider asked for.
    const pacing = paceKey(options.model, endpoints[endpoint]);
    const held = rateLimitRetries + transientRetries === 0 ? startDelayMs(pacing) : 0;
    if (held > 0) {
      record({
        level: 'info',
        kind: 'llm',
        component: options.component,
        msg: `pacing; waiting ${(held / 1000).toFixed(1)}s before the next call`,
        data: { model: options.model, endpoint: endpoints[endpoint] },
      });
      await waitUnlessAborted(held, options.signal);
    }
    noteCallStarted(pacing);
    try {
      const reply = await invokeHedged(attemptModel, messages, { ...options, timeoutMs: timeouts[transientRetries] });
      noteCallAccepted(pacing);
      return reply;
    } catch (error) {
      if (options.signal?.aborted) throw error;
      if (isRateLimitError(error)) noteCallRefused(pacing, rateLimitHint(error));
      // A lost connection waits like a rate limit: an outage of a minute or two should not end the task (run C).
      const offline = isNetworkError(error);
      if (isRateLimitError(error) || offline) {
        const fixed = options.rateLimitDelaysMs;
        const delay = fixed ? fixed[rateLimitRetries] : rateLimitDelayMs(error, rateLimitRetries);
        if (delay === undefined || (!fixed && rateLimitWaitedMs + delay > RATE_LIMIT_BUDGET_MS)) throw error;
        // Limits are often counted per model (a free Gemini key's are): with another model ready, a long wait is for nothing.
        if (options.hasBackup && !offline && rateLimitWaitedMs + delay > BACKUP_AFTER_RATE_LIMIT_MS) throw error;
        rateLimitRetries++;
        rateLimitWaitedMs += delay;
        cooldownUntil.set(cooldownKey, Math.max(cooldownUntil.get(cooldownKey) ?? 0, Date.now() + delay));
        if (!offline) rateLimitedAt.set(cooldownKey, Date.now());
        moveToNextEndpoint();
        record({
          level: 'warning',
          kind: 'llm',
          component: options.component,
          msg: `${offline ? 'provider unreachable' : 'rate limited'}; retrying in ${(delay / 1000).toFixed(1)}s`,
          data: { model: options.model, attempt: rateLimitRetries, hinted: retryDelayHint(error) !== null },
        });
        await waitUnlessAborted(delay, options.signal);
        continue;
      }
      // An overloaded provider gets a few spaced retries: one retry at once lands in the same burst (live, Gemini API:
      // 12 of 39 calls answered 503, in runs of five, and three tasks ended on it where another agent got through).
      if (isOverloadError(error) && overloadRetries < (options.hasBackup ? 1 : LLM_RETRY_DELAYS.overloadMs.length)) {
        const ceiling = options.rateLimitDelaysMs?.[overloadRetries] ?? LLM_RETRY_DELAYS.overloadMs[overloadRetries];
        const delay = Math.round(ceiling * (0.5 + Math.random() / 2));
        overloadRetries++;
        moveToNextEndpoint();
        record({
          level: 'warning',
          kind: 'llm',
          component: options.component,
          msg: `provider overloaded; retrying in ${(delay / 1000).toFixed(1)}s`,
          data: { model: options.model, attempt: overloadRetries },
        });
        await waitUnlessAborted(delay, options.signal);
        continue;
      }
      if (options.hasBackup && /timed out/i.test(String(error))) throw error;
      if (options.hasBackup && isOverloadError(error)) throw error;
      if (!isTransientLLMError(error)) throw error;
      if (transientRetries + 1 >= timeouts.length) {
        // Both attempts ran out of time. Live, the provider stalled for minutes; three steps failed on it within two
        // minutes and the task ended, with nothing wrong on the page.
        const delay = /timed out/i.test(String(error)) ? LLM_RETRY_DELAYS.timeoutMs[timeoutWaits++] : undefined;
        if (delay === undefined) throw error;
        moveToNextEndpoint();
        record({
          level: 'warning',
          kind: 'llm',
          component: options.component,
          msg: `model not answering; asking again in ${(delay / 1000).toFixed(1)}s`,
          data: { model: options.model, attempt: timeoutWaits },
        });
        await waitUnlessAborted(delay, options.signal);
        continue;
      }
      transientRetries++;
      moveToNextEndpoint();
      record({
        level: 'warning',
        kind: 'llm',
        component: options.component,
        msg: 'transient failure; retrying once',
        data: { model: options.model, error },
      });
    }
  }
}

/**
 * One call within its time limit, duplicated once if it is still running after hedgeAfterMs; the first answer wins and
 * the other request is cancelled. A call that fails before it is slow fails at once (a rate limit, a bad request).
 */
function invokeHedged(model: InvokableModel, messages: BaseMessage[], options: InvokeLLMOptions): Promise<AIMessage> {
  const timeoutMs = options.timeoutMs ?? LLM_CALL_TIMEOUTS_MS[0];
  const hedgeAfterMs = options.hedgeAfterMs ?? HEDGE_AFTER_MS;
  if (hedgeAfterMs <= 0 || hedgeAfterMs >= timeoutMs) return invokeOnce(model, messages, options);

  const controllers: AbortController[] = [];
  return new Promise<AIMessage>((resolve, reject) => {
    let running = 0;
    let finished = false;
    const finish = (settle: () => void) => {
      finished = true;
      clearTimeout(hedgeTimer);
      for (const controller of controllers) controller.abort(SUPERSEDED);
      settle();
    };
    const launch = (budgetMs: number) => {
      const controller = new AbortController();
      controllers.push(controller);
      const forward = () => controller.abort(options.signal?.reason);
      if (options.signal?.aborted) controller.abort(options.signal.reason);
      else options.signal?.addEventListener('abort', forward, { once: true });
      running++;
      invokeOnce(model, messages, { ...options, timeoutMs: budgetMs, signal: controller.signal })
        .then(
          reply => {
            if (!finished) finish(() => resolve(reply));
          },
          error => {
            if (isRateLimitError(error)) rateLimitedAt.set(options.model ?? 'default', Date.now());
            running--;
            if (!finished && running === 0) finish(() => reject(error));
          },
        )
        .finally(() => options.signal?.removeEventListener('abort', forward));
    };
    const hedgeTimer = setTimeout(() => {
      if (finished || Date.now() - (rateLimitedAt.get(options.model ?? 'default') ?? -Infinity) < NO_HEDGE_AFTER_RATE_LIMIT_MS) return;
      record({
        level: 'warning',
        kind: 'llm',
        component: options.component,
        msg: 'slow call; sending a duplicate request',
        data: { model: options.model, afterMs: hedgeAfterMs },
      });
      launch(timeoutMs);
    }, hedgeAfterMs);
    // The duplicate gets a whole limit and the first call as long as it: with only the time left, both were cut off seconds
    // before the answer, and paid for (live, five times in one task, at 16.6 s for a model that takes up to 22 s).
    launch(hedgeAfterMs + timeoutMs);
  });
}

async function invokeOnce(
  model: InvokableModel,
  messages: BaseMessage[],
  options: InvokeLLMOptions,
): Promise<AIMessage> {
  const startedAt = Date.now();
  const timeoutMs = options.timeoutMs ?? LLM_CALL_TIMEOUTS_MS[0];
  const promptChars = messages.reduce(
    (total, message) =>
      total + (typeof message.content === 'string' ? message.content.length : JSON.stringify(message.content).length),
    0,
  );
  const controller = new AbortController();
  let timedOut = false;
  const timer = setTimeout(() => {
    timedOut = true;
    controller.abort();
  }, timeoutMs);
  const forwardAbort = () => controller.abort();
  if (options.signal?.aborted) controller.abort();
  else options.signal?.addEventListener('abort', forwardAbort, { once: true });

  try {
    // Raced, not only signalled: a client that ignores the signal (Ollama's looks at it only between chunks) kept a stalled
    // call going past its time limit and past Stop.
    const aborted = new Promise<never>((_, reject) => {
      const stop = () => reject(new DOMException('Aborted', 'AbortError'));
      if (controller.signal.aborted) stop();
      else controller.signal.addEventListener('abort', stop, { once: true });
    });
    aborted.catch(() => {});
    const response = (await Promise.race([
      model.invoke(messages, { ...options.callOptions, signal: controller.signal, callbacks: options.callbacks }),
      aborted,
    ])) as AIMessage;
    const usage = readUsage(response);
    if (usage) options.onUsage?.(usage);
    recordCallLatency(options.latencyKey ?? options.model ?? 'default', Date.now() - startedAt);
    record({
      level: 'info',
      kind: 'llm',
      component: options.component,
      msg: `llm call ${options.model ?? ''}`.trim(),
      durationMs: Date.now() - startedAt,
      data: {
        model: options.model,
        provider: options.provider,
        messages: messages.length,
        promptChars,
        finishReason: readFinish(response.response_metadata).reason || undefined,
        usage,
        toolCalls: response.tool_calls?.length ?? 0,
        invalidToolCalls: response.invalid_tool_calls?.length ?? 0,
        textChars: response.text?.length ?? 0,
      },
    });
    return response;
  } catch (error) {
    const finalError = timedOut && !options.signal?.aborted ? new Error(`LLM call timed out after ${timeoutMs}ms`) : error;
    // A call cut off took at least this long: learned from finished calls alone, the limit never grew back.
    if (timedOut) recordCallLatency(options.latencyKey ?? options.model ?? 'default', timeoutMs);
    // The duplicate of this call answered first: not a failure.
    const superseded = options.signal?.reason === SUPERSEDED;
    record({
      level: superseded ? 'info' : 'error',
      kind: 'llm',
      component: options.component,
      msg: superseded ? `llm call ${options.model ?? ''} superseded`.replace('  ', ' ') : `llm call ${options.model ?? ''} failed`.replace('  ', ' '),
      durationMs: Date.now() - startedAt,
      data: { model: options.model, provider: options.provider, messages: messages.length, promptChars, error: finalError },
    });
    throw finalError;
  } finally {
    clearTimeout(timer);
    options.signal?.removeEventListener('abort', forwardAbort);
  }
}

/**
 * Ask the model for tool calls and validate them. Invalid calls are sent back with their
 * validation issues (one ToolMessage per call id when native), up to `maxReasks` times.
 */
export async function invokeTools(
  options: InvokeToolsOptions,
): Promise<{ message: AIMessage; calls: ToolCallRequest[]; attempts: number }> {
  const maxReasks = options.maxReasks ?? DEFAULT_MAX_REASKS;
  let model: InvokableModel = options.chatModel;
  if (options.native) {
    if (typeof options.chatModel.bindTools !== 'function') {
      throw new Error(`${options.model ?? 'model'} does not support tool calling`);
    }
    model = options.chatModel.bindTools(options.tools, options.forceToolChoice ? { tool_choice: 'any' } : {});
  }
  const base = options.native ? options.messages : withRenderedTools(options.messages, options.tools);
  let messages = base;
  let lastProblem = '';

  for (let attempt = 0; attempt <= maxReasks; attempt++) {
    const message = await invokeLLM(model, options.native ? messages : asPlainTranscript(messages), options);
    const { calls, parseErrors } = collectCalls(message, options.native);

    if (calls.length === 0 && parseErrors.length === 0) {
      const finish = readFinish(message.response_metadata);
      lastProblem = finish.truncated
        ? 'the reply was cut off at the output token limit'
        : finish.malformed
          ? 'the function call was malformed'
          : 'the reply contained no tool call';
      const previous = message.text?.trim() ? ` Previous reply: ${message.text.trim().slice(0, 300)}` : '';
      messages = [
        ...base,
        new HumanMessage(`You must respond by calling one of the provided tools (${lastProblem}). Keep arguments short.${previous}`),
      ];
      continue;
    }

    const problems = new Map<string, string>(parseErrors.map(error => [error.id, error.error]));
    for (const call of calls) {
      const validator = options.validators[call.name];
      if (!validator) {
        problems.set(call.id, `unknown tool "${call.name}"; use one of: ${Object.keys(options.validators).join(', ')}`);
        continue;
      }
      const parsed = validator.safeParse(call.args);
      if (!parsed.success) {
        problems.set(call.id, `invalid arguments: ${formatIssues(parsed.error.issues)}`);
        continue;
      }
      call.args = parsed.data;
    }
    if (problems.size === 0) return { message, calls, attempts: attempt + 1 };

    lastProblem = [...problems.values()].join(' | ');
    record({
      level: 'warning',
      kind: 'llm',
      component: options.component,
      msg: 'tool call validation failed',
      data: { attempt, issues: Object.fromEntries(problems), calls, text: message.text?.slice(0, 500) },
    });
    const ids = [...calls.map(call => call.id), ...parseErrors.map(error => error.id)];
    // ToolMessage feedback only for a single call: adapters pair parallel results inconsistently, and a result
    // for an invalid_tool_call has no call to answer (OpenAI rejects it).
    const canPair = options.native && parseErrors.length === 0 && calls.length === 1 && !!message.tool_calls?.[0]?.id;
    messages = canPair
      ? [
          ...base,
          message,
          ...ids.map(
            id =>
              new ToolMessage({
                tool_call_id: id,
                content: problems.has(id)
                  ? `Error: ${problems.get(id)}. Call the tool again with valid arguments.`
                  : 'Not executed: another call in this turn was invalid; resend all calls.',
              }),
          ),
        ]
      : [
          ...base,
          new HumanMessage(`Your previous tool calls were invalid: ${lastProblem}. Call the tools again with valid arguments.`),
        ];
  }

  record({
    level: 'error',
    kind: 'llm',
    component: options.component,
    msg: 'no valid tool call after re-asks',
    data: { attempts: maxReasks + 1, lastProblem },
  });
  throw new ResponseParseError(`No valid tool call after ${maxReasks + 1} attempts: ${lastProblem}`);
}
