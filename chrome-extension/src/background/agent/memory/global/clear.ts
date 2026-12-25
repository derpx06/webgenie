/**
 * "Forget site memory" in the options page: everything the agent remembers about sites across tasks. Every global store
 * keeps its data under `MEMORY_KEY_PREFIX` (routes, site playbooks, and the stores older versions wrote), so one sweep
 * clears them all, including a store added later. What the user told the agent about themselves is not site memory: the
 * button promises to remove routes and playbooks only, and personal memory has a list and a clear button of its own.
 */
export const MEMORY_KEY_PREFIX = 'wg_mem:';
export const PERSONAL_KEY = `${MEMORY_KEY_PREFIX}personal`;

let queue: Promise<unknown> = Promise.resolve();

/**
 * Runs one read-change-write of a memory store after the ones before it. Each store is a single key, so two at once (two
 * Parallel workers finishing together, a fact learned while the user deletes another) lost whichever wrote first.
 */
export function inOrder<T>(change: () => Promise<T>): Promise<T> {
  const result = queue.then(change);
  queue = result.catch(() => undefined);
  return result;
}

/** Removes every site memory key and answers how many were removed. */
export function clearAll(): Promise<number> {
  return inOrder(async () => {
    const keys = Object.keys(await chrome.storage.local.get(null)).filter(key => key.startsWith(MEMORY_KEY_PREFIX) && key !== PERSONAL_KEY);
    if (keys.length > 0) await chrome.storage.local.remove(keys);
    return keys.length;
  });
}
