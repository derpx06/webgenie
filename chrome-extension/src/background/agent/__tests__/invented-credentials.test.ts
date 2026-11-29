import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('webextension-polyfill', () => ({}));
vi.mock('@extension/i18n', () => ({ t: (key: string) => key }));

import { call, createHarness, done, plan, planDone, settle, stubChrome, textOf, typeText } from './fakes';

beforeEach(() => {
  vi.useFakeTimers();
  stubChrome();
});

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

const loginPage = (text: string[] = ['Sign in']) => ({
  url: 'https://site.test/login',
  title: 'Login',
  text,
  elements: [{ tag: 'input', attributes: { type: 'password', 'aria-label': 'Password' } }],
});

async function typePassword(task: string, password: string, text?: string[]) {
  const h = createHarness({
    task,
    pages: [loginPage(text)],
    planner: [plan(), plan(), planDone('done'), planDone('done'), planDone('done')],
    navigator: [typeText(0, password), done('done')],
  });
  await settle(h.executor.execute());
  return { typed: h.browser.actions, sent: textOf(h.llm.requests.map(request => request.messages).flat()) };
}

describe('a password field', () => {
  it('refuses a password nobody gave', async () => {
    const { typed, sent } = await typePassword('Log in with my account', 'hunter22');
    expect(typed).toEqual([]);
    expect(sent).toContain('Never make up a username or password');
  });

  it('takes a password written in the task', async () => {
    const { typed } = await typePassword('Log in with password hunter22', 'hunter22');
    expect(typed).toEqual([{ type: 'input', index: 0, text: 'hunter22' }]);
  });

  it('takes a password the page itself shows', async () => {
    const { typed } = await typePassword('Log in with the password shown on this page', 'SuperSecretPassword!', ['Use SuperSecretPassword! for the password']);
    expect(typed).toEqual([{ type: 'input', index: 0, text: 'SuperSecretPassword!' }]);
  });
});

describe('a research answer from one site', () => {
  it('is sent back once for a second, independent source', async () => {
    const h = createHarness({
      task: 'Who wrote the novel?',
      pages: [{ url: 'https://books.test/novel', title: 'Novel', text: ['It was written by Jane Austen'] }],
      planner: [plan(), planDone('Jane Austen'), planDone('Jane Austen'), planDone('Jane Austen')],
      navigator: [[call('save_findings', { text: 'Author: Jane Austen', quote: 'It was written by Jane Austen' })], done('Jane Austen')],
      extraArgs: { agentOptions: { research: true } },
    });
    await settle(h.executor.execute());
    expect(textOf(h.llm.requests.map(request => request.messages).flat())).toContain('every saved finding comes from one site');
  });
});
