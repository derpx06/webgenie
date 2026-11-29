import { describe, expect, it } from 'vitest';
import { credentialsInTask } from '../trace';

describe('credentialsInTask', () => {
  it('finds a password written in the task, quoted or not', () => {
    expect(credentialsInTask('Log in with username webgenie and password S3cret-Pass!word. Then tell me')).toEqual(['S3cret-Pass!word']);
    expect(credentialsInTask('text input "WebGenie", password "pw-123", textarea "line one"')).toEqual(['pw-123']);
    expect(credentialsInTask('Log in with username standard_user and password secret_sauce.')).toEqual(['secret_sauce']);
    expect(credentialsInTask('the password is SuperSecretPassword!')).toEqual(['SuperSecretPassword!']);
    expect(credentialsInTask('passcode: 4421-ab')).toEqual(['4421-ab']);
  });
  it('ignores the word password used for a field', () => {
    expect(credentialsInTask('Type it into the password field and press Enter')).toEqual([]);
    expect(credentialsInTask('Change my password for this site')).toEqual([]);
  });
});
