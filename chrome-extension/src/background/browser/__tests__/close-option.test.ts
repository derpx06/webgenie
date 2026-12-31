import { describe, expect, it, vi } from 'vitest';

vi.mock('webextension-polyfill', () => ({ default: {} }));

import { closeOption } from '../util';

describe('closeOption', () => {
  it('takes the one option that says the same in fewer or more words', () => {
    expect(closeOption(['No min', '1', '2', '20'], '2 bedrooms')).toBe('2');
    expect(closeOption(['Fri 15 Jan', 'Sat 16 Jan'], 'Sat 16 Jan 2027')).toBe('Sat 16 Jan');
    expect(closeOption(['Price low to high', 'Newest'], 'Newest first')).toBe('Newest');
    expect(closeOption(['Any', 'Houses for rent'], 'Houses')).toBe('Houses for rent');
    expect(closeOption(['No Max', '4,000', '14,000'], '$4,000')).toBe('4,000');
    expect(closeOption(['€1.500', '€2.500', '$4,000'], '4000')).toBe('$4,000');
  });

  it('takes none when two fit, or when a bound or another number is what differs', () => {
    expect(closeOption(['2 beds', '2 baths'], '2')).toBeNull();
    expect(closeOption(['4 stars'], '4 stars and up')).toBeNull();
    expect(closeOption(['1 adult'], '1 adult 2 children')).toBeNull();
    expect(closeOption(['2 or more'], '2')).toBeNull();
    expect(closeOption(['Red'], 'Blue')).toBeNull();
    expect(closeOption(['4,000+', '40,00'], '$4,000')).toBeNull();
    expect(closeOption(['$50', '€50'], '50')).toBeNull();
  });
});
