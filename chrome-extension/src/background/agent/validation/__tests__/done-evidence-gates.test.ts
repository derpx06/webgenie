import { describe, expect, it } from 'vitest';
import { DOMElementNode, DOMTextNode } from '../../../browser/dom/views';
import { claimedUnavailable, missingRequirements, requirementProblem } from '../done-evidence';

describe('completion gates from the failure analysis', () => {
  it('flags a constrained task finished with no requirements', () => {
    expect(missingRequirements('Find apartments in Pune under $4000 sorted by newest', [])).toBe(true);
    expect(missingRequirements('Find the OIG phone number', [])).toBe(false);
    expect(missingRequirements('Find apartments under $4000', [{ requirement: 'max $4000', status: 'applied', evidence: 'x' }])).toBe(false);
  });
  it('lists not_available claims only', () => {
    const items = [
      { requirement: 'a', status: 'applied', evidence: 'x' },
      { requirement: 'b', status: 'not_available', evidence: '' },
    ] as never[];
    expect(claimedUnavailable(items).map((i: { requirement: string }) => i.requirement)).toEqual(['b']);
  });
  it('leaves out a not_available that was applied and came back empty: that is an answer, not a missing control', () => {
    // Live Haiku run (Craigslist): the look-again send-back on a search that "returned no results found" cost 420 s.
    const empty = [
      { requirement: 'search: solar panel installer', status: 'not_available', evidence: '"solar panel installer" and "solar" each returned "no results found"' },
      { requirement: 'under $50', status: 'not_available', evidence: 'the price filter left 0 results' },
      { requirement: 'ships to Canada', status: 'not_available', evidence: 'nothing matches with the filter set' },
    ] as never[];
    expect(claimedUnavailable(empty)).toEqual([]);
    const missing = [{ requirement: 'sort by rating', status: 'not_available', evidence: 'no sort control on the results page' }] as never[];
    expect(claimedUnavailable(missing)).toHaveLength(1);
  });
  it('sends back an applied requirement with no evidence', () => {
    const ctx = {} as never;
    expect(requirementProblem(ctx, { requirement: 'Samsung', status: 'applied', evidence: '  ' })).toBe('unevidenced');
    expect(requirementProblem(ctx, { requirement: 'Samsung', status: 'pending', evidence: '' })).toBeNull();
    expect(requirementProblem(ctx, { requirement: 'Sort by price, lowest first', status: 'applied', evidence: '' })).toBe('unevidenced');
  });
  it('does not ask page evidence of a requirement that reads or works out the answer', () => {
    const ctx = {} as never;
    expect(requirementProblem(ctx, { requirement: 'Find who was born first and last', status: 'applied', evidence: '' })).toBeNull();
    expect(requirementProblem(ctx, { requirement: 'List authors and birth dates', status: 'applied', evidence: '' })).toBeNull();
  });
});

describe('a count written as a word', () => {
  it('is a stated value', async () => {
    const { answerGaps } = await import('../done-evidence');
    expect(answerGaps('How many countries does the Danube flow through?', 'Ten countries.')).toEqual([]);
    expect(answerGaps('How many countries does the Danube flow through?', 'The page lists the countries.')).not.toEqual([]);
  });
});

describe('claimsUnactedSuccess', () => {
  it('catches a claimed action with no page-changing step, and leaves reads and real actions alone', async () => {
    const { claimsUnactedSuccess } = await import('../done-evidence');
    const context = (completed: boolean) => ({ validatedProgress: completed ? [{ status: 'completed' }] : [{ status: 'unknown' }] }) as never;
    expect(claimsUnactedSuccess(context(false), 'Subscribe me to this newsletter.', 'You are now successfully subscribed.')).toBe(true);
    expect(claimsUnactedSuccess(context(true), 'Subscribe me to this newsletter.', 'You are now successfully subscribed.')).toBe(false);
    expect(claimsUnactedSuccess(context(false), 'Check when the bridge opened.', 'The bridge has been open since 1937.')).toBe(false);
    expect(claimsUnactedSuccess(context(false), 'Add the blue shirt to my cart.', 'The blue shirt was added to your cart.')).toBe(true);
  });
});

describe('an answer worked out without calculate', () => {
  it('is flagged for counts and rankings only, and not once calculate ran', async () => {
    const { uncalculatedAnswer } = await import('../done-evidence');
    expect(uncalculatedAnswer('How many quotes by Einstein across five pages?', 'There are 6.', false, 8)).toBe(true);
    expect(uncalculatedAnswer('Find the cheapest book in Travel', 'Book X at £23.21', false, 3)).toBe(true);
    expect(uncalculatedAnswer('Find the cheapest book in Travel', 'Book X at £23.21', false, 1)).toBe(false);
    expect(uncalculatedAnswer('How many quotes by Einstein across five pages?', 'There are 8.', true, 8)).toBe(false);
    expect(uncalculatedAnswer('What is the heading of this page?', 'Herman Melville - Moby-Dick 1851', false, 5)).toBe(false);
    expect(uncalculatedAnswer('How many quotes are there?', 'I could not open the site.', false, 5)).toBe(false);
  });
});

describe('a success the page contradicts', () => {
  const on = (text: string) => {
    const body = new DOMElementNode({ tagName: 'body', xpath: '/body', attributes: {}, children: [], isVisible: true });
    body.children.push(new DOMTextNode(text, true, body));
    return { promptState: { url: 'https://x.test/', title: 'x', elementTree: body } } as never;
  };
  it('is caught for any failed result a page prints, and not for an honest failure or an unrelated word', async () => {
    const { successContradictedByPage } = await import('../done-evidence');
    expect(successContradictedByPage(on('Compile Error\nLine 90: error: illegal start of expression'), 'Solved the daily question.')).toMatch(/compile error/i);
    expect(successContradictedByPage(on('Build failed: 2 errors'), 'The build now works.')).toMatch(/build failed/i);
    expect(successContradictedByPage(on('3 tests failed'), 'All changes passed.')).toMatch(/tests failed/i);
    expect(successContradictedByPage(on('Accepted 4 / 4 test cases passed'), 'Solved: Accepted.')).toBeNull();
    expect(successContradictedByPage(on('Compile Error'), 'It did not work: the page shows a compile error.')).toBeNull();
  });
});
