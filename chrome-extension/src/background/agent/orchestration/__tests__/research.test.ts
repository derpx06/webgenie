import { describe, expect, it } from 'vitest';
import { checkCitations, parseFact, parseResearchPlan, reportPrompt, researchDag, researchPlanPrompt } from '../research';
import { validateDag } from '../dag';

describe('research plan', () => {
  it('reads the sub-questions, caps them by depth, and falls back to the request itself', () => {
    const many = JSON.stringify({ questions: ['a?', 'b?', 'c?', 'd?', ' ', 'e?'] });
    expect(parseResearchPlan(many, 'task', 'quick')).toEqual(['a?', 'b?', 'c?', 'd?']);
    expect(parseResearchPlan('no plan', 'What is X?', 'standard')).toEqual(['What is X?']);
    expect(researchPlanPrompt('Compare heat pumps', 'deep')).toContain('up to 10 sub-questions');
  });

  it('runs one independent worker per question', () => {
    const dag = researchDag('r1', 'task', ['a?', 'b?'], 'standard');
    expect(validateDag(dag)).toEqual([]);
    expect(dag.nodes.map(node => [node.id, node.goal, node.dependsOn.length, node.budget.steps])).toEqual([
      ['q1', 'a?', 0, 35],
      ['q2', 'b?', 0, 35],
    ]);
  });
});

describe('sourced facts and citations', () => {
  it('reads a fact saved with its quote and address', () => {
    expect(parseFact('Price is $5 — "costs $5 today" — https://a.test/p')).toEqual({ text: 'Price is $5', quote: 'costs $5 today', url: 'https://a.test/p' });
    expect(parseFact('no source here')).toBeNull();
  });

  it('numbers the sources in the writer prompt', () => {
    const prompt = reportPrompt('t', [], [
      { text: 'x', quote: 'qx', url: 'https://a.test' },
      { text: 'y', quote: 'qy', url: 'https://b.test' },
      { text: 'z', quote: 'qz', url: 'https://a.test' },
    ]);
    expect(prompt).toContain('[1] https://a.test');
    expect(prompt).toContain('[2] https://b.test');
    expect(prompt).toContain('- z — "qz" [1]');
  });

  it('removes a citation to no source read and lists only the sources cited', () => {
    const { report, removed, cited } = checkCitations('A is 5 [1]. B is 7 [3]. C [2][1].', ['https://a.test', 'https://b.test']);
    expect(removed).toBe(1);
    expect(cited).toEqual(['https://a.test', 'https://b.test']);
    expect(report).toContain('B is 7 .');
    expect(report).toContain('**Sources**\n\n[1] https://a.test\n\n[2] https://b.test');
  });
});

describe('citations next to other brackets', () => {
  it('checks and lists each number of a group', () => {
    const { report, removed, cited } = checkCitations('Both agree [1, 2]. One of them [2,7].', ['https://a.test', 'https://b.test']);
    expect(report).toContain('Both agree [1][2]. One of them [2].');
    expect([removed, cited.length]).toEqual([1, 2]);
  });


  it('leaves a year in brackets and a markdown link alone', () => {
    const { report, removed } = checkCitations('Built in [1889] as noted [1]. See [2](https://x.test).', ['https://a.test']);
    expect(removed).toBe(0);
    expect(report).toContain('[1889]');
    expect(report).toContain('[2](https://x.test)');
  });
});

describe('the report writer', () => {
  it('asks for a sectioned, detailed report sized to the depth, and no invented sources', async () => {
    const { reportPrompt } = await import('../research');
    const prompt = reportPrompt('task', [{ question: 'Q1?', answer: 'A1' }], [{ text: 't', quote: 'q', url: 'https://a.test/' }], 'deep');
    expect(prompt).toContain('One section per research question');
    expect(prompt).toContain('2,500 to 4,000 words');
    expect(prompt).toContain('Never claim sources, data feeds or methods beyond');
  });
});
