// Takes the site's still pictures of the panel and the settings: the real extension (dist/) on made-up shops served here,
// with scripted model replies, so it needs no key and no network. Every state is taken in the light and the dark scheme.
//   pnpm build && node website/shoot-panel.mjs [dist]     needs ImageMagick; writes public/assets/{panel,options}-{light,dark}*.webp
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';
import { execFileSync } from 'node:child_process';

const HERE = import.meta.dirname;
const puppeteer = createRequire(path.join(HERE, '../chrome-extension/package.json'))('puppeteer-core');
const DIST = path.resolve(process.argv[2] ?? path.join(HERE, '../dist'));
const OUT = path.join(HERE, 'public/assets');
const sleep = ms => new Promise(r => setTimeout(r, ms));
const until = async (test, what, ms = 40_000) => {
  for (const end = Date.now() + ms; Date.now() < end; await sleep(100)) if (await test()) return;
  throw new Error(`never happened: ${what}`);
};

const SHOPS = {
  'aurora-audio.example': { name: 'Aurora Audio', price: '$189.00', colour: '#36106e' },
  'hificorner.example': { name: 'Hi-Fi Corner', price: '$164.00', colour: '#7a3b10' },
  'soundbarn.example': { name: 'Sound Barn', price: '$179.00', colour: '#1c4a43' },
};
const site = http.createServer((req, res) => {
  const shop = SHOPS[req.headers.host?.split(':')[0]];
  if (!shop || req.url !== '/') return void res.writeHead(404).end();
  res.writeHead(200, { 'content-type': 'text/html' }).end(`<!doctype html><title>Meridian 700 headphones | ${shop.name}</title>
<style>body{margin:0;font:18px system-ui;color:#222}header{padding:22px 48px;font:600 24px Georgia;background:${shop.colour};color:#fff}main{display:grid;grid-template-columns:1fr 1fr;gap:56px;padding:48px}
.pic{display:grid;place-items:center;height:400px;border-radius:18px;background:#efeaf4}h1{font:400 42px Georgia;margin:0 0 12px}.p{font-size:32px;font-weight:600}button{padding:16px 30px;border:0;border-radius:10px;background:${shop.colour};color:#fff;font:600 18px system-ui}</style>
<header>${shop.name}</header><main><div class=pic><svg width=240 viewBox="0 0 100 100" fill=none stroke="${shop.colour}" stroke-width=7 stroke-linecap=round><path d="M16 62V50a34 34 0 0 1 68 0v12"/><rect x=10 y=56 width=16 height=28 rx=7 fill="${shop.colour}"/><rect x=74 y=56 width=16 height=28 rx=7 fill="${shop.colour}"/></svg></div>
<div><h1>Meridian 700</h1><p>Wireless noise-cancelling headphones</p><p class=p>${shop.price}</p><p>In stock: Black, Sand</p><button>Add to basket</button></div></main>`);
});

let answer = null; // (actor, everything asked, tool names) => [tool, arguments], prose, or 'wait'
const text = m => (typeof m.content === 'string' ? m.content : (m.content ?? []).map(p => p.text ?? '').join('\n'));
const model = http.createServer(async (req, res) => {
  let raw = '';
  for await (const chunk of req) raw += chunk;
  if (!answer || req.method !== 'POST') return void res.writeHead(404).end('{}');
  const body = JSON.parse(raw);
  const names = (body.tools ?? []).map(t => t.function.name);
  const actor = names.includes('plan') ? 'planner' : names.includes('click_element') ? 'navigator' : 'other';
  const side = { plan_parts: { independent: false, confidence: 0, parts: [] }, facts_about_user: { facts: [] }, intent_check: { asked: true }, verdicts: { verdicts: [] } };
  const reply = answer(actor, body.messages.map(text).join('\n'), names) ?? (names[0] ? [names[0], side[names[0]] ?? {}] : 'Done.');
  if (reply === 'wait') return; // held for the picture
  if (actor !== 'other') await sleep(900);
  const said = typeof reply === 'string' ? reply : null;
  const call = said ? null : { id: `c${Math.random()}`, type: 'function', function: { name: reply[0], arguments: JSON.stringify(actor === 'navigator' ? { memory: 'ok', ...reply[1] } : reply[1]) } };
  res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({
    id: 'x', object: 'chat.completion', created: 1, model: body.model,
    choices: [{ index: 0, finish_reason: said ? 'stop' : 'tool_calls', message: { role: 'assistant', content: said, ...(call ? { tool_calls: [call] } : {}) } }],
    usage: { prompt_tokens: 1000, completion_tokens: 50, total_tokens: 1050 },
  }));
});
const plan = next_goal => ['plan', { done: false, macro_objective: 'EXPLORE_PAGE', next_goal, final_phase: false, requirements: [] }];
const finish = final_answer => ['plan', { done: true, macro_objective: 'VERIFY_STATE', next_goal: 'Report', final_phase: true, requirements: [], final_answer }];
const open = host => ['go_to_url', { url: `http://${host}/`, commits: 'none' }];

const listen = server => new Promise(r => server.listen(0, '127.0.0.1', () => r(server.address().port)));
const [sitePort, modelPort] = [await listen(site), await listen(model)];
const profile = fs.mkdtempSync(path.join(os.tmpdir(), 'wg-stills-'));
const browser = await puppeteer.launch({
  executablePath: process.env.CHROMIUM_PATH ?? '/usr/bin/chromium', headless: true, userDataDir: profile, defaultViewport: null,
  args: ['--window-size=1280,860', `--disable-extensions-except=${DIST}`, `--load-extension=${DIST}`, '--no-sandbox', '--lang=en-GB', `--host-resolver-rules=MAP *.example 127.0.0.1:${sitePort}`],
});
try {
  const worker = await browser.waitForTarget(t => t.type() === 'service_worker' && t.url().includes('background'), { timeout: 20_000 });
  const id = new URL(worker.url()).host;
  const options = await browser.newPage();
  await options.goto(`chrome-extension://${id}/options/index.html`);
  await options.evaluate(async baseUrl => {
    const agent = { provider: 'demo', modelName: 'scripted', parameters: {} };
    await chrome.storage.local.set({
      'llm-api-keys': { providers: { demo: { type: 'custom_openai', name: 'Demo', apiKey: 'none', baseUrl, modelNames: ['scripted'], createdAt: 1 } } },
      'agent-models': { agents: { navigator: agent, planner: agent } },
      'general-settings': { dataDisclosureAcceptedAt: Date.now(), defaultMode: 'normal' },
      'analytics-settings': { enabled: false },
    });
  }, `http://127.0.0.1:${modelPort}/v1`);
  const shoot = async (page, name, size, wide, of) => {
    await page.setViewport(size);
    for (const scheme of ['light', 'dark']) {
      await options.evaluate(s => chrome.storage.local.set({ 'appearance-settings': { theme: 'lamplight', scheme: s, textSize: 'md', animations: true, defaultMode: 'auto' } }), scheme);
      await sleep(1300);
      const png = path.join(profile, 'shot.png');
      // One part of the panel, with a little of the ground around it.
      const box = of && (await page.$eval(of, el => { const r = el.getBoundingClientRect(); return { x: 0, y: r.y - 16, width: innerWidth, height: r.height + 32 }; }));
      await page.screenshot({ path: png, ...(box ? { clip: box } : {}) });
      execFileSync('magick', [png, '-resize', `${wide}x`, '-quality', '88', path.join(OUT, name.replace('*', scheme))]);
    }
    console.log(name);
  };
  await options.evaluate(() => { location.hash = 'general'; });
  await shoot(options, 'options-*.webp', { width: 1200, height: 744, deviceScaleFactor: 1.5 }, 1400);

  const tab = await browser.newPage();
  const TALL = { width: 400, height: 781, deviceScaleFactor: 2 };
  const fresh = async () => {
    await tab.goto('http://aurora-audio.example/');
    const panel = await browser.newPage();
    await panel.setViewport(TALL);
    await panel.evaluateOnNewDocument(() => {
      const query = chrome.tabs.query.bind(chrome.tabs);
      chrome.tabs.query = (info, callback) => {
        const found = query(info?.active ? { url: ['http://*/*'] } : info).then(tabs => (info?.active ? tabs.slice(0, 1) : tabs));
        return callback ? void found.then(callback) : found;
      };
      // The greeting of a morning, whenever this is run.
      Date.prototype.getHours = () => 9;
    });
    await panel.goto(`chrome-extension://${id}/side-panel/index.html`);
    await panel.waitForSelector('textarea:not([disabled])');
    await sleep(900);
    return panel;
  };
  const press = (panel, words) => panel.evaluate(w => [...document.querySelectorAll('button')].find(b => new RegExp(w, 'i').test(`${b.innerText} ${b.getAttribute('aria-label') ?? ''}`))?.click(), words);
  const shows = (panel, words) => until(() => panel.evaluate(w => new RegExp(w).test(document.body.innerText), words), words);
  const send = async (panel, words) => { await panel.type('textarea', words); await panel.keyboard.press('Enter'); };

  let panel = await fresh();
  await shoot(panel, 'panel-*-empty.webp', TALL, 640);

  // One task: working, a question, the answer.
  // Which reply is due follows from where the task is, so a request the extension sends twice gets the same one.
  let at = 'look';
  const ask = ['ask_human', { question: 'Both shops have it in two colours. Which one should I compare?', options: ['Black', 'Sand', 'Either, pick the cheaper'] }];
  answer = actor => {
    if (actor === 'planner') return at === 'done' ? finish('**Hi-Fi Corner is cheaper by $25.00.**\n\n| Shop | Price | Colour |\n|---|---|---|\n| [Hi-Fi Corner](http://hificorner.example/) | $164.00 | Black |\n| [Aurora Audio](http://aurora-audio.example/) | $189.00 | Black |\n\nBoth have the black model in stock. I have not added anything to a basket.\n\nSources\n1. [Hi-Fi Corner](http://hificorner.example/)\n2. [Aurora Audio](http://aurora-audio.example/)') : plan(at === 'chosen' ? 'Compare the black model' : 'Read the price at Aurora Audio, then at Hi-Fi Corner');
    if (actor !== 'navigator') return undefined;
    if (at === 'look') { at = 'open'; return ['find_in_page', { query: 'Meridian 700' }]; }
    if (at === 'open') { at = 'hold'; return open('hificorner.example'); }
    if (at === 'hold') { at = 'held'; return 'wait'; }
    if (at === 'held') return 'wait';
    if (at === 'ask') return ask;
    at = 'done';
    return ['done', { text: 'Hi-Fi Corner is cheaper.', success: true }];
  };
  await send(panel, 'Compare the price of the Meridian 700 headphones at Aurora Audio and Hi-Fi Corner');
  await until(() => at === 'held', 'two steps done');
  await sleep(1500);
  await shoot(panel, 'panel-*-working.webp', TALL, 640);
  at = 'ask'; // the call that waits is sent again by the extension after a while
  await shows(panel, 'Which one should I compare');
  await sleep(1200);
  await shoot(panel, 'panel-*-question.webp', TALL, 640);
  at = 'chosen';
  await press(panel, '^Black');
  await sleep(300);
  await press(panel, '^(send|submit|continue|confirm)');
  await shows(panel, 'cheaper by');
  await sleep(1500);
  await shoot(panel, 'panel-*-answer.webp', TALL, 640);
  await panel.close();

  // Three parts at once, the first one done.
  panel = await fresh();
  const parts = Object.entries(SHOPS).map(([host, shop], i) => ({ id: `p${i}`, goal: `Price at ${shop.name}`, host, shop }));
  const seen = {};
  answer = (actor, all, names) => {
    if (names[0] === 'plan_parts') return ['plan_parts', { independent: true, confidence: 0.95, parts: parts.map(({ id: part, goal, host }) => ({ id: part, goal, site: `http://${host}/`, mode: 'parallel-safe', dependsOn: [], successCriteria: 'the price is known', steps: 8 })) }];
    const part = parts.find(p => all.includes(p.goal));
    if (!part || actor === 'other') return undefined;
    const n = (seen[part.id + actor] = (seen[part.id + actor] ?? 0) + 1);
    const found = `${part.shop.name}: ${part.shop.price}`;
    if (actor === 'planner') return n === 1 ? plan(`Read the price at ${part.shop.name}`) : finish(found);
    if (part.id !== 'p0') return n === 1 ? ['find_in_page', { query: 'Meridian 700' }] : 'wait';
    return n === 1 ? ['save_findings', { text: found, quote: part.shop.price }] : ['done', { text: found, success: true }];
  };
  await press(panel, 'WebGenie.*Normal|Normal');
  await sleep(400);
  await press(panel, '^\\s*Parallel');
  await sleep(300);
  await send(panel, 'Compare the price of the Meridian 700 at Aurora Audio, Hi-Fi Corner and Sound Barn');
  await shows(panel, 'Done');
  await sleep(1500);
  await shoot(panel, 'panel-*-swarm-top.webp', { width: 400, height: 625, deviceScaleFactor: 2 }, 640);
  await panel.close();

  // The research plan, before anything runs.
  panel = await fresh();
  answer = (actor, all, names) => (names[0] === 'research_plan' ? ['research_plan', { questions: ['Which e-readers under $150 are sold now?', 'How do reviewers rate their screens?', 'Which ones read library books?', 'What do they cost today?'] }] : undefined);
  await press(panel, 'WebGenie.*Normal|Normal');
  await sleep(400);
  await press(panel, '^\\s*Research');
  await sleep(300);
  await send(panel, 'Which e-reader under $150 should I buy?');
  await until(() => panel.evaluate(() => [...document.querySelectorAll('textarea')].some(i => /library/.test(i.value))), 'the research plan');
  await sleep(1200);
  await shoot(panel, 'panel-*-research.webp', TALL, 640, '.wg-plan');
} finally {
  await browser.close();
  model.close();
  site.close();
  fs.rmSync(profile, { recursive: true, force: true });
}
