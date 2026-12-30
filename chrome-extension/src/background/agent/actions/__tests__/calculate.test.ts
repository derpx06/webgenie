import { describe, expect, it, vi } from 'vitest';
import { calculate, MemoryHandler } from '../handlers/memory';
import type { AgentContext } from '../../types';

vi.mock('@extension/i18n', () => ({ t: (key: string) => key }));

describe('calculate', () => {
  it('counts, totals, ranks and thresholds exactly', () => {
    const out = calculate([{ label: 'A', value: 23.21 }, { label: 'B', value: 10.69 }, { label: 'C', value: 54.21 }, { label: 'D', value: 26 }], 26);
    expect(out).toContain('count 4; total 114.11; average 28.53');
    expect(out).toContain('largest C: 54.21; smallest B: 10.69');
    expect(out).toContain('largest to smallest: C: 54.21; D: 26; A: 23.21; B: 10.69');
    expect(out.split('\n')[0]).toBe('above 26: 1; below 26: 2; equal to 26: 1');
  });
  it('says so when given nothing usable', () => {
    expect(calculate([], 1)).toMatch(/no numeric values/);
  });

  it('grows a named list across calls, so a ranking spans pages', async () => {
    const context = { calculations: new Map(), emitEvent: () => {} } as unknown as AgentContext;
    const handler = new MemoryHandler(context as never);
    await handler.handleCalculate({ values: [{ label: 'Page 1 book', value: 10.69 }, { label: 'Other', value: 30 }], list: 'Mystery' });
    const result = await handler.handleCalculate({ values: [{ label: 'Page 2 book', value: 12.29 }, { label: 'Other', value: 30 }], list: 'mystery' });
    expect(result.extractedContent).toContain('list "mystery", 3 values so far');
    expect(result.extractedContent).toContain('smallest Page 1 book: 10.69');
  });
});
