import { describe, expect, it } from 'vitest';
import { scrubCredentials } from '../handlers/memory';

describe('scrubCredentials', () => {
  it('hides a password typed in the task but keeps the rest', () => {
    expect(scrubCredentials('Log in with username webgenie and password S3cret-Pass!word')).toBe('Log in with username webgenie and password [redacted]');
    expect(scrubCredentials('password: "pw-123", then log out')).toBe('password: [redacted], then log out');
  });
  it('leaves text without a credential alone', () => {
    expect(scrubCredentials('Tell the text of the link at the top right')).toBe('Tell the text of the link at the top right');
  });
});

describe('scrubCredentials false positives', () => {
  it('keeps ordinary words after the word password', () => {
    expect(scrubCredentials('Type it in the password field and press Enter')).toBe('Type it in the password field and press Enter');
  });
});
