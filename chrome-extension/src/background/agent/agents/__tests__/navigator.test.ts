import { describe, expect, it, vi } from 'vitest';

vi.mock('webextension-polyfill', () => ({}));

import { fullAddress, offersToRetry, redactArgs } from '../navigator';
import { DOMElementNode } from '../../../browser/dom/views';

describe('redactArgs', () => {
  it('replaces typed text with its length and drops engine stamps', () => {
    expect(redactArgs('input_text', { index: 3, text: 'S3cret!', observationId: 'obs', targetFingerprint: {} })).toEqual({
      index: 3,
      text: '<7 characters>',
    });
    expect(redactArgs('handle_dialog', { accept: true, prompt_text: 'hi' })).toEqual({ accept: true, prompt_text: '<2 characters>' });
    expect(redactArgs('click_element', { index: 1 })).toEqual({ index: 1 });
  });
});

describe('offersToRetry', () => {
  it('finds questions that only offer another attempt', () => {
    expect(offersToRetry('Would you like me to search for a different location, or proceed without a location filter?')).toBe(true);
    expect(offersToRetry('I could not find it. Would you like me to try searching the web for the menu?')).toBe(true);
    expect(offersToRetry('Should I try again?')).toBe(true);
    expect(offersToRetry('Shall I keep trying?')).toBe(true);
  });

  it('leaves questions whose answer only the user has', () => {
    expect(offersToRetry('Which of the two flights do you want, 9:00 or 14:30?')).toBe(false);
    expect(offersToRetry('Should I search for flights on May 3 or May 4?')).toBe(false);
    expect(offersToRetry('Should I try the blue or the red one?')).toBe(false);
    // Money, account and personal data stay the user's choice even when worded as another attempt.
    expect(offersToRetry('The payment failed. Do you want me to try a different card?')).toBe(false);
    expect(offersToRetry('Would you like me to try another shipping address?')).toBe(false);
  });
});

describe('what reaches the console and the trace store', () => {
  it('logs the length of each form value, never the value', () => {
    const redacted = redactArgs('fill_form', {
      fields: [
        { index: 3, value: '4242 4242 4242 4242' },
        { index: 4, value: 'ada@example.com' },
        { index: 5, select: 'Germany' },
      ],
      observationId: 'obs-1',
    });
    expect(JSON.stringify(redacted)).not.toContain('4242');
    expect(JSON.stringify(redacted)).not.toContain('ada@example.com');
    expect(redacted.fields).toEqual([
      { index: 3, value: '<19 characters>' },
      { index: 4, value: '<15 characters>' },
      { index: 5, select: 'Germany' },
    ]);
    expect(redacted.observationId).toBeUndefined();
  });
});

describe('an address copied from its shortened form', () => {
  const page = (...hrefs: string[]) => ({
    url: 'https://news.test/list?page=1',
    selectorMap: new Map(hrefs.map((href, i) => [i, new DOMElementNode({ tagName: 'a', xpath: null, attributes: { href }, children: [], isVisible: true, highlightIndex: i })])),
  });
  it('becomes the one link on the page it stands for', () => {
    const state = page('/press/first-release-of-the-year-2020', '/press/second-release', 'https://news.test/find?q=a&sort=old');
    expect(fullAddress('https://news.test/press/first-rele...', state)).toBe('https://news.test/press/first-release-of-the-year-2020');
    expect(fullAddress('https://news.test/fi...&sort=old', state)).toBe('https://news.test/find?q=a&sort=old');
  });
  it('is left alone when it is whole, or when two links fit', () => {
    const state = page('/press/a-long-story', '/press/a-long-walk');
    expect(fullAddress('https://news.test/press/a-long-story', state)).toBeNull();
    expect(fullAddress('https://news.test/press/a-long...', state)).toBeNull();
    expect(fullAddress('', state)).toBeNull();
  });
});
