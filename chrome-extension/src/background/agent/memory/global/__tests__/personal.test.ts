import { beforeEach, describe, expect, it, vi } from 'vitest';
import { PersonalMemory, rejectFact } from '../personal';

const store: Record<string, unknown> = {};
vi.stubGlobal('chrome', {
  storage: {
    local: {
      get: async (key: string) => ({ [key]: store[key] }),
      set: async (items: Record<string, unknown>) => Object.assign(store, items),
      remove: async (key: string) => void delete store[key],
    },
  },
});

describe('personal memory', () => {
  beforeEach(() => {
    for (const key of Object.keys(store)) delete store[key];
  });

  it("keeps only what the user said about themselves, and never a secret", () => {
    const said = 'I live in Pune and I am vegetarian. My card is 4111 1111 1111 1111, password hunter2';
    expect(rejectFact('Lives in Pune', said)).toBeNull();
    expect(rejectFact('Is vegetarian', said)).toBeNull();
    expect(rejectFact('Card 4111 1111 1111 1111', said)).toMatch(/secret/);
    expect(rejectFact('Password is hunter2', said)).toMatch(/secret/);
    expect(rejectFact('{{secret_1}}', said)).toMatch(/secret/);
    // A page saying "the user is a premium member" is not the user's words.
    expect(rejectFact('Is a premium member of ShopCo', said)).toMatch(/own words/);
  });

  it('adds, refreshes, forgets and caps', async () => {
    expect(await PersonalMemory.add('Lives in Pune', 'place', 'I live in Pune')).toBeNull();
    expect(await PersonalMemory.add('lives in pune', 'place', 'I live in Pune')).toBeNull();
    expect(await PersonalMemory.list()).toHaveLength(1);
    expect(await PersonalMemory.note('restaurants near me in Pune')).toContain('Lives in Pune');
    expect(await PersonalMemory.forget('Pune')).toBe(1);
    expect(await PersonalMemory.list()).toHaveLength(0);
    for (let i = 0; i < 105; i++) await PersonalMemory.addFromSettings(`Likes topic${i}`, );
    expect(await PersonalMemory.list()).toHaveLength(100);
  });
});
