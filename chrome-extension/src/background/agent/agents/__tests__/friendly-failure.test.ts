import { describe, expect, it } from 'vitest';
import { friendlyFailureKey } from '../errors';

describe('friendlyFailureKey', () => {
  it.each([
    ['401 API key not valid', 'fail_badKey'],
    ['You exceeded your current quota, check billing', 'fail_noCredit'],
    ['Failed to fetch', 'fail_offline'],
    ['429 Too many requests', 'fail_rateLimit'],
    ['Error 403 Forbidden', 'fail_noAccess'],
  ])('%s', (message, key) => expect(friendlyFailureKey(new Error(message))).toBe(key));
  it('leaves other errors alone', () => expect(friendlyFailureKey(new Error('element 4 not found'))).toBeNull());
});
