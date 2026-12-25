import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const state = vi.hoisted(() => ({ enabled: false, loaded: false, optedOut: false, sent: [] as string[] }));

vi.mock('@extension/storage', () => ({ analyticsSettingsStore: { getSettings: async () => ({ enabled: state.enabled, anonymousUserId: 'anon' }) } }));
vi.mock('../../log', () => ({ createLogger: () => ({ info() {}, debug() {}, warning() {}, error() {} }) }));
// What posthog-js does with these calls: it loads once, and an opt-out holds until an opt-in.
vi.mock('posthog-js/dist/module.no-external', () => ({
  default: {
    init: (_key: string, options: { loaded: () => void }) => {
      if (state.loaded) return;
      state.loaded = true;
      options.loaded();
    },
    capture: (event: string) => void (state.optedOut || state.sent.push(event)),
    opt_out_capturing: () => void (state.optedOut = true),
    opt_in_capturing: (options?: { captureEventName?: string | false }) => {
      state.optedOut = false;
      if (options?.captureEventName !== false) state.sent.push('$opt_in');
    },
  },
}));

import { analytics } from '../analytics';

beforeEach(() => void vi.stubEnv('VITE_POSTHOG_API_KEY', 'key'));
afterEach(() => vi.unstubAllEnvs());

describe('usage reports', () => {
  it('are sent only while the setting is on, and again once it is turned back on', async () => {
    const turn = async (enabled: boolean) => {
      state.enabled = enabled;
      await analytics.updateSettings();
      await analytics.trackTaskStart('t');
      return state.sent.splice(0);
    };
    expect(await turn(false)).toEqual([]);
    expect(state.loaded).toBe(false);
    expect(await turn(true)).toEqual(['task_started']);
    expect(await turn(false)).toEqual([]);
    expect(await turn(true)).toEqual(['task_started']);
  });
});
