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
    expect(textOf(h.llm.requests.map(request => request.messages).flat())).toContain('the saved findings come from one site (books.test), and this research needs at least 2 independent ones. Confirm');
  });
});

describe('a research worker opening a source', () => {
  it('may open a plain public address no link showed, and is sent back when it saved nothing', async () => {
    const h = createHarness({
      task: 'In what year was the tower completed?',
      pages: [
        { url: 'https://www.bing.com/search?q=tower', title: 'Bing', text: ['Results'] },
        { url: 'https://en.wikipedia.org/wiki/Tower', title: 'Tower', text: ['The tower was completed in 1889'] },
      ],
      planner: [plan(), plan(), planDone('1889'), planDone('1889'), planDone('1889'), planDone('1889')],
      navigator: [[call('go_to_url', { url: 'https://en.wikipedia.org/wiki/Tower' })], done('1889'), done('1889')],
      extraArgs: { agentOptions: { research: true } },
    });
    await settle(h.executor.execute());
    const sent = textOf(h.llm.requests.map(request => request.messages).flat());
    expect(sent).not.toContain('nothing in the user\'s request leads to');
    expect(sent).toContain('nothing was saved');
  });
});

describe('research only reads', () => {
  it('refuses typing into a field that is not a search box', async () => {
    const h = createHarness({
      task: 'Research the tower',
      pages: [{ url: 'https://site.test/', title: 'Site', text: ['Comment'], elements: [{ tag: 'input', attributes: { 'aria-label': 'Your comment' } }, { tag: 'input', attributes: { type: 'search', 'aria-label': 'Search' } }] }],
      planner: [plan(), plan(), plan(), planDone('x'), planDone('x')],
      navigator: [typeText(0, 'hello'), typeText(1, 'tower'), done('x')],
      extraArgs: { agentOptions: { research: true } },
    });
    await settle(h.executor.execute());
    expect(h.browser.actions).toEqual([{ type: 'input', index: 1, text: 'tower' }]);
  });
});

describe('a done with an empty answer', () => {
  it('is never accepted as empty: the last answer the planner gave stands in', async () => {
    const page = { url: 'https://news.test/', title: 'News', text: ['The Danube flows through ten countries'] };
    const h = createHarness({
      task: 'What does the page say about the Danube?',
      pages: [page],
      planner: [planDone('The Danube flows through ten countries.'), planDone(''), planDone('')],
      navigator: [],
    });
    await settle(h.executor.execute());
    expect(h.last().state).toBe('task.ok');
    expect(h.last().data.details).toContain('ten countries');
  });
});

describe('research does not ask the user', () => {
  it('refuses a question and points to another source', async () => {
    const h = createHarness({
      task: 'Research the tower',
      pages: [{ url: 'https://www.google.com/sorry', title: 'Sorry', text: ["I'm not a robot"] }],
      planner: [plan(), plan(), planDone('x'), planDone('x')],
      navigator: [[call('ask_human', { question: 'Please solve the captcha' })], done('x')],
      extraArgs: { agentOptions: { research: true } },
    });
    await settle(h.executor.execute());
    expect(h.has('act.ask_human' as never)).toBe(false);
    expect(textOf(h.llm.requests.map(request => request.messages).flat())).toContain('research does not ask the user');
  });
});
