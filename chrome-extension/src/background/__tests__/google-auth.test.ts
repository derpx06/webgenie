import { createVerify, generateKeyPairSync } from 'node:crypto';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('webextension-polyfill', () => ({}));
vi.mock('@extension/i18n', () => ({ t: (key: string) => key }));

import { checkProvider, googleAccessToken, googleTarget, ProviderTypeEnum } from '@extension/storage';
import { HumanMessage } from '@langchain/core/messages';
import { createChatModel } from '../agent/helper';

const { privateKey, publicKey } = generateKeyPairSync('rsa', { modulusLength: 2048, privateKeyEncoding: { type: 'pkcs8', format: 'pem' }, publicKeyEncoding: { type: 'spki', format: 'pem' } });
// token_uri points elsewhere on purpose: the signed statement must go to Google only.
const serviceAccount = (id: string) => JSON.stringify({ type: 'service_account', project_id: 'file-project', client_email: `${id}@x.iam.gserviceaccount.com`, private_key: privateKey, token_uri: 'https://evil.test/token' });

type Reply = { status?: number; body: unknown };
let calls: { url: string; method: string; headers: Headers; body: string }[] = [];
const answer = (reply: (url: string) => Reply) =>
  vi.stubGlobal('fetch', async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    calls.push({ url, method: init?.method ?? 'GET', headers: new Headers(init?.headers), body: String(init?.body ?? '') });
    const { status = 200, body } = reply(url);
    return new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
  });
const refusal = (code: number, message: string): Reply => ({ status: code, body: { error: { code, message } } });
const vertex = (apiKey: string, baseUrl?: string) => checkProvider(ProviderTypeEnum.VertexAI, { apiKey, baseUrl });

beforeEach(() => {
  calls = [];
});
afterEach(() => {
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

describe('the project and location of a Vertex service', () => {
  it.each([
    ['https://aiplatform.googleapis.com/v1/projects/p-one/locations/europe-west4', 'p-one', 'europe-west4'],
    ['https://us-east5-aiplatform.googleapis.com/v1/projects/p-one', 'p-one', 'us-east5'],
    ['https://console.cloud.google.com/vertex-ai/studio?project=p-one&hl=en', 'p-one', 'global'],
    ['my-project-id', 'my-project-id', 'global'],
    ['example.com:my-project', 'example.com:my-project', 'global'],
    ['https://aiplatform.googleapis.com/v1/projects/YOUR_PROJECT_ID/locations/global', undefined, 'global'],
    ['', undefined, 'global'],
  ])('%s', (baseUrl, project, location) => expect(googleTarget({ apiKey: 'k', baseUrl })).toEqual({ project, location }));

  it('takes the project of a key file when none is typed', () => {
    expect(googleTarget({ apiKey: serviceAccount('a') }).project).toBe('file-project');
    expect(googleTarget({ apiKey: serviceAccount('a'), baseUrl: 'typed-project' }).project).toBe('typed-project');
  });
});

describe('an access token from a key file', () => {
  it('is signed with the file, asked of Google only, kept, and renewed before it runs out', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    let issued = 0;
    answer(() => ({ body: { access_token: `ya29.t${++issued}`, expires_in: 3600 } }));
    const key = serviceAccount('kept');
    expect(await Promise.all([googleAccessToken(key), googleAccessToken(key)])).toEqual(['ya29.t1', 'ya29.t1']);
    expect(calls.map(call => call.url)).toEqual(['https://oauth2.googleapis.com/token']);
    const [head, claims, signature] = new URLSearchParams(calls[0].body).get('assertion')!.split('.');
    expect(createVerify('RSA-SHA256').update(`${head}.${claims}`).verify(publicKey, signature, 'base64url')).toBe(true);
    expect(JSON.parse(Buffer.from(claims, 'base64url').toString())).toMatchObject({ iss: 'kept@x.iam.gserviceaccount.com', aud: 'https://oauth2.googleapis.com/token' });
    vi.setSystemTime(Date.now() + 56 * 60_000);
    expect(await googleAccessToken(key)).toBe('ya29.t2');
  });

  it('works with gcloud\'s own login file, and a failed sign-in is tried again', async () => {
    const key = JSON.stringify({ type: 'authorized_user', client_id: 'c', client_secret: 's', refresh_token: 'r' });
    answer(() => ({ status: 400, body: { error: 'invalid_grant', error_description: 'Token has been revoked.' } }));
    await expect(googleAccessToken(key)).rejects.toThrow('Google authentication failed (400): Token has been revoked.');
    answer(() => ({ body: { access_token: 'ya29.again', expires_in: 3600 } }));
    expect(await googleAccessToken(key)).toBe('ya29.again');
  });
});

describe('checking a Vertex key', () => {
  it('accepts an API key that may not read the model list', async () => {
    answer(url => (url.includes(':countTokens') ? { body: { totalTokens: 1 } } : refusal(401, 'API keys are not supported by this API.')));
    const check = await vertex('AQ.test-key-123');
    expect(check).toMatchObject({ status: 'ok' });
    expect((check as { models: string[] }).models[0]).toBe('gemini-3.8-flash');
    expect(calls[0].url).toBe('https://aiplatform.googleapis.com/v1/publishers/google/models/gemini-3.8-flash:countTokens');
    expect(calls[0].headers.get('x-goog-api-key')).toBe('AQ.test-key-123');
  });

  it('tests an account where a task runs, and leaves out a model that project does not have', async () => {
    answer(url => (url.includes('gemini-3.8-flash:') ? refusal(404, 'Publisher model not found.') : url.includes(':countTokens') ? { body: {} } : refusal(403, 'no')));
    const check = await vertex('ya29.t', 'https://aiplatform.googleapis.com/v1/projects/p1/locations/us-east5');
    expect(calls[0].url).toContain('https://us-east5-aiplatform.googleapis.com/v1/projects/p1/locations/us-east5/publishers/google/models/');
    expect(check).toMatchObject({ status: 'ok', models: expect.not.arrayContaining(['gemini-3.8-flash']) });
  });

  it('an account that may read the list but not run a model is not "it works"', async () => {
    answer(url => (url.includes(':countTokens') ? refusal(403, "Permission 'aiplatform.endpoints.predict' denied.") : { body: { publisherModels: [{ name: 'publishers/google/models/gemini-3.8-flash' }] } }));
    expect(await vertex('ya29.t', 'p-one-1')).toEqual({ status: 'denied', detail: "Permission 'aiplatform.endpoints.predict' denied." });
  });

  it('says a broken or revoked key file is refused, not that Google is away', async () => {
    answer(() => ({ status: 400, body: { error: 'invalid_grant', error_description: 'account not found' } }));
    expect(await vertex(serviceAccount('gone'))).toMatchObject({ status: 'rejected' });
    expect(await vertex(serviceAccount('cut').replace(/PRIVATE KEY-----\\n[\w+/]{40}/, 'PRIVATE KEY-----\\n'))).toMatchObject({ status: 'rejected' });
  });
});

describe('checking a Gemini key', () => {
  const gemini = (apiKey: string) => checkProvider(ProviderTypeEnum.Gemini, { apiKey });
  it('tells a wrong key from a country Google does not serve, both 400', async () => {
    answer(() => refusal(400, 'API key not valid. Please pass a valid API key.'));
    expect(await gemini('k')).toMatchObject({ status: 'rejected' });
    answer(() => refusal(400, 'User location is not supported for the API use.'));
    expect(await gemini('k')).toEqual({ status: 'denied', detail: 'User location is not supported for the API use.' });
  });

  it('never repeats the key in the reason', async () => {
    answer(() => refusal(403, 'Key AQ.secret-key-42 was reported as leaked.'));
    expect(await gemini('AQ.secret-key-42')).toEqual({ status: 'denied', detail: 'Key … was reported as leaked.' });
  });
});

describe('a task on Vertex', () => {
  const model = (apiKey: string, baseUrl?: string) =>
    createChatModel({ apiKey, baseUrl, type: ProviderTypeEnum.VertexAI, name: 'v' }, { provider: ProviderTypeEnum.VertexAI, modelName: 'gemini-3.5-flash' });
  const reply = { candidates: [{ index: 0, content: { role: 'model', parts: [{ text: 'ok' }] }, finishReason: 'STOP' }] };

  it('signs in with a key file and calls the global address of its project', async () => {
    answer(url => ({ body: url.includes('oauth2') ? { access_token: 'ya29.signed', expires_in: 3600 } : reply }));
    await model(serviceAccount('task')).invoke([new HumanMessage('hi')]);
    const call = calls.at(-1)!;
    expect(call.url).toMatch(/^https:\/\/aiplatform\.googleapis\.com\/v1\/projects\/file-project\/locations\/global\//);
    expect(call.headers.get('authorization')).toBe('Bearer ya29.signed');
  });

  it('uses an API key without a project, and asks for one when an account has none', async () => {
    answer(() => ({ body: reply }));
    await model('AQ.express-key').invoke([new HumanMessage('hi')]);
    expect(calls[0].url).toBe('https://aiplatform.googleapis.com/v1/publishers/google/models/gemini-3.5-flash:generateContent');
    expect(() => model('ya29.t')).toThrow('models_err_vertexProject');
  });
});
