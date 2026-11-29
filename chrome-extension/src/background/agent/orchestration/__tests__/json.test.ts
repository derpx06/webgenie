import { describe, expect, it } from 'vitest';
import { DECOMPOSE_SHAPE, parseJsonObject, RESEARCH_PLAN_SHAPE, VERDICTS_SHAPE } from '../json';

describe('parseJsonObject', () => {
  it('reads an object out of fences, prose and broken JSON', () => {
    expect(parseJsonObject('```json\n{"a": 1}\n```')).toEqual({ a: 1 });
    expect(parseJsonObject('Here is the plan: {"questions": ["x?", "y?",]} Hope that helps.')).toEqual({ questions: ['x?', 'y?'] });
    expect(parseJsonObject("{questions: ['x?']}")).toEqual({ questions: ['x?'] });
    expect(parseJsonObject('no object here')).toBeNull();
    expect(parseJsonObject('[1, 2]')).toBeNull();
  });

  it('has a schema for each structured call that accepts a well-formed answer', () => {
    expect(DECOMPOSE_SHAPE.schema.safeParse({ independent: true, confidence: 0.9, parts: [{ id: 'a', goal: 'g', site: '', mode: 'serial', dependsOn: [], successCriteria: 's', steps: 10 }] }).success).toBe(true);
    expect(VERDICTS_SHAPE.schema.safeParse({ verdicts: [{ nodeId: 'a', holds: true, reason: 'r' }] }).success).toBe(true);
    expect(RESEARCH_PLAN_SHAPE.schema.safeParse({ questions: 'not a list' }).success).toBe(false);
  });
});
