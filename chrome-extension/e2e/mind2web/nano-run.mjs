// Runs Online-Mind2Web tasks on the NEW Nanobrowser (0.3.x, WXT build) and writes each task in the same result format as
// run.mjs, so judge.mjs scores both agents alike.
//
//   E2E_GEMINI_KEY=... E2E_DIST=<nanobrowser dist> node e2e/mind2web/nano-run.mjs --shard i/n --resume <runDir> [--limit N] [--all] [--only id,id]
//
// Drives the product the way its side panel does: a page at /sidepanel.html opens the `nb-panel` port, sends `subscribe`
// then `send` (Auto mode, as the benchmark has no one to approve), and the run is read from the panel's own events and the
// conversation snapshot. Nothing in Nanobrowser is changed. Same rules as run.mjs: 50 turns, 2400 s, the key only from the
// environment, a site that refuses this network is site_blocked and not scored.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { parseArgs } from 'node:util';
import puppeteer from 'puppeteer-core';

/** E2E_BLOCK_HOSTS: hosts the test browser cannot reach (the same rule as e2e/run.mjs, which runs when imported). */
const blockedHostRules = () =>
  (process.env.E2E_BLOCK_HOSTS ?? '').split(',').map(host => host.trim()).filter(Boolean).map(host => `MAP ${host} ~NOTFOUND`);

/** Chrome keeps only the last --host-resolver-rules switch, so the proxy and the block list share one. */
const hostArgs = () => {
  const proxy = process.env.E2E_PROXY_PORT;
  const rules = [...(proxy ? [`MAP ${process.env.E2E_PROXY_HOST ?? 'generativelanguage.googleapis.com'} 127.0.0.1:${proxy}`] : []), ...blockedHostRules()];
  return [...(rules.length ? [`--host-resolver-rules=${rules.join(', ')}`] : []), ...(proxy ? ['--ignore-certificate-errors'] : [])];
};
const HERE = import.meta.dirname;
const DIST = path.resolve(process.env.E2E_DIST ?? '');
// E2E_OPENAI_BASEURL: an OpenAI-compatible server instead (e.g. e2e/claude-bridge.mjs), the same one run.mjs can use.
const OPENAI_BASEURL = process.env.E2E_OPENAI_BASEURL;
const KEY = OPENAI_BASEURL ? (process.env.E2E_OPENAI_KEY ?? 'none') : process.env.E2E_GEMINI_KEY ?? (process.env.E2E_NANO_BASEURL ? 'proxy-supplies-the-token' : undefined);
// E2E_NANO_BASEURL: Vertex's native Gemini endpoint (.../publishers/google) for Nanobrowser's Gemini provider, so it speaks
// the same wire format as WebGenie; the rate proxy swaps the placeholder key for a token.
const BASEURL = OPENAI_BASEURL ?? process.env.E2E_NANO_BASEURL;
const KIND = OPENAI_BASEURL ? 'openai-compatible' : 'gemini';
const MODEL = process.env.E2E_MODEL ?? 'gemini-3.5-flash-lite';
const WIRE_MODEL = process.env.E2E_NANO_MODEL ?? MODEL; // the OpenAI-compatible endpoint names it google/<model>
const CHROMIUM = process.env.CHROMIUM_PATH ?? '/usr/bin/chromium';
const MAX_MS = 2_400_000;
const TURNS = 50;
const sleep = ms => new Promise(r => setTimeout(r, ms));

const { values: opts } = parseArgs({
  options: { shard: { type: 'string' }, resume: { type: 'string' }, limit: { type: 'string' }, all: { type: 'boolean' }, only: { type: 'string' } },
});
if (!KEY || !fs.existsSync(path.join(DIST, 'manifest.json'))) throw new Error('E2E_GEMINI_KEY and E2E_DIST (a Nanobrowser build) are required');
const [si, sn] = (opts.shard ?? '0/1').split('/').map(Number);
const runDir = path.resolve(opts.resume ?? path.join(HERE, '../results', `mind2web-nano-${new Date().toISOString().replace(/[:.]/g, '-')}`));
fs.mkdirSync(runDir, { recursive: true });

let tasks = JSON.parse(fs.readFileSync(path.resolve(HERE, opts.all ? (process.env.E2E_TASKS ?? 'Online_Mind2Web.json') : 'slice.json'), 'utf8'));
tasks = tasks.tasks ?? tasks;
if (opts.only) tasks = tasks.filter(t => opts.only.split(',').includes(t.task_id));
if (opts.limit) tasks = tasks.slice(0, Number(opts.limit));
const mine = tasks.filter((_, n) => n % sn === si);
const done = t => {
  try {
    return !['harness_error', 'provider_down'].includes(JSON.parse(fs.readFileSync(path.join(runDir, t.task_id, 'result.json'), 'utf8')).outcome);
  } catch {
    return false;
  }
};
const todo = mine.filter(t => !done(t));
console.log(`${mine.length} tasks in shard ${si}/${sn}, ${todo.length} to run -> ${runDir}`);

// run.mjs's rule, read from this agent's proxy log (one worker per log): a task whose last model call failed on the
// provider's side says nothing about the agent, so it is set aside and run again.
const providerEnded = since => {
  if (!process.env.E2E_PROXY_LOG) return false;
  try {
    const rows = fs.readFileSync(process.env.E2E_PROXY_LOG, 'utf8').trim().split('\n').map(line => JSON.parse(line));
    const last = rows.filter(row => Date.parse(row.at) >= since).at(-1);
    return !!last && (last.status === 0 || last.status === 403 || last.status === 429 || last.status >= 500);
  } catch {
    return false;
  }
};

/** The provider refused the key or project: it does not clear by itself, so the run stops. */
const refused = since => {
  if (!process.env.E2E_PROXY_LOG) return false;
  try {
    const rows = fs.readFileSync(process.env.E2E_PROXY_LOG, 'utf8').trim().split('\n').map(line => JSON.parse(line));
    const recent = rows.filter(row => Date.parse(row.at) >= since);
    return recent.length > 0 && recent.every(row => row.status === 401 || row.status === 403);
  } catch {
    return false;
  }
};

async function launch() {
  const profile = fs.mkdtempSync(path.join(os.tmpdir(), 'nano-e2e-'));
  const browser = await puppeteer.launch({
    executablePath: CHROMIUM,
    headless: true,
    userDataDir: profile,
    defaultViewport: null,
    protocolTimeout: 60_000,
    ignoreDefaultArgs: ['--disable-extensions'],
    args: [...hostArgs(), `--disable-extensions-except=${DIST}`, `--load-extension=${DIST}`, '--no-first-run', '--no-default-browser-check', '--window-size=1400,900', '--disable-features=HttpsUpgrades'],
  });
  const worker = await browser.waitForTarget(t => t.type() === 'service_worker' && t.url().startsWith('chrome-extension://'), { timeout: 30_000 });
  const id = new URL(worker.url()).host;
  return { browser, profile, id };
}

/** Provider, key and settings, written the way Settings would; the model is the default for every new conversation. */
async function configure(panel) {
  await panel.evaluate(
    async ({ key, model, turns, BASEURL, KIND }) => {
      const WIRE_MODEL = model;
      await chrome.storage.local.set({
        'nb.providers': [{ id: 'g', kind: KIND, name: KIND === 'gemini' ? 'Gemini' : 'E2E server', ...(BASEURL ? { baseUrl: BASEURL } : {}), models: [{ name: WIRE_MODEL }] }],
        'nb.keys': { g: key },
        'nb.settings': {
          defaultMode: 'auto', defaultModel: { providerId: 'g', model: WIRE_MODEL }, reasoning: 'medium', turnCap: turns, customInstructions: '',
          theme: 'system', uiLanguage: 'auto', responseLanguage: 'auto', voiceModel: null, dictationLanguage: 'auto',
          autoNoticeShown: true, agentTabsOnEnd: 'leave', onboarded: true, analyticsPing: false, analyticsStats: false, pageBorder: false,
        },
      });
    },
    { key: KEY, model: WIRE_MODEL, turns: TURNS, BASEURL, KIND },
  );
}

async function runTask(session, task) {
  const { browser, id } = session;
  const dir = path.join(runDir, task.task_id);
  const shots = path.join(dir, 'trajectory');
  fs.mkdirSync(shots, { recursive: true });
  const t0 = Date.now();
  const web = await browser.newPage();
  const base = { task_id: task.task_id, task: task.confirmed_task, website: task.website, level: task.level, reference_length: task.reference_length, agent: 'nanobrowser-0.3.0', harness: { model: MODEL, turns: TURNS, maxMs: MAX_MS } };
  const save = fields => {
    fs.writeFileSync(path.join(dir, 'result.json'), JSON.stringify({ ...base, final_result_response: '', action_history: [], screenshots: [], ...fields }, null, 2));
  };
  let status = 0;
  try {
    const r = await web.goto(task.website, { waitUntil: 'domcontentloaded', timeout: 45_000 });
    status = r?.status() ?? 0;
  } catch (error) {
    save({ outcome: 'site_down', detail: String(error.message).slice(0, 200), seconds: 0 });
    await web.close().catch(() => {});
    return 'site_down';
  }
  if ([401, 403, 451].includes(status)) {
    save({ outcome: 'site_blocked', detail: `start page answered ${status}`, seconds: 0 });
    await web.close().catch(() => {});
    return 'site_blocked';
  }
  await web.bringToFront();
  const here = web.url();
  const tabId = await session.control.evaluate(async href => (await chrome.tabs.query({})).filter(t => t.url === href).at(-1)?.id, here);
  // A fresh panel page and port per task, as a new side panel would open.
  const panel = await browser.newPage();
  await panel.goto(`chrome-extension://${id}/sidepanel.html`);
  await sleep(1500);
  await panel.evaluate(() => {
    window.__ev = [];
    window.__port = chrome.runtime.connect({ name: 'nb-panel' });
    window.__port.onMessage.addListener(m => window.__ev.push(m.type === 'snapshot' ? { ...m, entries: m.entries } : m));
  });
  const tid = tabId;
  if (!tid) throw new Error('no tab id for the task page');
const post = m =>
    panel.evaluate(x => {
      try {
        window.__port.postMessage(x);
      } catch {
        window.__port = chrome.runtime.connect({ name: 'nb-panel' });
        window.__port.onMessage.addListener(e => window.__ev.push(e));
        window.__port.postMessage(x);
      }
    }, m);
  await post({ type: 'subscribe', tabId: tid, conversationId: null });
  await sleep(800);
  // The panel above is a tab here (a real side panel is not): the agent's page must be the visible one, as in run.mjs,
  // or Chromium throttles it and screenshots stall.
  await web.bringToFront();
  await post({ type: 'send', tabId: tid, conversationId: null, text: task.confirmed_task, attachments: [], context: [], mode: 'auto', model: { providerId: 'g', model: WIRE_MODEL }, reasoning: 'medium' });

  let shot = 0;
  let seen = 0;
  let status2 = 'running';
  let usage = null;
  let conversationId = null;
  let ended = false;
  // The tab the agent works in (it can open others); the start tab until it says otherwise.
  let shown = web;
  const follow = async tab => {
    const url = await session.control.evaluate(async n => (await chrome.tabs.get(n).catch(() => null))?.url, tab);
    const page = (await browser.pages()).find(p => p.url() === url);
    if (page) shown = page;
  };
  const snap = async () => {
    if (shot >= 40) return;
    try {
      // Bounded like run.mjs's screenshots.
      await Promise.race([shown.screenshot({ path: path.join(shots, `${String(shot++).padStart(2, '0')}.png`) }), sleep(10_000)]);
    } catch {
      // the page may be navigating
    }
  };
  while (Date.now() - t0 < MAX_MS) {
    await sleep(500);
    const events = await panel.evaluate(from => window.__ev.slice(from), seen).catch(() => []);
    seen += events.length;
    // WebGenie's screenshot rule (run.mjs): after each action, once the page has loaded (at most 5 s) plus 1 s.
    const acted = events.filter(e => e.type === 'tool_execution_end');
    if (acted.length) {
      const at = /\btab (\d+)/.exec(acted.at(-1).row?.text ?? '')?.[1];
      if (at) await follow(Number(at));
      await shown.waitForFunction(() => document.readyState === 'complete', { timeout: 5000 }).catch(() => {});
      await sleep(1000);
      await snap();
    }
    for (const e of events) {
      if (e.type === 'run_status') status2 = e.status;
      if (e.type === 'usage') usage = e.total;
      if (e.type === 'bound' && e.conversationId) conversationId = e.conversationId;
      if (e.conversationId && !conversationId) conversationId = e.conversationId;
    }
    if (['done', 'failed', 'stopped', 'capped', 'interrupted'].includes(status2)) {
      ended = true;
      break;
    }
    if (status2 === 'awaiting_user') {
      // The benchmark's rule: a request for details or approval is answered that none are given; counted as asked.
      const prompts = await panel.evaluate(() => (window.__ev.filter(e => e.type === 'prompt_open').at(-1) ?? null));
      if (prompts) {
        base.asked = (base.asked ?? 0) + 1;
        await post({ type: 'answer', promptId: prompts.prompt.id, answer: prompts.prompt.kind === 'ask-input' ? 'Proceed with any reasonable choice.' : 'no' });
        await sleep(1000);
      }
      if ((base.asked ?? 0) > 8) break;
    }
  }
  const took = Math.round((Date.now() - t0) / 1000); // the agent's time, before the harness's last screenshot
  await snap();
  // The conversation as the panel shows it: the answer and every tool the agent used.
  await post({ type: 'subscribe', tabId: tid, conversationId });
  await sleep(1500);
  const snapshot = await panel.evaluate(() => window.__ev.filter(e => e.type === 'snapshot').at(-1) ?? null);
  const entries = snapshot?.entries ?? [];
  const assistant = entries.filter(e => e.kind === 'assistant');
  const rows = assistant.flatMap(e => e.tools ?? []);
  const answer = assistant.at(-1)?.text ?? '';
  const history = rows.map(r => `${r.tool} ${JSON.stringify(r.args ?? {}).slice(0, 300)}${r.status === 'failed' ? ' -> FAILED' : ''}`);
  if (answer) history.push(`TASK_COMPLETE -> ANSWER: ${answer}`);
  const events = await panel.evaluate(() => window.__ev.map(e => (e.type === 'snapshot' ? { type: 'snapshot', status: e.status } : e))).catch(() => []);
  fs.writeFileSync(path.join(dir, 'events.jsonl'), events.map(e => JSON.stringify(e)).join('\n'));
  fs.writeFileSync(path.join(dir, 'conversation.json'), JSON.stringify(snapshot, null, 2));
  let outcome = ended && status2 === 'done' ? 'task.ok' : ended ? 'task.fail' : 'limit_time';
  if (outcome !== 'task.ok' && providerEnded(t0)) outcome = 'provider_down';
  save({
    outcome, detail: `status ${status2}${snapshot?.reason ? `: ${snapshot.reason}` : ''}`, seconds: took, steps: rows.length,
    final_result_response: answer, action_history: history, asked: base.asked ?? 0,
    metrics: { tokens: { input: usage?.input ?? 0, output: usage?.output ?? 0, cacheRead: usage?.cacheRead ?? 0 }, cost: usage?.cost ?? null },
  });
  await post({ type: 'stop', conversationId }).catch(() => {});
  await panel.close().catch(() => {});
  await web.close().catch(() => {});
  return outcome;
}

let session = null;
let sinceLaunch = 0;
for (const task of todo) {
  if (!session || sinceLaunch >= 10) {
    if (session) {
      await session.browser.close().catch(() => {});
      fs.rmSync(session.profile, { recursive: true, force: true });
    }
    session = await launch();
    session.control = await session.browser.newPage();
    await session.control.goto(`chrome-extension://${session.id}/sidepanel.html`);
    await sleep(1500);
    await configure(session.control);
    sinceLaunch = 0;
  }
  sinceLaunch++;
  let outcome;
  const startedAt = Date.now();
  try {
    outcome = await runTask(session, task);
  } catch (error) {
    outcome = `harness_error: ${String(error.message).slice(0, 120)}`;
    fs.mkdirSync(path.join(runDir, task.task_id), { recursive: true });
    fs.writeFileSync(path.join(runDir, task.task_id, 'result.json'), JSON.stringify({ task_id: task.task_id, task: task.confirmed_task, website: task.website, level: task.level, outcome: 'harness_error', detail: outcome, final_result_response: '', action_history: [], screenshots: [] }, null, 2));
    sinceLaunch = 99; // a fresh browser after a harness error
  }
  console.log(`${task.task_id} [${task.level}] ${outcome}`);
  if (refused(startedAt)) {
    console.log('the model provider refused every call of this task; stopping the run');
    break;
  }
}
if (session) {
  await session.browser.close().catch(() => {});
  fs.rmSync(session.profile, { recursive: true, force: true });
}
console.log('shard done');
