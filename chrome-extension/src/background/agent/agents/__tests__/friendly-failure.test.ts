import { describe, expect, it } from 'vitest';
import { ChatModelBadRequestError, ChatModelForbiddenError, friendlyFailureKey } from '../errors';
import { handleAgentError } from '../utils/error-handler';

describe('friendlyFailureKey', () => {
  it.each([
    ['401 API key not valid', 'fail_badKey'],
    ['You exceeded your current quota, check billing', 'fail_noCredit'],
    ['Failed to fetch', 'fail_offline'],
    ['429 Too many requests', 'fail_rateLimit'],
    ['Error 403 Forbidden', 'fail_noAccess'],
    ['Google request failed with status code 401: {"error":{"code":401,"message":"Request had invalid authentication credentials. Expected OAuth 2 access token, login cookie or other valid authentication credential.","status":"UNAUTHENTICATED"}}', 'fail_tokenExpired'],
    ['Google authentication failed (400): Invalid grant: account not found', 'fail_badKey'],
  ])('%s', (message, key) => expect(friendlyFailureKey(new Error(message))).toBe(key));
  it('leaves other errors alone', () => expect(friendlyFailureKey(new Error('element 4 not found'))).toBeNull());
});

const GOOGLE_403 =
  'Google request failed with status code 403: {"error":{"code":403,"message":"Permission denied: Consumer has been suspended.","status":"PERMISSION_DENIED"}}';

describe('a refused (403) model call', () => {
  it.each([GOOGLE_403, '403 {"type":"error","error":{"type":"permission_error"}}'])('ends the task: %s', message => {
    let thrown: unknown;
    try {
      handleAgentError(new Error(message), 'Planning failed');
    } catch (error) {
      thrown = error;
    }
    expect(thrown).toBeInstanceOf(ChatModelForbiddenError);
    expect((thrown as Error).message).toContain(message);
    expect(friendlyFailureKey(thrown)).toBe('fail_noAccess');
  });
  it('by Ollama is about the extension, not a key', () => {
    const refusal = Object.assign(new Error('403 Forbidden'), { name: 'ResponseError' });
    expect(() => handleAgentError(refusal, 'Planning failed')).toThrow(expect.objectContaining({ cause: refusal }));
    expect(friendlyFailureKey(new ChatModelForbiddenError('403 Forbidden', refusal))).toBe('models_check_ollamaOrigins');
  });
  it('does not take a page number for a refusal', () =>
    expect(friendlyFailureKey(new Error('element 403 not found'))).toBeNull());
});

describe('an Amazon Bedrock refusal, whose status is only a field', () => {
  const refuse = (message: string, httpStatusCode: number) => {
    try {
      return handleAgentError(Object.assign(new Error(message), { $metadata: { httpStatusCode } }), 'Planning failed');
    } catch (error) {
      return error;
    }
  };
  it('a wrong key', () => expect(friendlyFailureKey(refuse('The security token included in the request is invalid.', 403))).toBe('fail_badKey'));
  it('no access to the model', () => expect(friendlyFailureKey(refuse("You don't have access to this model.", 403))).toBe('fail_noAccess'));
  it('a bad request ends the task', () => expect(refuse('The provided model identifier is invalid.', 400)).toBeInstanceOf(ChatModelBadRequestError));
});
