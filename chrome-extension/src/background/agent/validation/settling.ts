export interface ActionSettlingOptions {
  timeoutMs?: number;
  pollIntervalMs?: number;
  signal?: AbortSignal;
}

/** What became of the page since its last read, told without reading it: nothing, something, or a request still running. */
export type SinceRead = 'same' | 'changed' | 'pending';

/** How long a request the action started may hold up a page that already answered the action. */
const PENDING_MS = 1200;
/** Scripts often wait about 300 ms before they ask for results; until then an unchanged page proves nothing. */
const DEBOUNCE_MS = 300;
/** An action nothing has answered by then, not even with a request, has done nothing: the rest of the wait would not help. */
const NO_EFFECT_MS = 1200;

export interface ActionSettlingResult<T> {
  state: T;
  settled: boolean;
  polls: number;
  elapsedMs: number;
}

function sleep(ms: number, signal?: AbortSignal): Promise<void> {
  if (ms <= 0 || signal?.aborted) return Promise.resolve();

  return new Promise(resolve => {
    const timeout = setTimeout(resolve, ms);
    signal?.addEventListener('abort', () => {
      clearTimeout(timeout);
      resolve();
    }, { once: true });
  });
}

export async function waitForActionSettled<T>(
  readState: () => Promise<T>,
  isSettled: (state: T) => boolean,
  options: ActionSettlingOptions & {
    /** Once settled, keep reading until two reads in a row are the same page (it stopped changing), within the timeout. */
    isSame?: (previous: T, next: T) => boolean;
    /** Whether that quiet check is worth its extra read of this state; by default it always is. */
    needsQuiet?: (state: T) => boolean;
    /** Asked before each further read, so an unchanged page is not read again. Without it every poll is a read. */
    sinceRead?: () => Promise<SinceRead>;
  } = {},
): Promise<ActionSettlingResult<T>> {
  const timeoutMs = Math.max(0, options.timeoutMs ?? 2000);
  const pollIntervalMs = Math.max(0, options.pollIntervalMs ?? 100);
  const startedAt = Date.now();
  let state = await readState();
  let polls = 0;
  const remaining = () => timeoutMs - (Date.now() - startedAt);

  // A page that responded may still be loading the rest (results, a dialog's content): the next read should see it whole.
  const settledWhenQuiet = async (): Promise<ActionSettlingResult<T>> => {
    const answeredAt = Date.now();
    while (options.isSame && (options.needsQuiet?.(state) ?? true) && !options.signal?.aborted && remaining() > 0) {
      await sleep(Math.min(pollIntervalMs, remaining()), options.signal);
      if (options.signal?.aborted) break;
      const seen = await options.sinceRead?.();
      if (seen === 'same') {
        if (Date.now() - answeredAt >= Math.min(DEBOUNCE_MS, timeoutMs / 2)) break;
        continue;
      }
      if (seen === 'pending' && Date.now() - answeredAt < PENDING_MS) continue;
      const next = await readState();
      polls++;
      const quiet = options.isSame(state, next);
      state = next;
      if (quiet) break;
    }
    return { state, settled: true, polls, elapsedMs: Date.now() - startedAt };
  };

  if (isSettled(state)) {
    return settledWhenQuiet();
  }

  const unansweredFrom = Date.now();
  let asked = false;
  let unread = false;
  while (!options.signal?.aborted && remaining() > 0) {
    await sleep(Math.min(pollIntervalMs, remaining()), options.signal);
    if (options.signal?.aborted) break;

    const seen = await options.sinceRead?.();
    if (seen === 'same' || seen === 'pending') {
      asked ||= seen === 'pending';
      unread = true;
      if (!asked && Date.now() - unansweredFrom >= NO_EFFECT_MS) break;
      continue;
    }
    unread = false;
    asked = true;
    state = await readState();
    polls++;
    if (isSettled(state)) {
      return settledWhenQuiet();
    }
  }

  // The verdict that nothing happened rests on a read, not on the watcher.
  if (unread && !options.signal?.aborted) {
    state = await readState();
    polls++;
    if (isSettled(state)) return settledWhenQuiet();
  }

  return { state, settled: false, polls, elapsedMs: Date.now() - startedAt };
}
