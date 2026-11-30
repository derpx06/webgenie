import { describe, expect, it } from 'vitest';
import { calculate } from '../handlers/memory';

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
});
