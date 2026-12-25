import Dexie from 'dexie';
import type { IStorageProvider } from './IStorageProvider';

export class WebGenieDB extends Dexie {
  keyValues!: Dexie.Table<{ key: string, value: any }, string>;

  constructor() {
    super('WebGenieEnterpriseDB');
    this.version(1).stores({
      keyValues: 'key' // Primary key is 'key'
    });
  }
}

const MAX_AGE_MS = 30 * 24 * 60 * 60 * 1000;

export class IndexedDBStorageProvider implements IStorageProvider {
  private db: WebGenieDB;

  constructor() {
    this.db = new WebGenieDB();
  }

  async get<T>(key: string): Promise<T | null> {
    try {
      const record = await this.db.keyValues.get(key);
      return record ? (record.value as T) : null;
    } catch (error) {
      // A read that failed is not an absent value. Returning null made a blocked or corrupt store
      // indistinguishable from "no saved task", so the user was silently offered no resume.
      console.error(`[IndexedDBStorageProvider] Failed to get key: ${key}`, error);
      throw error;
    }
  }

  async set<T>(key: string, value: T): Promise<void> {
    try {
      await this.db.keyValues.put({ key, value });
    } catch (error) {
      // Resuming a task rests on this write. Swallowing it reported a checkpoint that does not exist.
      console.error(`[IndexedDBStorageProvider] Failed to set key: ${key}`, error);
      throw error;
    }
  }

  /** Deletes checkpoints of tasks and runs nobody came back to in a month: each holds a task's text and findings. */
  async prune(now = Date.now()): Promise<void> {
    try {
      await this.db.keyValues
        .filter(({ value }) => {
          // A checkpoint carries `updatedAt`; a blackboard is a list of entries, each with the time it was added.
          const at = Array.isArray(value) ? value.at(-1)?.at : value?.updatedAt;
          return typeof at === 'number' && now - at > MAX_AGE_MS;
        })
        .delete();
    } catch (error) {
      console.error('[IndexedDBStorageProvider] Failed to prune', error);
    }
  }

  async remove(key: string): Promise<void> {
    try {
      await this.db.keyValues.delete(key);
    } catch (error) {
      console.error(`[IndexedDBStorageProvider] Failed to remove key: ${key}`, error);
    }
  }
}
