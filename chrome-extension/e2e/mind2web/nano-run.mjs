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

const HERE = import.meta.dirname;
const DIST = path.resolve(process.env.E2E_DIST ?? '');
const KEY = process.env.E2E_GEMINI_KEY ?? (process.env.E2E_NANO_BASEURL ? 'proxy-supplies-the-token' : undefined);
// E2E_NANO_BASEURL: Vertex's OpenAI-compatible endpoint (Nanobrowser has no Vertex provider); the rate proxy adds the token.
const BASEURL = process.env.E2E_NANO_BASEURL;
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

let tasks = JSON.parse(fs.readFileSync(path.join(HERE, opts.all ? 'Online_Mind2Web.json' : 'slice.json'), 'utf8'));
tasks = tasks.tasks ?? tasks;
if (opts.only) tasks = tasks.filter(t => opts.only.split(',').includes(t.task_id));
if (opts.limit) tasks = tasks.slice(0, Number(opts.limit));
const mine = tasks.filter((_, n) => n % sn === si);
const done = t => {
  try {
    return JSON.parse(fs.readFileSync(path.join(runDir, t.task_id, 'result.json'), 'utf8')).outcome !== 'harness_error';
  } catch {
    return false;
  }
};
const todo = mine.filter(t => !done(t));
console.log(`${mine.length} tasks in shard ${si}/${sn}, ${todo.length} to run -> ${runDir}`);

async function launch() {
  const profile = fs.mkdtempSync(path.join(os.tmpdir(), 'nano-e2e-'));
  const browser = await puppeteer.launch({
    executablePath: CHROMIUM,
    headless: true,
    userDataDir: profile,
    defaultViewport: null,
    protocolTimeout: 60_000,
    ignoreDefaultArgs: ['--disable-extensions'],
    args: [...(process.env.E2E_PROXY_PORT ? [`--host-resolver-rules=MAP ${process.env.E2E_PROXY_HOST ?? 'generativelanguage.googleapis.com'} 127.0.0.1:${process.env.E2E_PROXY_PORT}`, '--ignore-certificate-errors'] : []), `--disable-extensions-except=${DIST}`, `--load-extension=${DIST}`, '--no-first-run', '--no-default-browser-check', '--window-size=1400,900', '--disable-features=HttpsUpgrades'],
  });
  const worker = await browser.waitForTarget(t => t.type() === 'service_worker' && t.url().startsWith('chrome-extension://'), { timeout: 30_000 });
  const id = new URL(worker.url()).host;
  return { browser, profile, id };
}

/** Provider, key and settings, written the way Settings would; the model is the default for every new conversation. */
async function configure(panel) {
  await panel.evaluate(
    async ({ key, model, turns, BASEURL }) => {
      const WIRE_MODEL = model;
      await chrome.storage.local.set({
        'nb.providers': [{ id: 'g', kind: BASEURL ? 'openai-compatible' : 'gemini', name: 'Gemini', ...(BASEURL ? { baseUrl: BASEURL } : {}), models: [{ name: WIRE_MODEL }] }],
        'nb.keys': { g: key },
        'nb.settings': {
          defaultMode: 'auto', defaultModel: { providerId: 'g', model: WIRE_MODEL }, reasoning: 'medium', turnCap: turns, customInstructions: '',
          theme: 'system', uiLanguage: 'auto', responseLanguage: 'auto', voiceModel: null, dictationLanguage: 'auto',
          autoNoticeShown: true, agentTabsOnEnd: 'leave', onboarded: true, analyticsPing: false, analyticsStats: false, pageBorder: false,
        },
      });
    },
    { key: KEY, model: WIRE_MODEL, turns: TURNS, BASEURL },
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
  await post({ type: 'send', tabId: tid, conversationId: null, text: task.confirmed_task, attachments: [], context: [], mode: 'auto', model: { providerId: 'g', model: WIRE_MODEL }, reasoning: 'medium' });

  let shot = 0;
  let seen = 0;
  let status2 = 'running';
  let usage = null;
  let conversationId = null;
  let ended = false;
  const snap = async () => {
    if (shot >= 40) return;
    try {
      await web.screenshot({ path: path.join(shots, `${String(shot++).padStart(2, '0')}.png`) });
    } catch {
      // the page may be navigating
    }
  };
  while (Date.now() - t0 < MAX_MS) {
    await sleep(2500);
    const events = await panel.evaluate(from => window.__ev.slice(from), seen).catch(() => []);
    if (events.length) {
      seen += events.length;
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
  const outcome = ended && status2 === 'done' ? 'task.ok' : ended ? 'task.fail' : 'limit_time';
  save({
    outcome, detail: `status ${status2}${snapshot?.reason ? `: ${snapshot.reason}` : ''}`, seconds: Math.round((Date.now() - t0) / 1000), steps: rows.length,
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
  try {
    outcome = await runTask(session, task);
  } catch (error) {
    outcome = `harness_error: ${String(error.message).slice(0, 120)}`;
    fs.mkdirSync(path.join(runDir, task.task_id), { recursive: true });
    fs.writeFileSync(path.join(runDir, task.task_id, 'result.json'), JSON.stringify({ task_id: task.task_id, task: task.confirmed_task, website: task.website, level: task.level, outcome: 'harness_error', detail: outcome, final_result_response: '', action_history: [], screenshots: [] }, null, 2));
    sinceLaunch = 99; // a fresh browser after a harness error
  }
  console.log(`${task.task_id} [${task.level}] ${outcome}`);
}
if (session) {
  await session.browser.close().catch(() => {});
  fs.rmSync(session.profile, { recursive: true, force: true });
}
console.log('shard done');
