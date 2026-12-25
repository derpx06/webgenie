import { describe, expect, it } from 'vitest';
import { waitForActionSettled } from '../settling';
import type { SinceRead } from '../settling';

describe('waitForActionSettled', () => {
  it('polls until a delayed SPA postcondition becomes visible', async () => {
    const snapshots = [
      { state: 'Follow' },
      { state: 'Follow' },
      { state: 'Following' },
    ];
    let reads = 0;

    const result = await waitForActionSettled(
      async () => snapshots[Math.min(reads++, snapshots.length - 1)],
      snapshot => snapshot.state === 'Following',
      { timeoutMs: 100, pollIntervalMs: 0 },
    );

    expect(result.settled).toBe(true);
    expect(result.state.state).toBe('Following');
    expect(reads).toBe(3);
  });

  it('skips the quiet read when the action\'s own result is the evidence', async () => {
    let reads = 0;
    const settle = (needsQuiet?: (state: { state: string }) => boolean) =>
      waitForActionSettled(
        async () => ({ state: `read ${++reads}` }),
        () => true,
        { timeoutMs: 100, pollIntervalMs: 0, isSame: () => true, needsQuiet },
      );

    expect((await settle(() => false)).polls).toBe(0);
    expect(reads).toBe(1);
    expect((await settle()).polls).toBe(1);
    expect(reads).toBe(3);
    expect((await settle(() => true)).polls).toBe(1);
    expect(reads).toBe(5);
  });

  it('returns the latest state when the bounded settle timeout expires', async () => {
    const result = await waitForActionSettled(
      async () => ({ state: 'unchanged' }),
      snapshot => snapshot.state === 'changed',
      { timeoutMs: 0, pollIntervalMs: 0 },
    );

    expect(result.settled).toBe(false);
    expect(result.state.state).toBe('unchanged');
    expect(result.polls).toBe(0);
  });

  describe('with a watcher that says what became of the page since its last read', () => {
    const run = async (seen: SinceRead[], settledAt: string, timeoutMs = 300) => {
      let reads = 0;
      const result = await waitForActionSettled(async () => ({ state: `read ${++reads}` }), state => state.state === settledAt, {
        timeoutMs,
        pollIntervalMs: 5,
        isSame: () => true,
        sinceRead: async () => (seen.length > 1 ? seen.shift()! : seen[0]),
      });
      return { reads, result };
    };

    it('does not read an unchanged page again', async () => {
      expect((await run(['same'], 'read 1')).reads).toBe(1);
    });

    it('gives a script that waits before asking (a filter, a search box) the time to ask', async () => {
      const seen: SinceRead[] = [...Array(12).fill('same'), 'pending', 'changed', 'same'];
      expect((await run(seen, 'read 1', 2000)).reads).toBe(2);
    });

    it('waits for the request the action started, then reads what it brought', async () => {
      expect((await run(['pending', 'pending', 'changed'], 'read 1')).reads).toBe(2);
      expect((await run(['pending', 'same'], 'read 1')).reads).toBe(1);
    });

    it('reads once more before saying that nothing happened', async () => {
      const { reads, result } = await run(['same'], 'never', 60);
      expect(reads).toBe(2);
      expect(result.settled).toBe(false);
    });
  });
});
