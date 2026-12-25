import type { BaseStorage, StorageConfig, ValueOrUpdate } from './types';
import { SessionAccessLevelEnum, StorageEnum } from './enums';

/**
 * Chrome reference error while running `processTailwindFeatures` in tailwindcss.
 *  To avoid this, we need to check if the globalThis.chrome is available and add fallback logic.
 */
const chrome = globalThis.chrome;

/**
 * If one session storage needs access from content scripts, we need to enable it globally.
 * @default false
 */
let globalSessionAccessLevelFlag: StorageConfig['sessionAccessForContentScripts'] = false;

/**
 * Checks if the storage permission is granted in the manifest.json.
 */
function checkStoragePermission(storageEnum: StorageEnum): void {
  if (!chrome) {
    return;
  }

  if (chrome.storage[storageEnum] === undefined) {
    throw new Error(`Check your storage permission in manifest.json: ${storageEnum} is not defined`);
  }
}

/**
 * Creates a storage area for persisting and exchanging data.
 */
export function createStorage<D = string>(key: string, fallback: D, config?: StorageConfig<D>): BaseStorage<D> {
  let cache: D | null = null;
  let initedCache = false;
  let listeners: Array<() => void> = [];

  const storageEnum = config?.storageEnum ?? StorageEnum.Local;
  const liveUpdate = config?.liveUpdate ?? false;

  const serialize = config?.serialization?.serialize ?? ((v: D) => v);
  const deserialize = config?.serialization?.deserialize ?? (v => v as D);

  // Set global session storage access level for StoryType.Session, only when not already done but needed.
  if (
    globalSessionAccessLevelFlag === false &&
    storageEnum === StorageEnum.Session &&
    config?.sessionAccessForContentScripts === true
  ) {
    checkStoragePermission(storageEnum);
    chrome?.storage[storageEnum]
      .setAccessLevel({
        accessLevel: SessionAccessLevelEnum.ExtensionPagesAndContentScripts,
      })
      .catch(error => {
        console.warn(error);
        console.warn('Please call setAccessLevel into different context, like a background script.');
      });
    globalSessionAccessLevelFlag = true;
  }

  // Register life cycle methods
  const get = async (): Promise<D> => {
    checkStoragePermission(storageEnum);
    const value = await chrome?.storage[storageEnum].get([key]);

    if (!value) {
      return fallback;
    }

    return deserialize(value[key]) ?? fallback;
  };

  const _emitChange = () => {
    listeners.forEach(listener => listener());
  };

  /**
   * Runs one write of this key at a time. The side panel, the options page and the service worker all write settings;
   * a Web Lock is shared by every page and worker of the extension, so none of them overwrites another's change.
   */
  let queue: Promise<unknown> = Promise.resolve();
  const exclusive = (write: () => Promise<void>): Promise<void> => {
    const locks = globalThis.navigator?.locks;
    if (locks) return locks.request(`wg-storage:${storageEnum}:${key}`, write);
    const next = queue.then(write);
    queue = next.catch(() => {});
    return next;
  };

  /** Never call `set` on the same storage from inside an update function: it would wait for itself. */
  const set = async (valueOrUpdate: ValueOrUpdate<D>) => {
    await exclusive(async () => {
      let next: D;
      if (typeof valueOrUpdate === 'function') {
        // An update starts from what is stored now, not from this context's copy, which can be behind another's write.
        const current = chrome ? await get() : (cache ?? fallback);
        next = await (valueOrUpdate as (prev: D) => D | Promise<D>)(current);
      } else {
        next = valueOrUpdate;
      }
      await chrome?.storage[storageEnum].set({ [key]: serialize(next) });
      cache = next;
      initedCache = true;
    });
    _emitChange();
  };

  const subscribe = (listener: () => void) => {
    listeners = [...listeners, listener];

    return () => {
      listeners = listeners.filter(l => l !== listener);
    };
  };

  const getSnapshot = () => {
    return cache;
  };

  get()
    .then(data => {
      // A write that finished first is newer than this read.
      if (initedCache) return;
      cache = data;
      initedCache = true;
      _emitChange();
    })
    .catch(error => console.warn(`Could not read ${key}:`, error));

  // Listener for live updates from the browser
  function _updateFromStorageOnChanged(changes: { [key: string]: chrome.storage.StorageChange }) {
    // Check if the key we are listening for is in the changes object
    if (changes[key] === undefined) return;

    // A removed key reads as the fallback, as it does in get().
    cache = deserialize(changes[key].newValue) ?? fallback;
    initedCache = true;

    _emitChange();
  }

  // Register listener for live updates for our storage area
  if (liveUpdate) {
    chrome?.storage[storageEnum].onChanged.addListener(_updateFromStorageOnChanged);
  }

  return {
    get,
    set,
    getSnapshot,
    subscribe,
  };
}
