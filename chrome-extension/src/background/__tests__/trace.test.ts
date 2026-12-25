import { describe, expect, it } from 'vitest';
import { redactSecrets, registerSecret, sanitize } from '../trace';

describe('trace sanitize', () => {
  it('redacts secret fields and token-shaped values but keeps token counts', () => {
    const out = sanitize({
      apiKey: 'plain-secret',
      usage: { inputTokens: 12, outputTokens: 3 },
      header: 'Bearer ya29.a0AfH6SMBx-secret_123',
      note: 'key ya29.abcDEF-123 inside text',
      auth: 'key AQ.Ab8RN6_notARealKey-0123456789 inside text',
    }) as { apiKey: string; usage: { inputTokens: number; outputTokens: number }; header: string; note: string; auth: string };

    expect(out.apiKey).toBe('[redacted]');
    expect(out.usage).toEqual({ inputTokens: 12, outputTokens: 3 });
    expect(out.header).not.toContain('ya29.');
    expect(out.auth).not.toContain('AQ.Ab8');
    expect(out.note).toBe('key [redacted] inside text');
  });

  it('flattens errors with their cause and truncates long strings', () => {
    const error = new Error('outer', { cause: new Error('inner') });
    const out = sanitize({ error, blob: 'x'.repeat(9_000) }) as { error: { stack: string }; blob: string };

    expect(out.error).toMatchObject({ name: 'Error', message: 'outer', cause: { message: 'inner' } });
    expect(out.error.stack).toContain('outer');
    expect(out.blob.length).toBeLessThan(8_100);
    expect(out.blob).toMatch(/…\[\+1000 chars\]$/);
  });

  it('keeps a whole page state under a larger cap for session records', () => {
    const state = `[Current browser state] ${'x'.repeat(30_000)}`;
    expect(sanitize({ state }, 0, 200_000)).toEqual({ state });
    expect((sanitize({ state }) as { state: string }).state.length).toBeLessThan(8_100);
  });

  it('bounds depth and breadth so cyclic or huge objects cannot blow up a record', () => {
    const deep: Record<string, unknown> = {};
    let cursor = deep;
    for (let i = 0; i < 10; i++) cursor = (cursor.next = {}) as Record<string, unknown>;
    expect(JSON.stringify(sanitize(deep))).toContain('[depth limit]');
    expect((sanitize(Array.from({ length: 200 }, (_, i) => i)) as unknown[]).length).toBe(50);
  });

  it('scrubs values typed into password fields from later records', () => {
    registerSecret('S3cret-Pass!word');
    expect(sanitize({ msg: 'next goal: type S3cret-Pass!word and submit', nested: ['S3cret-Pass!word'] })).toEqual({
      msg: 'next goal: type [redacted] and submit',
      nested: ['[redacted]'],
    });
  });
});

describe('redactSecrets', () => {
  it('removes registered secrets from text such as an answer, without truncating it', () => {
    registerSecret('Answer-Secret-42');
    const answer = `Logged in with password "Answer-Secret-42". ${'x'.repeat(9_000)}`;
    const out = redactSecrets(answer);
    expect(out).not.toContain('Answer-Secret-42');
    expect(out).toContain('[redacted]');
    expect(out.length).toBeGreaterThan(9_000);
  });
});
