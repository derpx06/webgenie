import { describe, expect, it, vi } from 'vitest';

vi.mock('webextension-polyfill', () => ({}));

import { ActionResult, AgentContext } from '../../types';
import type BrowserContext from '../../../browser/context';
import { addressKey } from '../service';
import type { BrowserState } from '../../../browser/views';
import { DOMElementNode, DOMTextNode } from '../../../browser/dom/views';
import type MessageManager from '../../messages/service';
import type { EventManager } from '../../event/manager';
import type { NextStepContract } from '../../contracts';
import { inPageFrame, saysAbsent, unopenedSections, partOfSlider, linkNotOpened, countAgainstAnswer, asksVisual, restOfRange, noteDropdownChoice, choicesReset, oppositeChosen, plansControl, plansMove, filteredList, untickedChoices, siteLoadedElsewhere, linksLikeTask, quoteContext, unopenedWays, cartLines, datesOutsideTaskPeriod, unusedControls, saidNotGiven, savedBefore, conditionCues, endsOnUnsubmittedChoice, endsOnOpenedPanel, endsOnBlockedPage, pricesOutsideTaskRange, absenceUnderexplored, absenceUnread, answerAnchors, answerGaps, appliedOnPage, doneEvidence, mergeRequirements, requirementKey, userChanges, requirementProblem, requirementProblems, searchOnlyEvidence, inexactFilterEvidence, staleRequirements, unmatchedRequirements, reportsRefusal, notePageSeen, unbackedValues, cartUnseen, controlFor, unpressedApply, ADD_TO_CART_BUTTON, rememberControls, forgetControl, skippedControls, noteSortChosen, sortReset, unsortedExtreme } from '../done-evidence';
import { linksLike, noteLinksSeen, noteMissing } from '../seen-links';
import { AgentStepRecord } from '../../history';
import { titleFromTask } from '../../../core/task-groups/manager';

function contextOnPage(lines: string[]) {
  const context = new AgentContext('t', {} as BrowserContext, {} as MessageManager, {} as EventManager, {});
  const body = new DOMElementNode({ tagName: 'body', xpath: '/body', attributes: {}, children: [], isVisible: true });
  for (const line of lines) body.children.push(new DOMTextNode(line, true, body));
  context.promptState = { elementTree: body } as unknown as BrowserState;
  context.currentContract = { id: 'c1' } as NextStepContract;
  return context;
}

describe('absenceUnread', () => {
  const on = (lines: string[], url = 'https://shop.test/search?q=lamp') => {
    const context = contextOnPage(lines);
    (context.promptState as BrowserState).url = url;
    return context;
  };

  it('flags an answer of absence about a page that was neither read nor shows an empty result', () => {
    for (const answer of ['No results for brass lamp.', 'No brass lamp was found.', 'I could not find a brass lamp.', 'There are no brass lamps.']) {
      expect(absenceUnread(on(['Desk', 'Chair']), answer, false)).toBe(true);
    }
    expect(absenceUnread(on(['Desk', 'Chair']), 'Checkout needs a sign-in.', true)).toBe(true);
  });

  it('passes an answer that finds something, a page read on this address, an empty-result page, or no web page', () => {
    expect(absenceUnread(on(['Desk', 'Chair']), 'The brass lamp costs $40.', false)).toBe(false);
    const read = on(['Desk', 'Chair']);
    read.pageRead = { url: 'https://shop.test/search?q=lamp', text: 'Desk Chair' };
    expect(absenceUnread(read, 'No brass lamp was found.', false)).toBe(false);
    expect(absenceUnread(on(['0 results for "brass lamp"']), 'No brass lamp was found.', false)).toBe(false);
    expect(absenceUnread(on([], 'about:blank'), 'No such thing exists.', false)).toBe(false);
  });
});

describe('inexactFilterEvidence', () => {
  it('asks for no year where the page shows the day without one, and for the right year where it shows one', () => {
    const of = (evidence: string) => inexactFilterEvidence([{ requirement: 'date Sunday, January 3, 2027', status: 'applied', evidence }]).length;
    expect(of('"Jan 03, 1:00 PM"')).toBe(0);
    expect(of('"3 January"')).toBe(0);
    expect(of('"Jan 04, 1:00 PM"')).toBe(1);
    expect(of('"Jan 3, 2026"')).toBe(1);
  });

  it('takes a date as the proof of what is latest, and still asks for the sort when a sort was asked for', () => {
    const of = (requirement: string) => inexactFilterEvidence([{ requirement, status: 'applied', evidence: '"Most recent update:" "Sep 2026"' }]).length;
    expect(of('2026 data, latest available')).toBe(0);
    expect(of('sorted by newest')).toBe(1);
  });

  it('refuses a range or a superlative whose evidence names neither the bounds nor the sort', () => {
    const inexact = inexactFilterEvidence([
      { requirement: 'built between 2004 and 2012', status: 'applied', evidence: 'Year filter applied' },
      { requirement: 'the cheapest option', status: 'applied', evidence: 'the first result is the cheapest' },
      { requirement: 'under $50', status: 'applied', evidence: 'the Price filter is set' },
    ]).map(item => item.requirement);
    expect(inexact).toEqual(['built between 2004 and 2012', 'the cheapest option', 'under $50']);
  });

  it('accepts evidence naming the bound values, a sort control or an address parameter', () => {
    expect(
      inexactFilterEvidence([
        { requirement: 'built between 2004 and 2012', status: 'applied', evidence: 'Year from 2004 to 2012 selected' },
        { requirement: 'the cheapest option', status: 'applied', evidence: 'Sort by: price low to high' },
        { requirement: 'under $50', status: 'applied', evidence: 'price_max=50 in the address' },
        { requirement: 'rated 4 stars and up', status: 'applied', evidence: '"4 Stars & Up" is checked' },
        // Not a range and not a superlative: this check says nothing about it.
        { requirement: 'in blue', status: 'applied', evidence: 'the Blue swatch is selected' },
        { requirement: 'under $50', status: 'pending' },
      ]),
    ).toEqual([]);
  });
});

describe('unmatchedRequirements', () => {
  const pageWithControls = (controls: Array<{ tag?: string; role?: string; label: string; expanded?: string }>) => {
    const context = contextOnPage([]);
    const body = (context.promptState as BrowserState).elementTree as DOMElementNode;
    for (const control of controls) {
      const node = new DOMElementNode({
        tagName: control.tag ?? 'button',
        xpath: '/body/x',
        attributes: { ...(control.role ? { role: control.role } : {}), ...(control.expanded ? { 'aria-expanded': control.expanded } : {}) },
        children: [],
        isVisible: true,
        parent: body,
      });
      node.children.push(new DOMTextNode(control.label, true, node));
      body.children.push(node);
    }
    (context.promptState as BrowserState).url = 'https://shop.test/search?q=lamp';
    context.pageRead = { url: 'https://shop.test/search?q=lamp', text: '' };
    return context;
  };

  it('names the pending requirements no control, collapsed section or sort on the page can apply', () => {
    const context = pageWithControls([
      { role: 'checkbox', label: 'Brass' },
      // A filter section nobody has opened yet is still a control the page offers.
      { label: 'Price', expanded: 'false' },
      { tag: 'select', label: 'Sort by' },
    ]);
    const missing = unmatchedRequirements(context, [
      { requirement: 'made of brass', status: 'pending' },
      { requirement: 'price under 50', status: 'pending' },
      { requirement: 'the cheapest one', status: 'pending' },
      { requirement: 'free next-day delivery', status: 'pending' },
      { requirement: 'in the Lighting department', status: 'applied', evidence: 'dept=lighting' },
    ]);
    expect(missing).toEqual(['free next-day delivery']);
  });

  it('says nothing about a page the task has neither read nor landed on', () => {
    const context = pageWithControls([{ role: 'checkbox', label: 'Brass' }]);
    context.pageRead = null;
    expect(unmatchedRequirements(context, [{ requirement: 'free next-day delivery', status: 'pending' }])).toEqual([]);
    context.ledger.visited('shop.test/search?q=lamp', 'Search');
    expect(unmatchedRequirements(context, [{ requirement: 'free next-day delivery', status: 'pending' }])).toEqual(['free next-day delivery']);
  });
});

describe('absenceUnderexplored', () => {
  const searched = (url: string, text: string) => {
    const context = contextOnPage([]);
    context.ledger.recordRoute('click_element', { url: 'https://shop.test/', text: '' }, { url, text });
    return context;
  };

  it('flags "nothing like that exists" when only one kind of route came back empty', () => {
    const context = searched('https://shop.test/search?q=brass+lamp', 'No results found');
    expect(absenceUnderexplored(context, 'No brass lamp was found on the site.', 2)).toBe(true);
    expect(absenceUnderexplored(context, 'The brass lamp costs $40.', 2)).toBe(false);
    // The threshold is an option; below two it is off.
    expect(absenceUnderexplored(context, 'No brass lamp was found on the site.', 1)).toBe(false);
  });

  it('accepts absence after a second kind of route, after a filtered listing with zero results, or with no route at all', () => {
    const two = searched('https://shop.test/search?q=brass+lamp', 'No results found');
    two.ledger.recordRoute('click_element', { url: 'https://shop.test/', text: '' }, { url: 'https://shop.test/c/lamps', text: 'No matching items' });
    expect(absenceUnderexplored(two, 'No brass lamp was found on the site.', 2)).toBe(false);

    const filtered = searched('https://shop.test/search?q=lamp', '12 results');
    filtered.ledger.recordRoute(
      'click_element',
      { url: 'https://shop.test/search?q=lamp', text: '12 results' },
      { url: 'https://shop.test/search?q=lamp&material=brass', text: 'No results found' },
    );
    expect(absenceUnderexplored(filtered, 'No brass lamp was found on the site.', 2)).toBe(false);

    // A task that searched nothing is answering about the page in front of it, not about a search.
    expect(absenceUnderexplored(contextOnPage([]), 'No phone number is listed.', 2)).toBe(false);
  });
});

describe('doneEvidence', () => {
  it('accepts a successful final-phase answer whose values are all on the page', () => {
    const context = contextOnPage(['A Light in the Attic', 'Price: £51.77', 'In stock (22 available)']);
    expect(doneEvidence(context, 'The price of "A Light in the Attic" is £51.77, with 22 in stock.', true, true)).toEqual({ skippable: true, reasons: [] });
  });

  it('leaves the check to the planner whenever the evidence is incomplete', () => {
    const page = ['Price: £51.77'];
    const reasons = (context: AgentContext, answer: string, success = true, finalPhase = true) =>
      doneEvidence(context, answer, success, finalPhase).reasons.join(' | ');

    expect(reasons(contextOnPage(page), 'The price is £52.00.')).toContain('not on the page: 52.00');
    expect(reasons(contextOnPage(page), 'The price is £51.77.', true, false)).toContain('did not mark this phase');
    expect(reasons(contextOnPage(page), 'Could not find it.', false)).toContain('reports failure');
    expect(reasons(contextOnPage(page), 'You clicked [2] "Buy" and it shows £51.77.')).toContain('quotes an action result');

    const asking = contextOnPage(page);
    asking.pendingQuestion = { type: 'question', question: 'Which one?' };
    expect(reasons(asking, 'The price is £51.77.')).toContain('question is pending');

    const unvalidated = contextOnPage(page);
    unvalidated.validatedProgress = [{ contractId: 'c1', status: 'unknown' } as AgentContext['validatedProgress'][number]];
    expect(reasons(unvalidated, 'The price is £51.77.')).toContain('did not validate');
  });
});

describe('titleFromTask', () => {
  it('keeps the words of the task but leaves out anything shaped like a secret', () => {
    expect(titleFromTask('Fill in the form: text input "WebGenie", password "pw-123", textarea')).toBe('Fill in the form: text input');
    expect(titleFromTask('Log in with jamie@example.com and S3cret-Pass!word please')).toBe('Log in with and please');
    expect(titleFromTask('"12345"')).toBe('Task');
  });
});

describe('searchOnlyEvidence', () => {
  const applied = (requirement: string, evidence: string) => ({ requirement, status: 'applied' as const, evidence });

  it('names requirements evidenced only by the search or its results, not by a filter the site applied', () => {
    // Wording from a live run that typed "2022 Tesla Model 3" into a search box.
    const year = applied('Year: 2022', 'URL parameter Year=2022-2022');
    const make = applied('Make: Tesla', "Search results show 'Tesla Model 3'");
    const sort = applied('cheapest first', 'sort label "Price: low to high" selected in the results');
    const brand = applied('brand Acme', 'filter chip "Acme" above the results');
    expect(searchOnlyEvidence([year, make, sort, brand, { requirement: 'in stock', status: 'pending' }])).toEqual([make]);
  });

  // Live: "under $40" marked applied on a list sorted cheapest first, citing the prices that happened to be on screen.
  it('names evidence that only describes the prices or items on screen, and spares evidence that names a control', () => {
    const shown = applied('under $40', 'Prices shown are under $40 (e.g. $8.99, $9.99)');
    const visible = applied('size 10', 'All visible shoes are size 10');
    const filter = applied('under $40', 'Price filter set to $0 - $40');
    const field = applied('under $40', 'The max price field shows 40');
    const url = applied('under $40', 'URL has price=0-40');
    const selected = applied('blue', '"Blue (167)" selected in color facet');
    const own = applied('MP4 format', 'File page shows "MP4"');
    expect(searchOnlyEvidence([shown, visible, filter, field, url, selected, own])).toEqual([shown, visible]);
  });
});

describe('staleRequirements', () => {
  const applied = (requirement: string, evidence: string) => ({ requirement, status: 'applied' as const, evidence });

  it('names an applied requirement none of whose quoted evidence or URL parameters the current page shows', () => {
    const context = contextOnPage(['Results', 'Sort: Relevance']);
    (context.promptState as BrowserState).url = 'https://shop.test/search?q=mug&price=10-20';
    const sort = applied('sorted by price, lowest first', 'sort label "Price: low to high"');
    const price = applied('price $10-20', 'URL has price=10-20');
    const brand = applied('brand Acme', 'checkbox "Acme" checked');
    expect(staleRequirements(context, [sort, price, brand, { requirement: 'in stock', status: 'pending' }])).toEqual([sort, brand]);
  });

  it('finds evidence in attributes and the decoded address, and does not judge evidence with nothing to search for', () => {
    const context = contextOnPage(['Results']);
    const select = new DOMElementNode({ tagName: 'select', xpath: '/body/select', attributes: { value: 'Newest first' }, children: [], isVisible: true });
    context.promptState!.elementTree.children.push(select);
    (context.promptState as BrowserState).url = 'https://shop.test/search?color=Dark+Blue';
    expect(
      staleRequirements(context, [
        applied('newest first', 'sort "Newest first" selected'),
        applied('dark blue', 'filter "dark blue" in the address'),
        applied('4 stars and up', 'the rating filter is selected'),
      ]),
    ).toEqual([]);
  });
});

describe('requirementProblem', () => {
  const onResults = () => {
    const context = contextOnPage(['Results for "under $50 lamp"']);
    (context.promptState as BrowserState).url = 'https://shop.test/search?q=under+%2450+lamp';
    return context;
  };

  it('checks evidence written in the agent own words against the page (live Online-Mind2Web course search)', () => {
    const context = contextOnPage(['Remove Fall 2023', 'Remove Graduate', 'COMPSCI 285 Tu, Th 2:00 pm', 'Remove 2:00 pm - 4:00 pm']);
    const described = { requirement: 'Day: Tuesday', status: 'applied' as const, evidence: 'Filtered Tuesday classes (Tu and Tu, Th) from matching results' };
    expect(requirementProblem(context, described)).toBe('unquoted');
    expect(requirementProblem(context, { ...described, evidence: 'checked each course manually' })).toBe('unquoted');
    expect(requirementProblem(context, { ...described, evidence: 'Verified Tuesday schedules from course details' })).toBe('unquoted');
    // Copied from the page, a description of a control, or a reading task: not sent back.
    for (const evidence of ['Remove Fall 2023', 'COMPSCI', 'the Tuesday box is checked', 'Used checkbox is checked']) {
      expect(requirementProblem(context, { requirement: 'a filter', status: 'applied', evidence })).toBeNull();
    }
    expect(requirementProblem(context, { requirement: 'List the course titles', status: 'applied', evidence: 'checked each course manually' })).toBeNull();
  });

  it('wants a value the task names in the evidence (live Online-Mind2Web: a city searched for a ZIP code)', () => {
    const zip = { requirement: 'zip 75228 (Dallas, TX)', status: 'applied' as const, evidence: 'Dallas, Texas entered in city and state controls' };
    expect(inexactFilterEvidence([zip])).toEqual([zip]);
    expect(inexactFilterEvidence([{ ...zip, evidence: 'location box shows "75228"' }])).toEqual([]);
    // Small counts and parenthetical notes are not held to it.
    expect(inexactFilterEvidence([{ requirement: '3 nights', status: 'applied', evidence: 'check-in Dec 10, check-out Dec 13' }])).toEqual([]);
    expect(inexactFilterEvidence([{ requirement: 'Fall semester (2023 catalog)', status: 'applied', evidence: '"Fall" selected' }])).toEqual([]);
  });

  it('reports one problem per requirement, the first that applies', () => {
    const context = onResults();
    // Both search-only (the evidence is the results) and inexact (a range whose bound is not named): search-only wins.
    const both = { requirement: 'under $50', status: 'applied' as const, evidence: 'the search results show cheap lamps' };
    expect(searchOnlyEvidence([both])).toEqual([both]);
    expect(inexactFilterEvidence([both])).toEqual([both]);
    expect(requirementProblem(context, both)).toBe('search-only');
    expect(requirementProblems(context, [both])).toEqual([{ item: both, problem: 'search-only' }]);
  });

  it('reports the page having lost the evidence before anything else', () => {
    const context = onResults();
    const gone = { requirement: 'under $50', status: 'applied' as const, evidence: 'the search results for "brass lamps" list them' };
    expect(requirementProblem(context, gone)).toBe('stale');
  });

  it('says nothing about a requirement whose evidence backs it, or one that is not applied', () => {
    const context = onResults();
    expect(requirementProblem(context, { requirement: 'in blue', status: 'applied', evidence: 'the Blue swatch is selected' })).toBeNull();
    expect(requirementProblem(context, { requirement: 'under $50', status: 'pending' })).toBeNull();
  });
});

describe('staleRequirements on a page that could not be read', () => {
  const applied = { requirement: 'most experienced', status: 'applied' as const, evidence: 'sort label "Sort: Experience, high to low"' };

  it('does not call the evidence gone when the read came back empty while the page re-rendered', () => {
    const context = contextOnPage([]);
    (context.promptState as BrowserState).url = 'https://dir.test/search?city=springfield';
    expect(staleRequirements(context, [applied])).toEqual([]);
    expect(appliedOnPage(context, [applied])).toEqual([]);
  });

  it('finds a quote that leaves out what stands between its parts, and misses it when one part is gone', () => {
    const users = { requirement: '100 users', status: 'applied' as const, evidence: '"Number of users ... 100"' };
    expect(staleRequirements(contextOnPage(['Number of users', 'per month', '100']), [users])).toEqual([]);
    expect(staleRequirements(contextOnPage(['Number of users', 'per month', '3']), [users])).toEqual([users]);
  });

  it('does not call it gone when the page could not be read in time', () => {
    const context = contextOnPage(['Results', 'Sort: Relevance']);
    (context.promptState as BrowserState).url = 'https://dir.test/search?city=springfield';
    (context.promptState as BrowserState).unreadable = true;
    expect(staleRequirements(context, [applied])).toEqual([]);
  });

  it('still calls it gone on a page that was read and shows something else', () => {
    const context = contextOnPage(['Results', 'Sort: Relevance']);
    (context.promptState as BrowserState).url = 'https://dir.test/search?city=springfield';
    expect(staleRequirements(context, [applied])).toEqual([applied]);
  });
});

describe('mergeRequirements', () => {
  const applied = (requirement: string, evidence: string) => ({ requirement, status: 'applied' as const, evidence });
  const pending = (requirement: string) => ({ requirement, status: 'pending' as const });
  // The page keeps showing the sort the planner applied.
  const sorted = () => {
    const context = contextOnPage(['Results', 'Sort: Experience, high to low']);
    (context.promptState as BrowserState).url = 'https://dir.test/search?city=springfield';
    context.requirements = [applied('most experienced', 'sort label "Sort: Experience, high to low"')];
    return context;
  };

  it('does not let a requirement go applied on a typing action alone', () => {
    const context = contextOnPage(['Results']);
    const [typed, committed] = mergeRequirements(context, [
      applied('within 10 miles of Springfield', 'typed "Springfield" into the location field'),
      applied('most experienced', 'chose "Experience, high to low" in the sort dropdown'),
    ]);
    expect(typed).toMatchObject({ status: 'pending' });
    expect(typed.evidence).toContain('typing alone does not apply it');
    expect(committed.status).toBe('applied');
  });

  it('keeps a requirement applied when a later plan lists it as pending again', () => {
    const context = sorted();
    expect(mergeRequirements(context, [pending('most experienced')])).toEqual([
      { requirement: 'most experienced', status: 'applied', evidence: 'sort label "Sort: Experience, high to low"' },
    ]);
  });

  it('keeps the evidence of an applied requirement a later plan restates without it', () => {
    const context = sorted();
    const kept = context.requirements;
    expect(mergeRequirements(context, [{ requirement: 'most experienced', status: 'applied' }])).toEqual(kept);
    expect(mergeRequirements(context, [applied('most experienced', '')])).toEqual(kept);
    expect(mergeRequirements(context, [applied('most experienced', 'sort=exp')])).toEqual([applied('most experienced', 'sort=exp')]);
  });

  it('keeps it applied through the parenthetical the planner adds while rewording it', () => {
    const context = sorted();
    const [merged] = mergeRequirements(context, [pending('most experienced (Years of Experience filter needs to be applied)')]);
    expect(merged.status).toBe('applied');
  });

  it('keeps a condition a later plan leaves out, and takes a reworded or split one as the same', () => {
    const context = contextOnPage(['Cards']);
    context.requirements = [pending('no foreign transaction fees'), pending('first two personal cards'), pending('$50 Uber gift card')];
    expect(mergeRequirements(context, []).map(item => item.requirement)).toHaveLength(3);
    const merged = mergeRequirements(context, [pending('Uber gift card'), pending('$50 value'), pending('the first two cards')]);
    expect(merged.map(item => item.requirement)).toEqual(['Uber gift card', '$50 value', 'the first two cards', 'no foreign transaction fees']);
  });

  it('lets a condition go once the user has said something new', () => {
    const context = contextOnPage(['Cards']);
    context.requirements = [pending('colour blue')];
    Object.assign(context, { messageManager: { saidSinceTask: () => ['Update from the user: any colour is fine'] } });
    expect(mergeRequirements(context, [])).toEqual([]);
  });

  it('keeps a price limit that only shares a small word with another condition', () => {
    const context = contextOnPage(['Mugs']);
    context.requirements = [pending('under $50')];
    expect(mergeRequirements(context, [pending('delivery under 2 days')]).map(item => item.requirement)).toEqual(['delivery under 2 days', 'under $50']);
    context.requirements = [pending('under $50')];
    expect(mergeRequirements(context, [pending('price at most $50')])).toHaveLength(1);
  });

  it('tells conditions apart in any script', () => {
    expect(requirementKey('价格低于50元')).not.toBe(requirementKey('蓝色50'));
    expect(requirementKey('नीला रंग')).not.toBe('');
    const context = contextOnPage(['Кружки']);
    context.requirements = [applied('синий цвет', 'фильтр "синий"'), pending('дешёвая доставка')];
    expect(mergeRequirements(context, [pending('дешёвая доставка'), applied('синий цвет', 'фильтр "синий"')])[0].status).toBe('pending');
  });

  it('keeps the conditions through a yes, a sign-in and a password, and through a note the plan had not seen', () => {
    const context = contextOnPage(['Cards']);
    const said: string[] = ['Answer from the user: yes', 'Answer from the user: Done', 'Answer from the user: user {{secret_1}}'];
    Object.assign(context, { messageManager: { saidSinceTask: () => said } });
    expect(userChanges(context)).toBe(0);
    context.requirements = [pending('colour blue')];
    const before = userChanges(context);
    said.push('Update from the user while you work (…): drop the colour');
    // The plan asked for before the note cannot use up the change; the next one may drop the condition.
    context.requirements = mergeRequirements(context, [pending('colour blue')], before);
    expect(mergeRequirements(context, [])).toEqual([]);
  });

  it('starts from the conditions in the plan\'s own reading of the request when it lists none', () => {
    const context = contextOnPage(['Quiz']);
    context.requirements = [];
    context.brief = { goal: 'g', deliverable: 'd', targets: [], constraints: ['over state pension age', 'unemployed'] };
    expect(mergeRequirements(context, [])).toEqual([pending('over state pension age'), pending('unemployed')]);
  });

  it('finds the words that set conditions, and none in a plain lookup', () => {
    expect(conditionCues('Add a $50 Uber gift card to the cart')).toEqual(['$50']);
    expect(conditionCues('Calculate the shipping cost for 4 pound package from Texas to New York.')).toEqual(['4 pound', 'from Texas to New']);
    expect(conditionCues('Browse solar panel installers and hide duplicates')).toEqual(['hide duplicates']);
    expect(conditionCues('Show me historical data for EUR/USD')).toEqual([]);
  });

  it('reopens it once when the evidence is gone from the current page, and not a second time', () => {
    const context = contextOnPage(['Results', 'Sort: Relevance']);
    (context.promptState as BrowserState).url = 'https://dir.test/search?city=springfield';
    const was = applied('most experienced', 'sort label "Sort: Experience, high to low"');
    context.requirements = [was];

    expect(mergeRequirements(context, [pending('most experienced')])).toEqual([pending('most experienced')]);

    // A second plan may not reopen the same requirement, even while the page still does not show it.
    context.requirements = [was];
    expect(mergeRequirements(context, [pending('most experienced')])[0].status).toBe('applied');
  });

  it('leaves a new requirement, one the planner marks applied, and one it marks not_available alone', () => {
    const context = sorted();
    const incoming = [pending('within 10 miles'), applied('most experienced', 'sort label "Sort: Experience, high to low"'), { requirement: 'open now', status: 'not_available' as const }];
    expect(mergeRequirements(context, incoming)).toEqual(incoming);
  });
});

describe('requirementKey', () => {
  it('reads a reworded requirement as the same one', () => {
    expect(requirementKey('most experienced agent (Years of Experience filter needs to be applied)')).toBe(requirementKey('Most experienced agent'));
    expect(requirementKey('price $10-20')).not.toBe(requirementKey('price $30-40'));
  });
});

describe('appliedOnPage', () => {
  it('names the applied requirements this page shows, and nothing when the page was not read', () => {
    const context = contextOnPage(['Results', 'Sort: Experience, high to low']);
    (context.promptState as BrowserState).url = 'https://dir.test/search?city=springfield';
    const sort = { requirement: 'most experienced', status: 'applied' as const, evidence: 'sort label "Sort: Experience, high to low"' };
    const gone = { requirement: 'open now', status: 'applied' as const, evidence: 'chip "Open now"' };
    expect(appliedOnPage(context, [sort, gone, { requirement: 'in stock', status: 'pending' as const }])).toEqual([sort]);

    context.promptState = undefined;
    expect(appliedOnPage(context, [sort])).toEqual([]);
  });
});

describe('answerGaps', () => {
  it('flags an answer that says the results are on the page without naming any of them', () => {
    expect(answerGaps('See Nissan and Honda cars for sale near Kentwood, MI 49512 on CarMax.', 'Nissan and Honda cars are displayed for sale near Kentwood, MI 49512 on CarMax.')[0]).toMatch(/without naming/);
    expect(answerGaps('Find a large van for sale from the year 2024 or newer with up to 10,000 miles.', 'Successfully found large vans for sale from 2024 or newer with up to 10,000 miles. The filters have been applied and the results are displayed on the page.')[0]).toMatch(/without naming/);
    // A count of the results is not the results.
    expect(answerGaps('Search for papers related to reinforcement learning on arxiv.', 'Successfully searched for papers related to reinforcement learning on arxiv. The search returned 67,163 results.')[0]).toMatch(/without naming/);
  });

  it('passes an answer that names what the page showed', () => {
    expect(answerGaps('See Nissan and Honda cars for sale near Kentwood, MI 49512.', 'Nissan Rogue, $18,998; Honda Civic, $21,499.')).toEqual([]);
    expect(answerGaps('Find a large van for sale from 2024 or newer.', 'Found a 2025 Ford Transit 350 for $52,410.')).toEqual([]);
  });

  it('flags a task that asks for a value answered without one', () => {
    expect(answerGaps('Find the price of a full groom for a large dog.', 'Full grooming is offered at the Petco Grooming Salon.')[0]).toMatch(/asks for price/);
    expect(answerGaps('Find out how many assists Chris Paul averages this season.', 'Chris Paul is averaging assists this season.')[0]).toMatch(/asks for how many/);
    expect(answerGaps('Find the price of a full groom for a large dog.', 'A full groom for a large dog costs $85.')).toEqual([]);
  });

  it('accepts an answer that says plainly the page does not give it, and a task that asks for no value', () => {
    expect(answerGaps('Find the price of a full groom for a large dog.', 'The salon page does not list a price for a full groom.')).toEqual([]);
    expect(answerGaps('Find reviews of the Nest doorbell.', 'No reviews were found for the Nest doorbell.')).toEqual([]);
    // An action task carries no value to report and claims nothing was found.
    expect(answerGaps('Add a Bose speaker to the cart.', 'The Bose speaker has been added to the cart.')).toEqual([]);
    expect(answerGaps('', 'Anything at all.')).toEqual([]);
  });

  it('flags a part of a several-part task the answer says nothing about', () => {
    const task = 'Find the eligibility for child benefit and how to claim it';
    expect(answerGaps(task, 'You qualify if you are responsible for a child under 16 and live in the UK.')[0]).toMatch(/says nothing about this part.*how to claim/);
    expect(answerGaps(task, 'You qualify for a child under 16. To claim, fill in form CH2 and post it.')).toEqual([]);
    // Said even when nothing was found, so the answer covers the whole task.
    expect(answerGaps('Add Elevate at Chicago to favorites and show a virtual tour.', 'Elevate at Chicago was not found in the search results.')[0]).toMatch(/virtual tour/);
  });

  it('reads a conjunction inside one description as one thing asked for', () => {
    // "whose ..." goes on describing the child; it does not ask for a second thing.
    expect(answerGaps("See the prediction about the girl's height, whose height at seven years is 4 feet and whose weight is 55 lbs.", "The girl's predicted height at age 18 is 5 ft. 4 in.")).toEqual([]);
    expect(answerGaps('Find out the cold and flu forecast for Champaign', 'The cold and flu forecast for Champaign is low this week.')).toEqual([]);
  });
});

describe('pricesOutsideTaskRange', () => {
  it('flags an answer whose prices are all outside the stated range', () => {
    expect(pricesOutsideTaskRange('Add 5 bottles priced between $15 and $20 to the cart', 'Added 2020 Zinfandel at $9.99 each')).toBe(true);
    expect(pricesOutsideTaskRange('a laptop under $500', 'The Acme laptop costs $649.')).toBe(true);
    expect(pricesOutsideTaskRange('a ring over $1,000', 'Found a ring for $850.')).toBe(true);
  });
  it('leaves answers with a price inside the range, or none, alone', () => {
    expect(pricesOutsideTaskRange('between $15 and $20', 'Added a wine at $17.99 ($89.95 for 5)')).toBe(false);
    expect(pricesOutsideTaskRange('between $15 and $20', 'Added the wine to the cart')).toBe(false);
    expect(pricesOutsideTaskRange('Find the cheapest flight', 'It costs $99.')).toBe(false);
  });
});

describe('endsOnBlockedPage', () => {
  it('flags a block page unless the answer says so', () => {
    const page = contextOnPage(['403 Forbidden', 'You do not have permission to access this page']);
    expect(endsOnBlockedPage(page, 'Found a vet near you.')).toBe(true);
    expect(endsOnBlockedPage(page, 'The site blocked access with a 403, so I could not search.')).toBe(false);
    expect(endsOnBlockedPage(contextOnPage(['Welcome']), 'Done.')).toBe(false);
  });
});

describe('endsOnOpenedPanel', () => {
  const after = (name: string, label: string) => {
    const context = contextOnPage(['Results']);
    context.lastAct = { name, label };
    return context;
  };
  it('flags a task that ends right after opening a filter or sort panel', () => {
    expect(endsOnOpenedPanel(after('click_element', 'Filter Results'))).toBe(true);
    expect(endsOnOpenedPanel(after('click_element', 'Sort by'))).toBe(true);
    expect(endsOnOpenedPanel(after('click_element', 'More filters'))).toBe(true);
  });
  it('leaves a task that chose something, or did nothing yet', () => {
    expect(endsOnOpenedPanel(after('click_element', 'Size 4-L'))).toBe(false);
    expect(endsOnOpenedPanel(after('click_element', 'Apply filters'))).toBe(false);
    expect(endsOnOpenedPanel(contextOnPage(['x']))).toBe(false);
  });
});

describe('endsOnUnsubmittedChoice', () => {
  it('flags a task whose last act was a dropdown pick, not one that went on to press a button', () => {
    const picked = contextOnPage(['Results']);
    picked.lastAct = { name: 'select_dropdown_option', label: '50 miles' };
    expect(endsOnUnsubmittedChoice(picked)).toBe(true);
    const pressed = contextOnPage(['Results']);
    pressed.lastAct = { name: 'click_element', label: 'SEARCH' };
    expect(endsOnUnsubmittedChoice(pressed)).toBe(false);
  });
});

describe('false verdicts found in live runs', () => {
  const applied = (requirement: string, evidence: string) => ({ requirement, status: 'applied' as const, evidence });
  const at = (context: AgentContext, url: string) => {
    (context.promptState as BrowserState).url = url;
    return context;
  };

  it('does not count the task limit repeated in the answer as a price inside it', () => {
    const task = 'Add a 2020 US dry red wine priced $15-$20 to the cart';
    expect(pricesOutsideTaskRange(task, 'Added a $9.99 bottle, the closest to your $15-$20 range.')).toBe(true);
    expect(pricesOutsideTaskRange('Find a lamp under $50', 'The Brass lamp costs $60; nothing is under $50.')).toBe(true);
    expect(pricesOutsideTaskRange(task, 'Added the Merlot at $17, inside your $15-$20 range.')).toBe(false);
    // An item priced exactly at a bound is a price, not an echo.
    expect(pricesOutsideTaskRange(task, 'Added the Merlot for $15.')).toBe(false);
  });

  it('does not read the user’s own "no …" repeated back as nothing found', () => {
    const task = 'I am 70 with no health conditions, or caring for someone with one. Which benefits can I get?';
    const answer = 'As you have no health conditions, or care for anyone, these are available: Pension Credit of £218.';
    const read = contextOnPage(['Pension Credit']);
    read.nSteps = 3;
    expect(unbackedValues(read, answer, false, task)).toEqual(['218']);
    expect(answerGaps('I have no car. Show me the benefits list', 'As you have no car, results are displayed.')).toHaveLength(1);
    // A verdict in the agent's own words is still one.
    expect(unbackedValues(read, 'No benefits of £218 are available.', false, task)).toEqual([]);
  });

  it('keeps evidence seen on an earlier page of the task, but not once the same listing lost it', () => {
    const filtered = applied('size 4', 'URL has size=4');
    const context = at(contextOnPage(['Lockers']), 'https://post.test/find?size=4');
    mergeRequirements(context, [filtered]);
    notePageSeen(context);
    expect(staleRequirements(at(context, 'https://post.test/office/12'), [filtered])).toEqual([]);
    expect(requirementProblem(context, filtered)).toBeNull();
    expect(staleRequirements(context, [applied('open late', 'chip "Open late"')])).toHaveLength(1);
    // A go_back to the same listing without the filter: gone.
    at(context, 'https://post.test/find');
    notePageSeen(context);
    expect(staleRequirements(context, [filtered])).toEqual([filtered]);
  });

  it('is not excused by a page seen before the filter was applied', () => {
    const red = applied('Colour: Red', 'checkbox "Red" is checked');
    const context = at(contextOnPage(['Red Blue']), 'https://shop.test/');
    notePageSeen(context);
    at(context, 'https://shop.test/search?q=shoes&color=Red');
    context.promptState = contextOnPage(['checkbox "Red" is checked']).promptState!;
    at(context, 'https://shop.test/search?q=shoes&color=Red');
    mergeRequirements(context, [red]);
    notePageSeen(context);
    context.promptState = contextOnPage(['Shoes']).promptState!;
    expect(staleRequirements(at(context, 'https://shop.test/search?q=shoes'), [red])).toEqual([red]);
  });

  it('keeps the honest verdict of an answer when the task words it', () => {
    const task = 'Find a lamp under 20 euros; if there is no match, say so.';
    const context = contextOnPage([]);
    context.ledger.recordRoute('click_element', { url: 'https://shop.test/', text: '' }, { url: 'https://shop.test/search?q=lamp', text: 'No results found' });
    expect(absenceUnderexplored(context, 'No match was found.', 2, task)).toBe(true);
  });

  it('matches evidence as whole tokens, not inside a longer value', () => {
    const context = at(contextOnPage(['Blocked. Price $10.99']), 'https://shop.test/blocked?id=10558849');
    const ten = applied('10 results per page', 'dropdown shows "10"');
    expect(appliedOnPage(context, [ten])).toEqual([]);
    expect(staleRequirements(context, [ten])).toEqual([ten]);
    expect(appliedOnPage(at(context, 'https://shop.test/list?show=10'), [ten])).toEqual([ten]);
  });

  it('counts a value picked from a list and submitted as applied by the site', () => {
    const airport = applied('Airport: Raleigh-Durham International Airport', 'Results for Raleigh-Durham International Airport');
    const form = 'https://awt.test/';
    const step = (url: string, name: string, args: object) =>
      new AgentStepRecord(JSON.stringify({ action: [{ [name]: args }] }), [new ActionResult({ executed: true })], {
        url,
        title: '',
        tabs: [],
        interactedElements: [],
      });
    const run = (...steps: AgentStepRecord[]) => {
      const context = at(contextOnPage(['Results for', 'Raleigh-Durham International Airport']), `${form}Report`);
      context.history.history.push(...steps);
      return requirementProblem(context, airport);
    };
    const typed = step(form, 'input_text', { index: 1, text: 'Raleigh-Durham', submit: true });
    const picked = step(form, 'click_element', { index: 2, target: 'Raleigh-Durham International Airport' });
    expect(run(typed, picked)).toBeNull();
    expect(run(step(form, 'select_dropdown_option', { index: 1, text: 'Raleigh-Durham International Airport' }))).toBeNull();
    // The requirement names the choice in its own word order (live Haiku run: "airport Raleigh-Durham International").
    const reordered = applied('airport Raleigh-Durham International', '"Results for" "Raleigh-Durham International Airport" on the report');
    const runReordered = (...steps: AgentStepRecord[]) => {
      const context = at(contextOnPage(['Results for', 'Raleigh-Durham International Airport']), `${form}Report`);
      context.history.history.push(...steps);
      return requirementProblem(context, reordered);
    };
    expect(runReordered(step(form, 'input_text', { index: 1, text: 'Raleigh' }), picked)).toBeNull();
    // A choice that leaves out a word the requirement names is not that requirement.
    expect(runReordered(step(form, 'select_dropdown_option', { index: 1, text: 'Raleigh Executive Airport' }))).toBe('search-only');
    // Typed only; picked and never submitted; a result clicked after a search: still the search's own words.
    expect(run(typed)).toBe('search-only');
    // A suggestion under a search box only completes the query: still a search.
    const query = step(form, 'input_text', { index: 1, text: 'Raleigh-Durham' });
    query.result[0].interactedElement = { tagName: 'input', attributes: { type: 'search' } } as never;
    expect(run(query, picked)).toBe('search-only');
    expect(run(step(`${form}Report`, 'select_dropdown_option', { index: 1, text: 'Raleigh-Durham International Airport' }))).toBe('search-only');
    expect(run(typed, step(`${form}search`, 'click_element', { index: 2, target: 'Raleigh-Durham International Airport' }))).toBe('search-only');
    // One picked bound does not stand for a range.
    const context = at(contextOnPage(['2012']), `${form}Report`);
    context.history.history.push(step(form, 'select_dropdown_option', { index: 1, text: '2012' }));
    expect(requirementProblem(context, applied('year 2004 to 2012', '2012 shown in results'))).toBe('search-only');
  });
});

describe('answerAnchors', () => {
  it('takes names before numbers, ends a name at its sentence, and skips the task\'s own words and the sources', () => {
    const anchors = answerAnchors(
      'The second stop is the Grizzly & Wolf Discovery Center. The ticket costs $22.\n\nSources:\n1. [Yellowstone National Park to Las Vegas Drive](https://x.test/)',
      'What is the second stop from Yellowstone National Park to Las Vegas?',
    );
    expect(anchors[0]).toBe('grizzly & wolf discovery center');
    expect(anchors).not.toContain('yellowstone national park');
    expect(anchors.some(anchor => anchor.includes('. the'))).toBe(false);
    expect(anchors).toContain('22');
  });
});

describe('reportsRefusal', () => {
  const answer = 'Amazon blocked further access with a verification challenge.';
  const context = (asked: string[]) => {
    const made = contextOnPage(['Check the box to continue.', 'I am human', 'Continue shopping']);
    const transcript = asked.map(question => ({ type: 'turn_ai', message: { tool_calls: [{ name: 'ask_human', args: { question } }] } }));
    (made as unknown as { messageManager: unknown }).messageManager = { getTranscript: () => transcript };
    return made;
  };
  it('takes a verification check still on the page as the end only once the user was asked to pass it', () => {
    expect(reportsRefusal(context(['Please solve the verification challenge on the page.']), answer)).toBe(true);
    expect(reportsRefusal(context(['Which colour do you want?']), answer)).toBe(false);
    expect(reportsRefusal(context(['Please solve the verification challenge on the page.']), 'Added to your cart.')).toBe(false);
  });
});

describe('evidence that is right but was sent back', () => {
  const on = (lines: string[], url: string, title: string) => {
    const context = contextOnPage(lines);
    Object.assign(context.promptState as BrowserState, { url, title });
    return context;
  };
  it('finds a quoted title whose words a filter only put in another order', () => {
    const item = { requirement: 'zip code 85747', status: 'applied' as const, evidence: '"85747, AZ Homes for Sale"' };
    const page = (title: string) => on(['12 homes'], 'https://homes.test/list', title);
    expect(requirementProblem(page('Homes for Sale in 85747, AZ'), item)).toBeNull();
    expect(requirementProblem(page('Homes for Sale in 85701, AZ'), item)).toBe('stale');
  });
  it('asks for a sort control for "cheapest" only where a page of the task offers one', () => {
    const item = { requirement: 'cheapest', status: 'applied' as const, evidence: 'The 11-inch model at $669.00 is the lowest price of the list' };
    const plain = on(['Tablet $669.00', 'Tablet $749.00'], 'https://shop.test/refurbished', 'Refurbished');
    notePageSeen(plain);
    expect(requirementProblem(plain, item)).toBeNull();
    const sortable = on(['Sort by: Featured', 'Tablet $669.00'], 'https://shop.test/list', 'Tablets');
    notePageSeen(sortable);
    expect(requirementProblem(sortable, item)).toBe('inexact');
  });
});

describe('a sort the task pressed', () => {
  const item = { requirement: 'most replies of all time', status: 'applied' as const, evidence: 'The Banter Thread / 5519 replies' };
  const after = (target: string) => {
    const context = contextOnPage(['Sort', 'The Banter Thread 5519 replies']);
    context.history = {
      history: [
        new AgentStepRecord(JSON.stringify({ action: [{ click_element: { index: 1, target } }] }), [new ActionResult({ executed: true })], { url: 'https://forum.test/', title: '', tabs: [], interactedElements: [] }),
      ],
    } as unknown as AgentContext['history'];
    notePageSeen(context);
    return requirementProblem(context, item);
  };
  it('is evidence for the superlative it names, and another click is not', () => {
    expect(after('Replies')).toBeNull();
    expect(after('The Banter Thread')).toBe('inexact');
  });
});

describe('controlFor', () => {
  it('names the short control that says what the requirement says, and nothing looser', () => {
    const context = contextOnPage(['Courses']);
    const node = (tagName: string, label: string, attributes = {}) => ({ tagName, attributes, getAllTextTillNextClickableElement: () => label });
    Object.assign(context.promptState as BrowserState, {
      selectorMap: new Map([
        [3, node('button', 'python for beginners')],
        [4, node('a', 'Level')],
        [17, node('button', 'Level')],
        [18, node('button', 'Sort by')],
      ]),
    });
    const need = (requirement: string) => controlFor(context, { requirement, status: 'applied', evidence: 'Beginner shown in the results' });
    expect(need('beginner level')).toBe('[17] "Level"');
    expect(need('cheapest')).toBe('[18] "Sort by"');
    expect(need('in Spanish')).toBeNull();
    // A menu item of the same name filters nothing.
    const menu = { tagName: 'nav', attributes: {}, parent: null };
    Object.assign(context.promptState as BrowserState, { selectorMap: new Map([[2, { ...node('button', 'Level'), parent: menu }]]) });
    expect(need('beginner level')).toBeNull();
  });
});

describe('skippedControls', () => {
  const box = (label: string) => ({ tagName: 'input', attributes: { type: 'checkbox', 'aria-label': label }, getAllTextTillNextClickableElement: () => '' });
  const seen = (url = 'https://uni.test/classes?q=cs') => {
    const context = contextOnPage(['Classes']);
    context.requirements = [{ requirement: 'graduate-level', status: 'pending', evidence: '' }];
    Object.assign(context.promptState as BrowserState, { url, selectorMap: new Map([[145, box('Graduate (637)')]]) });
    rememberControls(context);
    // Scrolled on: the filter is no longer in view.
    Object.assign(context.promptState as BrowserState, { selectorMap: new Map() });
    return context;
  };
  const claim = (evidence: string) => [{ requirement: 'graduate-level', status: 'applied' as const, evidence }];

  it('names a filter that was seen, scrolled away and never used', () => {
    expect(skippedControls(seen(), claim('"CS 289A", "CS 294"'))).toEqual(['"Graduate (637)" for "graduate-level"']);
  });

  it('says nothing when it was used, the evidence names a control, or the page is another one', () => {
    const used = seen();
    forgetControl(used, 'Graduate (12)');
    expect(skippedControls(used, claim('"CS 289A"'))).toEqual([]);
    expect(skippedControls(seen(), claim('Graduate checked'))).toEqual([]);
    const elsewhere = seen();
    (elsewhere.promptState as BrowserState).url = 'https://uni.test/classes/289a';
    expect(skippedControls(elsewhere, claim('"CS 289A"'))).toEqual([]);
  });
});

describe('sortReset', () => {
  const list = (context: AgentContext, button: string, url = 'https://shop.test/swimsuits?size=l') => {
    Object.assign(context.promptState as BrowserState, { url, selectorMap: new Map([[57, { tagName: 'button', attributes: {}, getAllTextTillNextClickableElement: () => button }]]) });
    rememberControls(context);
    return sortReset(context);
  };
  const sorted = (requirement: string, shownAs: string, opener = 'Bestselling') => {
    const context = contextOnPage(['Swimsuits']);
    context.requirements = [{ requirement, status: 'applied', evidence: 'sorted' }];
    list(context, opener);
    noteSortChosen(context, opener, 'Price - Low to High');
    expect(list(context, shownAs)).toBeNull();
    return context;
  };

  it('names the sort a filter put back to the default', () => {
    expect(list(sorted('lowest price', 'Price - Low to High'), 'Bestselling')).toBe('price - low to high');
    expect(list(sorted('lowest price', 'Sort by: Price - Low to High', 'Sort by: Featured'), 'Sort by: Featured')).toBe('price - low to high');
  });

  it('says nothing for a button that never shows the choice, one scrolled away, another page, or a task without an extreme', () => {
    expect(list(sorted('lowest price', 'Sort', 'Sort'), 'Sort')).toBeNull();
    expect(list(sorted('lowest price', 'Price - Low to High'), 'Filters')).toBeNull();
    expect(list(sorted('lowest price', 'Price - Low to High'), 'Bestselling', 'https://shop.test/hats')).toBeNull();
    expect(list(sorted('black', 'Price - Low to High'), 'Bestselling')).toBeNull();
  });
});

describe('unsortedExtreme', () => {
  const judged = (lines: string[], requirement: string, evidence: string) => unsortedExtreme(contextOnPage(lines), [{ requirement, status: 'applied', evidence }]);

  it('names an extreme judged from one page of a long unsorted list', () => {
    expect(judged(['689 results for robots', '303 results'], 'most viewed', '"5.5M plays" for this talk')).toEqual({ requirement: 'most viewed', count: 689 });
    expect(judged(['1,500+ homes'], 'cheapest apartment', '$2,000/mo')?.count).toBe(1500);
  });

  it('says nothing for a sorted list, a short one, a page without a count, or no extreme', () => {
    expect(judged(['303 results'], 'most viewed', 'Sort by: Most viewed')).toBeNull();
    expect(judged(['303 results'], 'most viewed', 'sort=views')).toBeNull();
    expect(judged(['12 results'], 'most viewed', '5.5M plays')).toBeNull();
    expect(judged(['A talk'], 'most viewed', '5.5M plays')).toBeNull();
    expect(judged(['303 results'], 'at least 4 stars', '4.5 stars')).toBeNull();
  });

  it('counts an extreme only the task names, and a list of 23 that has its own sort', () => {
    const list = (lines: string[], task: string, requirements: { requirement: string; status: 'applied' | 'pending'; evidence?: string }[] = [], sort = true) => {
      const context = contextOnPage(lines);
      if (sort) Object.assign(context.promptState as BrowserState, { selectorMap: new Map([[9, { tagName: 'button', attributes: {}, getAllTextTillNextClickableElement: () => 'Sort by: Relevance' }]]) });
      return unsortedExtreme(context, requirements, task);
    };
    const signed = [{ requirement: 'signed', status: 'applied' as const, evidence: '"Signed" filter' }];
    expect(list(['23 results'], 'Find the lowest-priced signed copy', signed)).toEqual({ requirement: 'lowest-priced', count: 23 });
    expect(list(['23 results'], 'Find the lowest-priced signed copy', signed, false)).toBeNull();
    expect(list(['8 results'], 'Find the lowest-priced signed copy', signed)).toBeNull();
    expect(list(['23 results'], 'Find a signed copy', signed)).toBeNull();
    expect(list(['23 results'], 'Find the lowest-priced copy', [{ requirement: 'lowest price', status: 'applied', evidence: 'Sort by: Lowest price' }])).toBeNull();
  });
});

describe('unpressedApply', () => {
  const node = (tagName: string, label: string, attributes = {}) => ({ tagName, attributes, getAllTextTillNextClickableElement: () => label });
  const after = (name: string, label: string, button: string) => {
    const context = contextOnPage(['Filters']);
    Object.assign(context.promptState as BrowserState, { selectorMap: new Map([[5, node('input', 'Pool', { type: 'checkbox' })], [6, node('a', 'Brass lamp')], [67, node('button', button)]]) });
    context.lastAct = { name, label };
    return unpressedApply(context);
  };

  it('names the panel button left waiting after boxes were ticked, and no other button', () => {
    for (const button of ['See 0 Homes', 'Show 1,204 results', 'View results', 'Apply', 'Apply filters']) expect(after('fill_form', '', button)).toBe(`[67] "${button}"`);
    expect(after('click_element', 'Pool', 'See 12 Homes')).toBe('[67] "See 12 Homes"');
    expect(after('click_element', 'See 12 Homes', 'See 12 Homes')).toBeNull();
    expect(after('click_element', 'Brass lamp', 'Apply')).toBeNull();
    // Off screen it belongs to some other part of the page.
    expect(after('scroll', '', 'Save location')).toBeNull();
    const context = contextOnPage(['Location']);
    Object.assign(context.promptState as BrowserState, { selectorMap: new Map([[88, { ...node('button', 'Save location'), isInViewport: true }]]) });
    expect(unpressedApply(context)).toBe('[88] "Save location"');
    for (const button of ['Show 24 more', 'View 12 comments', 'Apply for this job', 'See details']) expect(after('fill_form', '', button)).toBeNull();
  });
});

describe('unopenedSections', () => {
  it('names the closed sections nobody opened, not a site menu or one already used', () => {
    const node = (label: string, attributes = {}, parent?: unknown) => ({ tagName: 'button', attributes: { 'aria-expanded': 'false', ...attributes }, parent, getAllTextTillNextClickableElement: () => label });
    const context = contextOnPage(['Jobs']);
    context.recentActions = ['click_element {"target":"Who can apply"}'];
    Object.assign(context.promptState as BrowserState, { selectorMap: new Map([
      [1, node('Pay')], [2, node('Job type')], [3, node('Who can apply')], [4, node('Location', { 'aria-expanded': 'true' })], [5, node('Help', {}, { tagName: 'nav', attributes: {} })], [6, node('Sign in')], [7, node('Show 2 more')], [8, { ...node('Keywords'), tagName: 'input' }],
    ]) });
    expect(unopenedSections(context)).toEqual(['Pay', 'Job type']);
  });
});

describe('ADD_TO_CART_BUTTON', () => {
  it('knows the button from a link to the cart', () => {
    for (const label of ['Add to cart', 'Add to Bag', 'Add item to basket', 'Add to cart - $50', 'Add "KIVIK Sofa" to cart', 'Add Blue mug, 2 pack to your shopping bag']) expect(ADD_TO_CART_BUTTON.test(label)).toBe(true);
    for (const label of ['Cart', 'Go to cart', 'Remove from cart', 'Add to wishlist']) expect(ADD_TO_CART_BUTTON.test(label)).toBe(false);
  });
});

describe('unusedControls before the cart', () => {
  it('names the sort still to be used, never the cart itself', () => {
    const context = contextOnPage(['Sofas']);
    const button = (label: string) => ({ tagName: 'button', attributes: { 'aria-label': label }, getAllTextTillNextClickableElement: () => '' });
    context.requirements = [{ requirement: 'cheapest', status: 'pending', evidence: '' }, { requirement: 'add to cart', status: 'pending', evidence: '' }];
    Object.assign(context.promptState as BrowserState, { selectorMap: new Map([[3, button('Sort')], [7, button('Add to cart')]]) });
    expect(unusedControls(context, 'Add "Oslo sofa" to cart')).toEqual(['"cheapest": [3] "Sort"']);
  });
});

describe('a planned control and a box left unticked', () => {
  const at = (tagName: string, label: string, attributes: Record<string, string> = {}) => ({ tagName, attributes, getAllTextTillNextClickableElement: () => label });
  const page = (...nodes: ReturnType<typeof at>[]) => {
    const context = contextOnPage(['58 engineer jobs. Full-time. Permanent.']);
    Object.assign(context.promptState as BrowserState, { selectorMap: new Map(nodes.map((node, i) => [i + 1, node])) });
    return context;
  };
  it('sees that the plan starts with a control of this page, until it was used', () => {
    const context = page(at('button', 'Job type'), at('a', 'Electronics Engineer'));
    expect(plansControl(context, "Click the 'Job type' filter button to select permanent jobs.")).toBe(true);
    expect(plansControl(context, "Click the 'Electronics Engineer' result.")).toBe(false);
    expect(plansControl(context, 'Read the closing date.')).toBe(false);
    context.recentActions = ['click_element {"target":"Job type"}'];
    expect(plansControl(context, "Click the 'Job type' filter button.")).toBe(false);
  });
  it('knows a plan to go somewhere from one to look here', () => {
    expect(plansMove('Open the second job and check its appointment type')).toBe(true);
    expect(plansMove('Return to the results list')).toBe(true);
    expect(plansMove('Read the opening hours')).toBe(false);
  });
  it('gives a list back with the filters a typed address left out, and never undoes a change', () => {
    const context = page(at('a', 'Item'));
    context.promptState!.url = 'https://homes.test/item/7';
    context.history = { history: [{ state: { url: 'https://homes.test/list?beds=2&must=garden' } }, { state: { url: 'https://homes.test/item/7' } }] } as never;
    expect(filteredList(context, 'https://homes.test/list?beds=2')).toBe('https://homes.test/list?beds=2&must=garden');
    expect(filteredList(context, 'https://homes.test/list?beds=3')).toBeNull();
    expect(filteredList(context, 'https://homes.test/list')).toBeNull();
    expect(filteredList(context, 'https://homes.test/list?beds=2&must=garden')).toBeNull();
    context.history = { history: [{ state: { url: 'https://homes.test/list?beds=2&page=3' } }] } as never;
    expect(filteredList(context, 'https://homes.test/list?beds=2')).toBeNull();
    context.history = { history: [{ state: { url: 'https://homes.test/list?beds=2&must=garden' } }] } as never;
    expect(filteredList(context, 'https://homes.test/other?beds=2')).toBeNull();
  });
  it('names the box for a requirement judged from the items, not one already ticked or filtered', () => {
    const jobs = [{ requirement: 'full-time jobs', status: 'applied' as const, evidence: '"Full-time" on job listings' }];
    expect(untickedChoices(page(at('input', 'Full-time (58)', { type: 'checkbox' })), jobs)).toEqual(['[1] "Full-time (58)" for "full-time jobs"']);
    expect(untickedChoices(page(at('input', 'Full-time (58)', { type: 'checkbox', checked: 'true' })), jobs)).toEqual([]);
    expect(untickedChoices(page(at('button', 'Work schedule')), jobs)).toEqual([]);
  });
});

describe('oppositeChosen', () => {
  const form = (chosen: string) => ({
    selectorMap: new Map(['One way', 'Return', 'Search'].map((label, i) => [i + 9, { attributes: label === chosen ? { highlighted: 'true' } : {}, getAllTextTillNextClickableElement: () => label }])),
  }) as unknown as BrowserState;
  it('names the option the task means when its opposite is selected, and stays quiet otherwise', () => {
    expect(oppositeChosen(form('Return'), 'Find one-way ferries to Crete')).toBe('[9] "One way", not "Return"');
    expect(oppositeChosen(form('One way'), 'Book a round trip to Rome')).toBe('[10] "Return", not "One way"');
    expect(oppositeChosen(form('One way'), 'Find one-way ferries to Crete')).toBeNull();
    expect(oppositeChosen(form('Return'), 'Find ferries to Crete')).toBeNull();
    expect(oppositeChosen(form('Return'), 'Is one way cheaper than a return ticket?')).toBeNull();
  });
});

describe('saidNotGiven', () => {
  it('names what the page says when a value is saved for something it does not give', () => {
    const context = contextOnPage(['Deposit: £1,326 Council Tax: Ask agent PROPERTY TYPE Terraced']);
    expect(saidNotGiven(context, 'Deposit: £1,326, Council Tax Band: B')).toBe('council tax: ask agent');
    expect(saidNotGiven(context, 'Deposit: £1,326, Council Tax Band: not given')).toBeNull();
    expect(saidNotGiven(contextOnPage(['Council Tax Band B, EPC C. Council Tax: Ask agent']), 'Council Tax Band: B')).toBeNull();
  });
});

describe('savedBefore', () => {
  it('knows the same facts in other words, and lets a new number or a new thing through', () => {
    const saved = ['Property 1: Newborough Street, York, rent £1,150, deposit £1,326 — "Newborough Street" — https://a.test'];
    expect(savedBefore(saved, 'Newborough Street, York: rent £1,150; deposit £1,326')).toBe(true);
    expect(savedBefore(saved, 'Horner Street, York: rent £1,250, deposit £1,250')).toBe(false);
    expect(savedBefore(saved, 'Newborough Street has gas central heating, a cellar and parking, rent £1,150')).toBe(false);
    expect(savedBefore([], 'rent £1,150 in York today')).toBe(false);
  });
});

describe('unusedControls after a choice was made in a menu', () => {
  it('knows the menu again by its name, whatever count it shows now', () => {
    const context = contextOnPage(['Headphones']);
    context.requirements = [{ requirement: 'Sony brand', status: 'pending', evidence: '' }];
    Object.assign(context.promptState as BrowserState, { selectorMap: new Map([[25, { tagName: 'button', attributes: {}, getAllTextTillNextClickableElement: () => 'Brand (1)' }]]) });
    expect(unusedControls(context, 'WH-1000XM4C')).toEqual(['"Sony brand": [25] "Brand (1)"']);
    context.recentActions = ['click_element {"target":"Brand"}'];
    expect(unusedControls(context, 'WH-1000XM4C')).toEqual([]);
    // A sort button names what was chosen in its menu.
    context.requirements = [{ requirement: 'highest-rated first', status: 'pending', evidence: '' }];
    Object.assign(context.promptState as BrowserState, { selectorMap: new Map([[45, { tagName: 'button', attributes: {}, getAllTextTillNextClickableElement: () => 'Sort Highest Rated' }]]) });
    expect(unusedControls(context, 'QN90F')).toEqual(['"highest-rated first": [45] "Sort Highest Rated"']);
    context.recentActions.push('click_element {"target":"Highest Rated"}');
    expect(unusedControls(context, 'QN90F')).toEqual([]);
  });
});

describe('unusedControls with a closed filter panel', () => {
  it('knows a link of the site menu, which is no item of a list', () => {
    const nav = { tagName: 'nav', attributes: {}, parent: null };
    const link = (parent: unknown) => ({ tagName: 'a', attributes: {}, parent: { tagName: 'ul', attributes: {}, parent } }) as unknown as Parameters<typeof inPageFrame>[0];
    expect(inPageFrame(link(nav))).toBe(true);
    expect(inPageFrame(link(null))).toBe(false);
  });

  it('names the panel for a condition no control in view applies, until the panel was opened', () => {
    const context = contextOnPage(['Homes to rent']);
    const button = (label: string, attributes = {}) => ({ tagName: 'button', attributes, getAllTextTillNextClickableElement: () => label });
    const show = (filters: unknown) => Object.assign(context.promptState as BrowserState, { selectorMap: new Map([[62, filters], [75, button('Hazel Grove')]]) });
    context.requirements = ['garden', 'newest first', 'add to cart'].map(requirement => ({ requirement, status: 'pending' as const, evidence: '' }));
    show(button('Filters (3)'));
    expect(unusedControls(context, 'Hazel Grove')).toEqual(['"garden": [62] "Filters (3)"']);
    expect(unusedControls(context, 'reset filters')).toEqual([]);
    show(button('Filters (3)', { 'aria-expanded': 'true' }));
    expect(unusedControls(context, 'Hazel Grove')).toEqual([]);
    show(button('Filters (3)'));
    context.recentActions = ['click_element {"target":"Filters (3)"}'];
    expect(unusedControls(context, 'Hazel Grove')).toEqual([]);
  });
});

describe('unusedControls on an empty list', () => {
  it('lets another link be opened when the list says it holds nothing', () => {
    const filter = { tagName: 'button', attributes: {}, getAllTextTillNextClickableElement: () => 'Filters (3)' };
    const named = (text: string) => {
      const context = contextOnPage([text]);
      Object.assign(context.promptState as BrowserState, { selectorMap: new Map([[34, filter]]) });
      context.requirements = [{ requirement: '256 GB storage', status: 'pending', evidence: '' }];
      return unusedControls(context, 'iPhone 15').length;
    };
    expect(named('0 products')).toBe(0);
    expect(named('10 products')).toBe(1);
    expect(named('0 items in your basket, 24 products')).toBe(1);
    expect(named('Phones')).toBe(1);
  });
});

describe('a requirement that is something to do', () => {
  it('is not judged as a filter, and its button is never named as the control to use', () => {
    const context = contextOnPage(['Your order']);
    const cart = { tagName: 'button', attributes: { 'aria-label': 'Add to cart' }, getAllTextTillNextClickableElement: () => '' };
    Object.assign(context.promptState as BrowserState, { selectorMap: new Map([[89, cart]]) });
    const added = { requirement: 'add to cart', status: 'applied' as const, evidence: 'Item added to cart dialog visible' };
    expect(requirementProblems(context, [added])).toEqual([]);
    expect(controlFor(context, added)).toBeNull();
    // A filter that reads the same way is still judged.
    expect(requirementProblems(context, [{ ...added, requirement: 'size large' }])).toHaveLength(1);
  });
});

describe('filters once the cart is open', () => {
  it('are not missed there, and still are on the listing', () => {
    const vintage = { requirement: 'vintage 2020', status: 'applied' as const, evidence: '"2020 (2)" checkbox checked' };
    const on = (url: string) => {
      const context = contextOnPage(['Your wine']);
      Object.assign(context.promptState as BrowserState, { url });
      return staleRequirements(context, [vintage]);
    };
    expect(on('https://wine.test/cart')).toEqual([]);
    expect(on('https://wine.test/list')).toEqual([vintage]);
  });
});

describe('a bound that reads like an extreme', () => {
  const applied = (requirement: string, evidence: string) => inexactFilterEvidence([{ requirement, status: 'applied', evidence }]).length;

  it('is judged by its number, not by a sort', () => {
    expect(applied('minimum salary of $4,000+ per month', 'Min. Salary: $4,000+ Month')).toBe(0);
    expect(applied('minimum salary of $4,000+ per month', 'Min. Salary: $3,000+ Month')).toBe(1);
    expect(applied('at least four stars', '4 stars 4 12 products (checkbox active)')).toBe(0);
    expect(applied('cheapest', '"Price: Low to High"')).toBe(0);
    expect(applied('minimum price', '$12.00')).toBe(1);
    expect(applied('cheapest', 'Sofa at $999')).toBe(1);
  });

  it('is not sent to the sort control', () => {
    const context = contextOnPage(['Sofas']);
    const sort = { tagName: 'button', attributes: { 'aria-label': 'Sort' }, getAllTextTillNextClickableElement: () => '' };
    Object.assign(context.promptState as BrowserState, { selectorMap: new Map([[3, sort]]) });
    expect(controlFor(context, { requirement: 'at least four stars', status: 'pending', evidence: '' })).toBeNull();
    expect(controlFor(context, { requirement: 'lowest price', status: 'pending', evidence: '' })).toBe('[3] "Sort"');
  });
});

describe('datesOutsideTaskPeriod', () => {
  const now = new Date(2026, 11, 24);
  const outside = (task: string, answer: string) => datesOutsideTaskPeriod(task, answer, now);

  it('names the period when every date in the answer misses it', () => {
    expect(outside('school events for this month', '1. Tour, Thu, Jan 7. 2. Open house, Wed, Jan 20')).toBe('this month (December 1, 2026 to December 31, 2026)');
    expect(outside('events next month', 'Fair on December 28, 2026')).toBe('next month (January 1, 2027 to January 31, 2027)');
    expect(outside('a concert tomorrow', 'Jazz night, 27 December')).toBe('tomorrow');
    expect(outside('shows this weekend', 'Hamlet, Feb 3rd')).toBe('this weekend');
  });

  it('accepts one date inside, no dates, no period, or an answer that says there are none', () => {
    expect(outside('events this month', 'Fair Dec 29; Tour Jan 7')).toBeNull();
    expect(outside('events next month', 'Tour Jan 7')).toBeNull();
    expect(outside('events this month', 'Fair and tour')).toBeNull();
    expect(outside('school events', 'Tour Jan 7')).toBeNull();
    expect(outside('events this month', 'No events were found in December; the next is Jan 7.')).toBeNull();
    expect(outside('events this week', 'You may 2 of them')).toBeNull();
  });
});

describe('cartUnseen', () => {
  const task = 'Add a $50 gift card to the cart.';
  const on = (lines: string[], url = 'https://shop.test/search') => {
    const context = contextOnPage(lines);
    Object.assign(context.promptState as BrowserState, { url, title: 'Shop' });
    notePageSeen(context);
    return context;
  };
  it('asks for the cart only when no page showed it holding something', () => {
    const answer = 'I have added the $50 gift card to your cart.';
    expect(cartUnseen(on(['Cart', 'Gift card $50 Unavailable']), task, answer)).toBe(true);
    expect(cartUnseen(on(['Cart 0', 'Gift card $50 Add to cart']), task, answer)).toBe(true);
    expect(cartUnseen(on(['Cart 1', 'Gift card $50']), task, answer)).toBe(false);
    expect(cartUnseen(on(['Added to cart', 'Gift card $50']), task, answer)).toBe(false);
    expect(cartUnseen(on(['Gift card $50'], 'https://shop.test/cart'), task, answer)).toBe(false);
  });
  it('leaves other tasks and honest failures alone', () => {
    expect(cartUnseen(on(['Gift card']), 'Find a gift card', 'It is in the cart section, added today.')).toBe(false);
    expect(cartUnseen(on(['Gift card']), task, 'It could not be added to the cart.')).toBe(false);
  });
});

describe('links offered for an address that does not exist', () => {
  it('names the seen links that share its words, on the same site only, and counts the guesses', () => {
    const context = contextOnPage(['Home']);
    const link = (href: string, label: string) => ({ attributes: { href }, getAllTextTillNextClickableElement: () => label });
    Object.assign(context.promptState as BrowserState, {
      url: 'https://www.firm.test/',
      selectorMap: new Map([
        [1, link('/news/top-20', 'Press release: named to a Top 20 list')],
        [2, link('/pricing', 'Pricing')],
        [3, link('https://other.test/press', 'Press')],
      ]),
    });
    noteLinksSeen(context);
    expect(linksLike(context, 'https://firm.test/about/press-releases')).toEqual([
      { url: 'https://www.firm.test/news/top-20', label: 'Press release: named to a Top 20 list' },
    ]);
    expect([noteMissing(context, 'a'), noteMissing(context, 'a'), noteMissing(context, 'b')]).toEqual([1, 1, 2]);
  });
});

describe('a number typed and submitted', () => {
  const users = { requirement: '100 users', status: 'applied' as const, evidence: '100 users input in calculator' };
  const after = (args: object, evidence = users.evidence, lines = ['Users 100', 'Total 403 per month']) => {
    const context = contextOnPage(lines);
    context.history = {
      history: [
        new AgentStepRecord(JSON.stringify({ action: [{ fill_form: args }] }), [new ActionResult({ executed: true })], { url: 'https://calc.test/', title: '', tabs: [], interactedElements: [] }),
      ],
    } as unknown as AgentContext['history'];
    return mergeRequirements(context, [{ ...users, evidence }])[0].status;
  };
  it('is applied once the page still shows it, and only then', () => {
    expect(after({ fields: [{ index: 1, value: '100' }], submit: true })).toBe('applied');
    expect(after({ fields: [{ index: 1, value: '100' }] })).toBe('pending');
    expect(after({ fields: [{ index: 1, value: '50' }], submit: true })).toBe('pending');
    expect(after({ fields: [{ index: 1, value: '100' }], submit: true }, '100 users typed in the search box')).toBe('pending');
    expect(after({ fields: [{ index: 1, value: '100' }], submit: true }, users.evidence, ['Users 1'])).toBe('pending');
  });
});

describe('what a rule says about the page', () => {
  it('shows what stands round a quote and which of the task\'s words are not there', () => {
    const context = contextOnPage(['Income and FICA Taxes: $38,899', 'Federal Tax 24% $26,774']);
    context.messageManager = { latestTask: () => 'What is the federal tax for this salary on the yearly chart?' } as never;
    const note = quoteContext(context, 'The yearly federal tax is $38,899', '$38,899');
    expect(note).toContain('Federal Tax 24% $26,774');
    expect(note).toContain('"yearly"');
    expect(note).not.toContain('"federal"');
  });

  it('names the ways into the site that were seen and never pressed', () => {
    const context = contextOnPage(['Hub']);
    const link = (label: string) => ({ tagName: 'a', attributes: {}, getAllTextTillNextClickableElement: () => label });
    Object.assign(context.promptState as BrowserState, { url: 'https://hub.test/kids', selectorMap: new Map([[1, link('View all resources')], [2, link('Change Country')], [3, link('Contact')]]) });
    notePageSeen(context);
    context.recentActions.push('click_element|link|change country');
    expect(unopenedWays(context)).toEqual(['"View all resources" on hub.test/kids']);
  });

  it('points to an unopened link worded like the task, and to a filter of the condition\'s kind', () => {
    const context = contextOnPage(['Benefits']);
    context.messageManager = { latestTask: () => 'Check what benefits and financial support a single parent can get' } as never;
    const node = (tagName: string, label: string) => ({ tagName, attributes: {}, getAllTextTillNextClickableElement: () => label });
    Object.assign(context.promptState as BrowserState, { selectorMap: new Map([[4, node('a', 'Winter Fuel Payment')], [9, node('a', 'Check benefits and financial support you can get')], [12, node('button', 'Distance')]]) });
    expect(linksLikeTask(context)).toEqual(['[9] "Check benefits and financial support you can get"']);
    expect(controlFor(context, { requirement: 'less than 25 miles away', status: 'pending' })).toBe('[12] "Distance"');
    expect(controlFor(context, { requirement: 'within $300', status: 'pending' })).toBeNull();
    context.recentActions.push('click_element|a|check benefits and financial support you can get');
    expect(linksLikeTask(context)).toEqual([]);
  });

  it('names the other boxes a range covers, and none for a value or a box that covers them itself', () => {
    const context = contextOnPage(['Cruises']);
    const show = (...labels: string[]) => {
      Object.assign(context.promptState as BrowserState, { selectorMap: new Map(labels.map((label, i) => [i, { tagName: 'button', attributes: {}, getAllTextTillNextClickableElement: () => label }])) });
      return context.promptState as BrowserState;
    };
    const rest = (requirement: string, picked: string, ...labels: string[]) => {
      context.requirements = [{ requirement, status: 'pending' }];
      return restOfRange(context, show(...labels), picked)?.labels ?? null;
    };
    const days = ['2 Days', '7 Days', '8 Days (12)', '9 Days', '14 Days', 'Los Angeles'];
    expect(rest('lasts at least 8 days', '8 Days (12)', ...days)).toEqual(['9 Days', '14 Days']);
    expect(rest('more than 10 days', '11-14 days', '5-10 days', '11-14 days', '15-21 days')).toEqual(['15-21 days']);
    expect(rest('33-36 inches wide', '33"', '30"', '33"', '36"')).toEqual(['36"']);
    expect(rest('8 days', '8 Days', ...days)).toBeNull();
    Object.assign([...show('33 (16)', '36 (310)').selectorMap.values()][1], { attributes: { type: 'checkbox', role: 'none' } });
    expect(restOfRange(context, context.promptState as BrowserState, '33 (16)')).toBeNull();
    context.requirements = [{ requirement: '33-36 inches wide', status: 'pending' }];
    expect(restOfRange(context, context.promptState as BrowserState, '33 (16)')?.labels).toEqual(['36']);
    expect(rest('rated 4 or higher', '4 & up', '3 & up', '4 & up')).toBeNull();
    expect(rest('lasts at least 8 days', '2 Days', ...days)).toBeNull();
  });

  it('says once when a dropdown lost what the task set it to', () => {
    const context = contextOnPage(['Quiz']);
    const time = { tagName: 'select', attributes: { options: '30 Sec. | Unlimited', value: 'Unlimited' }, getAllTextTillNextClickableElement: () => '' };
    const state = context.promptState as BrowserState;
    Object.assign(state, { url: 'https://quiz.test/multiply', selectorMap: new Map([[1, time]]) });
    noteDropdownChoice(context, time as never, 'Unlimited');
    expect(choicesReset(context, state)).toEqual([]);
    time.attributes.value = '30 Sec.';
    expect(choicesReset(context, state)).toEqual(['"Unlimited" (now "30 Sec.")']);
    expect(choicesReset(context, state)).toEqual([]);
  });

  it('names the address a task asked to open and the answer only gives', () => {
    const context = contextOnPage(['Prior year forms']);
    (context.promptState as BrowserState).url = 'https://tax.test/prior';
    const answer = 'It is at https://tax.test/pub/f8843--2022.pdf [1].\n\nSources:\n1. https://tax.test/prior';
    expect(linkNotOpened(context, 'Open the form 8843 for tax year 2022.', answer)).toBe('https://tax.test/pub/f8843--2022.pdf');
    expect(linkNotOpened(context, 'Find the link of form 8843.', answer)).toBeNull();
    context.openedAddresses.set(addressKey('https://tax.test/pub/f8843--2022.pdf'), 1);
    expect(linkNotOpened(context, 'Open the form 8843 for tax year 2022.', answer)).toBeNull();
  });

  it('holds "no reviews" against a page that counts them', () => {
    const context = contextOnPage(['Product rating 4.8 (346 Reviews)']);
    notePageSeen(context);
    expect(countAgainstAnswer(context, 'The page does not display customer reviews.')).toBe('346 reviews');
    expect(countAgainstAnswer(context, 'There are no comments.')).toBeNull();
    expect(countAgainstAnswer(context, 'The most useful review is by a buyer of two.')).toBeNull();
    expect(asksVisual('Show the figure comparing fatalities between Ohio and New York.')).toEqual(expect.arrayContaining(['ohio']));
    expect(asksVisual('Find the cheapest kettle.')).toBeNull();
  });

  it('knows an answer that lists the first items of a longer slider', () => {
    const context = contextOnPage(['Onboard activities']);
    const link = (label: string) => ({ tagName: 'a', attributes: { 'aria-label': label } });
    Object.assign(context.promptState as BrowserState, { selectorMap: new Map([[33, link('Family Feud Live - Slide Number 1 of 10')], [34, link('Sky Zone - Slide Number 2 of 10')], [37, link('Next slides')]]) });
    expect(partOfSlider(context, 'The activities are Family Feud Live and Sky Zone.')).toEqual({ shown: 2, total: 10, next: '[37] "Next slides"' });
    expect(partOfSlider(context, 'The first one is Sky Zone.')).toBeNull();
  });

  it('tells a refused page from a refused site', () => {
    const context = contextOnPage(['Forms and instructions '.repeat(30)]);
    (context.promptState as BrowserState).url = 'https://www.tax.test/';
    notePageSeen(context);
    context.promptState = { ...contextOnPage(['Access Denied']).promptState!, url: 'https://www.tax.test/search?q=8843' } as BrowserState;
    notePageSeen(context);
    expect(siteLoadedElsewhere(context)).toBe(true);
    context.promptState = { ...context.promptState!, url: 'https://other.test/' } as BrowserState;
    expect(siteLoadedElsewhere(context)).toBe(false);
  });

  it('does not take an address parameter the agent made up as a filter', () => {
    const negative = { requirement: 'negative reviews', status: 'applied', evidence: 'review_type=negative in the URL' } as const;
    const typed = 'https://games.test/reviews?review_type=negative';
    const context = contextOnPage(['All reviews']);
    (context.promptState as BrowserState).url = 'https://games.test/reviews';
    notePageSeen(context);
    context.promptState = { ...contextOnPage(['All reviews']).promptState!, url: typed } as BrowserState;
    notePageSeen(context);
    expect(requirementProblem(context, negative)).toBeNull();
    context.history = { history: [{ modelOutput: JSON.stringify({ action: [{ go_to_url: { url: typed } }] }), result: [{ executed: true }], state: { url: 'https://games.test/reviews' } }] } as never;
    expect(requirementProblem(context, negative)).toBe('self-written');
    expect(requirementProblem(context, { ...negative, evidence: '"review_type=negative" in URL' })).toBe('self-written');
    expect(requirementProblem(context, { ...negative, evidence: 'the chip "Negative" is set' })).not.toBe('self-written');
  });

  it('counts the lines of a cart by their Remove buttons, and nothing on another page', () => {
    const context = contextOnPage(['Cart']);
    const button = { tagName: 'button', attributes: { 'aria-label': 'Remove Gift Card' }, getAllTextTillNextClickableElement: () => '' };
    Object.assign(context.promptState as BrowserState, { url: 'https://shop.test/cart', selectorMap: new Map([[1, button], [2, button]]) });
    expect(cartLines(context)).toBe(2);
    (context.promptState as BrowserState).url = 'https://shop.test/gifts';
    expect(cartLines(context)).toBe(0);
  });

  it('keeps a filter under a panel that only adds to the address', () => {
    const near = { requirement: 'near O\'Hare', status: 'applied', evidence: '"Near O\'Hare"' } as const;
    const context = contextOnPage(['Near O\'Hare']);
    (context.promptState as BrowserState).url = 'https://park.test/search?q=ohare';
    mergeRequirements(context, [near]);
    const panel = contextOnPage(['Garage details']).promptState as BrowserState;
    panel.url = 'https://park.test/search?q=ohare&spot=12';
    context.promptState = panel;
    expect(staleRequirements(context, [near])).toEqual([]);
    panel.url = 'https://park.test/search?q=ohare';
    expect(staleRequirements(context, [near])).toEqual([near]);
  });
});

describe('answers that were right and used to be sent back (live runs)', () => {
  const applied = (requirement: string, evidence: string) => ({ requirement, status: 'applied' as const, evidence });
  const control = (attributes: Record<string, string>, text = '') => ({ tagName: 'input', attributes, getAllTextTillNextClickableElement: () => text });
  const withControls = (...nodes: unknown[]) => {
    const context = contextOnPage(['Results', 'Filter by', 'LG', 'Red shirt $5', '55 percent of boys his age weigh less']);
    Object.assign(context.promptState as BrowserState, { url: 'https://site.test/list?brand_name=LG', selectorMap: new Map(nodes.map((node, i) => [i, node])) });
    return context;
  };

  it('takes a control the page shows as set, whatever words the evidence used', () => {
    const boy = applied('sex: boy', 'Result shows "55 percent of boys"');
    expect(requirementProblem(withControls(), boy)).toBe('search-only');
    expect(requirementProblem(withControls(control({ type: 'radio', 'aria-label': 'Boy', 'aria-checked': 'false' })), boy)).toBe('search-only');
    expect(requirementProblem(withControls(control({ type: 'radio', 'aria-label': 'Boy', 'aria-checked': 'true' })), boy)).toBeNull();
    const lg = applied('brand LG', 'All results shown are LG');
    expect(requirementProblem(withControls(control({ type: 'checkbox', 'aria-label': 'LG checkbox', 'aria-checked': 'true' })), lg)).toBeNull();
    // A ticked box that leaves out the number the task sets does not stand for it, nor for a sort.
    const red = control({ type: 'checkbox', 'aria-label': 'Red', 'aria-checked': 'true' });
    expect(requirementProblem(withControls(red), applied('red shirts under $50', 'prices shown are low'))).toBe('search-only');
    expect(requirementProblem(withControls(red), applied('cheapest red shirt', '"Red shirt $5" comes first'))).toBe('inexact');
  });

  it('asks for no filter on a page that was only opened and read', () => {
    const total = applied('total phase visible there', '"at least part of the total eclipse is visible"');
    const context = contextOnPage(['Cities where at least part of the total eclipse is visible', 'Luxor']);
    Object.assign(context.promptState as BrowserState, { url: 'https://site.test/eclipse/2027-august-2', selectorMap: new Map() });
    notePageSeen(context);
    expect(requirementProblem(context, total)).toBe('search-only');
    context.history.history.push(new AgentStepRecord(JSON.stringify({ action: [{ go_to_url: { url: 'https://site.test/eclipse/2027-august-2' } }] }), [new ActionResult({ executed: true })], { url: 'about:blank', title: '', tabs: [], interactedElements: [] }));
    expect(requirementProblem(context, total)).toBeNull();
    // A calculator's values were typed into its own fields; a search box is another matter.
    const typed = (attributes: Record<string, string>) => {
      const result = new ActionResult({ executed: true });
      result.interactedElement = { tagName: 'input', attributes } as never;
      return new AgentStepRecord(JSON.stringify({ action: [{ input_text: { index: 1, text: '7' } }] }), [result], { url: 'about:blank', title: '', tabs: [], interactedElements: [] });
    };
    context.history.history.push(typed({ 'aria-label': 'Pounds' }));
    expect(requirementProblem(context, total)).toBeNull();
    context.history.history.push(typed({ type: 'search' }));
    expect(requirementProblem(context, total)).toBe('search-only');
  });

  it('finds the part of an address after its # as evidence', () => {
    const context = contextOnPage(['55th']);
    Object.assign(context.promptState as BrowserState, { url: 'https://site.test/calculator#result', selectorMap: new Map() });
    expect(staleRequirements(context, [applied('date Dec 1', 'URL ends "#result"')])).toEqual([]);
  });

  it('takes a filter the address holds, never the search words in it', () => {
    const winter = applied('Winter quarter', '"Currently searching winter courses."');
    const at = (query: string) => {
      const context = contextOnPage(['Currently searching winter courses.', 'Filter by term']);
      Object.assign(context.promptState as BrowserState, { url: `https://site.test/search?${query}`, selectorMap: new Map() });
      return requirementProblem(context, winter);
    };
    expect(at('q=CHEM&filter-term-Winter=on')).toBeNull();
    expect(at('q=winter+CHEM')).toBe('search-only');
  });

  it('reads $100.00 as $100, and the top three results as no sort', () => {
    expect(inexactFilterEvidence([applied('price $100-$199.99', '"Remove filter by $100.00 - 199.99"'), applied('top three results', '"Portal 2", "Handshakes"')])).toEqual([]);
    expect(inexactFilterEvidence([applied('top rated', 'the first one'), applied('price $100-$199.99', '"$10.00 - 199.99"')])).toHaveLength(2);
  });

  it('never asks for what the task forbids, and hears no absence in "no single winner"', () => {
    const answer = 'The cheapest is $120. It is in the basket of another buyer.';
    expect(cartUnseen(contextOnPage(['Book']), "Find the cheapest copy. Don't buy it or add it to the basket.", answer)).toBe(false);
    expect(cartUnseen(contextOnPage(['Book']), 'Find the cheapest copy and add it to the basket.', answer)).toBe(true);
    expect(saysAbsent('Eleven models tie at 632 kWh, so there is no single winner.')).toBe(false);
    expect(saysAbsent('There is no such model.')).toBe(true);
  });

  it('asks for no filter for what is a deed, names no search button as a choice, and remembers earlier pages', () => {
    const context = withControls(control({ role: 'button' }, 'Filters 4'), control({ role: 'button' }, 'FIND JOBS'));
    for (const deed of ['open first two results', 'skip promoted results', 'take a weight management quiz', 'fill in the form']) expect(requirementProblem(context, applied(deed, 'Listing pages shown'))).toBeNull();
    expect(requirementProblem(context, applied('open now', 'all shown are open'))).not.toBeNull();
    expect(controlFor(context, { requirement: 'permanent job type', status: 'pending' })).toBeNull();
    const list = contextOnPage(['Lamp $40.00', 'Newest first']);
    Object.assign(list.promptState as BrowserState, { url: 'https://site.test/list' });
    notePageSeen(list);
    list.nSteps = 4;
    list.promptState = { ...contextOnPage(['Lamp']).promptState, url: 'https://site.test/lamp' } as BrowserState;
    expect(unbackedValues(list, 'The lamp costs $40.00, not $55.00.', false)).toEqual(['55.00']);
  });

  it('takes no question of a page for a filter section', () => {
    const context = withControls({ tagName: 'button', attributes: { 'aria-expanded': 'false' }, getAllTextTillNextClickableElement: () => 'What is a good percentile?' });
    context.recentActions = [];
    expect(unopenedSections(context)).toEqual([]);
  });
});
