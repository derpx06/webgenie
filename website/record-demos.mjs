// Records the home page's demos: the real extension (dist/) in Chromium, driven through its real side panel, on the made-up
// sites in demo/pages.mjs. The model's replies are scripted below, so it needs no key and no request leaves the machine.
//   pnpm build && node website/record-demos.mjs [dist] [--only compare,form,filter]     needs ffmpeg and ImageMagick
// Writes assets/demo-<name>.{webm,mp4,jpg}.
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';
import { execFileSync } from 'node:child_process';
import { HOSTS } from './demo/pages.mjs';

const HERE = import.meta.dirname;
const puppeteer = createRequire(path.join(HERE, '../chrome-extension/package.json'))('puppeteer-core');
const args = process.argv.slice(2);
const only = args.includes('--only') ? args.splice(args.indexOf('--only'), 2)[1].split(',') : null;
const DIST = path.resolve(args[0] ?? path.join(HERE, '../dist'));
const SCALE = 1.5;
const PAGE = { width: 860, height: 640 };
const PANEL = { width: 400, height: 640, deviceScaleFactor: SCALE };
const sleep = ms => new Promise(r => setTimeout(r, ms));

const at = (state, pattern) => Number(state.split('\n').map(line => /^\s*\*?\[(\d+)\]\^?\s*<.*$/.exec(line)).find(m => m && pattern.test(m[0]))?.[1] ?? 999);
const plan = next_goal => () => ['plan', { done: false, macro_objective: 'EXPLORE_PAGE', next_goal, final_phase: false, requirements: [] }];
const finish = final_answer => () => ['plan', { done: true, macro_objective: 'VERIFY_STATE', next_goal: 'Report', final_phase: true, requirements: [], final_answer }];
const act = (name, given) => state => [name, typeof given === 'function' ? given(state) : given];
const type = (field, text) => act('input_text', state => ({ index: at(state, field), text }));
const pick = (field, text) => act('select_dropdown_option', state => ({ index: at(state, field), text }));
const done = text => act('done', { text, success: true });

const DEMOS = {
  compare: {
    start: 'harbour-hifi.example',
    task: 'Compare the Aria 5 headphones at Harbour Hi-Fi and Northgate, delivery included.',
    planner: [plan('Read the price and delivery at both shops'), finish('**Northgate is cheaper by $14.00** once delivery is included.\n\n| Shop | Price | Delivery | Total |\n|---|---|---|---|\n| Northgate | $244.00 | Free | **$244.00** |\n| Harbour Hi-Fi | $249.00 | $9.00 | $258.00 |\n\nBoth have black in stock.')],
    navigator: [
      act('save_findings', { text: 'Harbour Hi-Fi: $249.00, delivery $9.00', quote: 'Delivery: $9.00, two days' }),
      act('go_to_url', { url: 'http://northgate.example/', commits: 'none' }),
      act('save_findings', { text: 'Northgate: $244.00, free delivery', quote: 'Delivery: free, next day' }),
      done('Northgate is cheaper: $244.00 with free delivery. Harbour Hi-Fi is $249.00 plus $9.00 delivery.'),
    ],
    end: /cheaper by/,
  },
  form: {
    start: 'fennel.example',
    task: 'Book a table for 4 on Friday at 19:00, name Sam Rivera. We need a high chair. Fill it in but don’t send it.',
    planner: [plan('Fill in the booking form without sending it'), finish('The form is filled in and **not sent**.\n\n- Sam Rivera, 4 guests\n- Friday at 19:00\n- Note: one high chair, please\n\nCheck it, then press **Request table** yourself.')],
    navigator: [type(/Name/, 'Sam Rivera'), pick(/Guests/, '4'), pick(/Day/, 'Friday'), pick(/Time/, '19:00'), type(/Anything/, 'One high chair, please'), done('The form is filled in and not sent.')],
    end: /not sent/,
  },
  filter: {
    start: 'openings.example',
    task: 'Find remote, part-time design jobs on this page.',
    planner: [plan('Filter the list by Remote and Part-time'), finish('**3 jobs** are remote and part-time:\n\n1. Product designer, Lumen Maps\n2. Illustrator, Paper Fox Press\n3. Motion designer, Slow Radio')],
    navigator: [act('apply_filter', s => ({ index: at(s, /Location/), choice: 'Remote' })), act('apply_filter', s => ({ index: at(s, /Hours/), choice: 'Part-time' })), done('Product designer at Lumen Maps, Illustrator at Paper Fox Press and Motion designer at Slow Radio.')],
    end: /3 jobs/,
  },
};

let turn = null;
const text = m => (typeof m.content === 'string' ? m.content : (m.content ?? []).map(p => p.text ?? '').join('\n'));
const site = http.createServer((req, res) => {
  if (req.url === '/geist.woff2') return void res.end(fs.readFileSync(path.join(HERE, 'assets/geist-latin-wght-normal.woff2')));
  const body = HOSTS[req.headers.host?.split(':')[0]]?.[req.url];
  res.writeHead(body ? 200 : 404, { 'content-type': 'text/html' }).end(body ?? '');
});
const model = http.createServer(async (req, res) => {
  let raw = '';
  for await (const chunk of req) raw += chunk;
  if (!turn || req.method !== 'POST') return void res.writeHead(404).end('{}');
  const body = JSON.parse(raw);
  const names = (body.tools ?? []).map(t => t.function.name);
  const actor = names.includes('plan') ? 'planner' : names.includes('click_element') ? 'navigator' : 'other';
  const side = { plan_parts: { independent: false, confidence: 0, parts: [] }, facts_about_user: { facts: [] }, intent_check: { asked: true } };
  const queue = turn[actor] ?? [];
  const reply = queue.length > 1 ? queue.shift() : queue[0] ?? (() => [names[0], side[names[0]] ?? {}]);
  const [name, given] = reply(text(body.messages.at(-1)));
  if (process.env.DEBUG) console.log(actor, name, JSON.stringify(given).slice(0, 160));
  if (actor !== 'other') await sleep(700);
  res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({
    id: 'x', object: 'chat.completion', created: 1, model: body.model,
    choices: [{ index: 0, finish_reason: 'tool_calls', message: { role: 'assistant', content: null, tool_calls: [{ id: `c${Math.random()}`, type: 'function', function: { name, arguments: JSON.stringify(actor === 'navigator' ? { memory: 'ok', ...given } : given) } }] } }],
    usage: { prompt_tokens: 1000, completion_tokens: 50, total_tokens: 1050 },
  }));
});
const listen = server => new Promise(r => server.listen(0, '127.0.0.1', () => r(server.address().port)));
const [sitePort, modelPort] = [await listen(site), await listen(model)];
const profile = fs.mkdtempSync(path.join(os.tmpdir(), 'wg-demo-'));
const work = fs.mkdtempSync(path.join(os.tmpdir(), 'wg-demo-frames-'));
const browser = await puppeteer.launch({
  executablePath: process.env.CHROMIUM_PATH ?? '/usr/bin/chromium', headless: true, userDataDir: profile, defaultViewport: null,
  // Room for the tab strip and Chrome's debugging bar; frames are cut to PAGE. A set viewport is lost when WebGenie attaches.
  args: ['--window-size=900,860', `--force-device-scale-factor=${SCALE}`, `--disable-extensions-except=${DIST}`, `--load-extension=${DIST}`, '--no-sandbox', `--host-resolver-rules=MAP *.example 127.0.0.1:${sitePort}`],
});

/** The page, in front: every frame the browser paints. */
const watch = async (page, dir) => {
  fs.mkdirSync(dir, { recursive: true });
  const cdp = await page.createCDPSession();
  const frames = [];
  cdp.on('Page.screencastFrame', ({ data, metadata, sessionId }) => {
    const file = `f${String(frames.length).padStart(5, '0')}.jpg`;
    fs.writeFileSync(path.join(dir, file), Buffer.from(data, 'base64'));
    frames.push({ file, t: metadata.timestamp });
    cdp.send('Page.screencastFrameAck', { sessionId }).catch(() => {});
  });
  await cdp.send('Page.startScreencast', { format: 'jpeg', quality: 92 });
  return async () => { await cdp.send('Page.stopScreencast').catch(() => {}); return frames; };
};

/** The panel, behind it: one picture after another, because a tab that is not in front paints only when it is asked to. */
const record = (page, dir) => {
  fs.mkdirSync(dir, { recursive: true });
  const frames = [];
  let on = true;
  const loop = (async () => {
    const cdp = await page.createCDPSession();
    while (on) {
      const t = Date.now() / 1000;
      const shot = await cdp.send('Page.captureScreenshot', { format: 'jpeg', quality: 90, optimizeForSpeed: true }).catch(() => null);
      if (!shot) { await sleep(30); continue; }
      const file = `f${String(frames.length).padStart(5, '0')}.jpg`;
      fs.writeFileSync(path.join(dir, file), Buffer.from(shot.data, 'base64'));
      frames.push({ file, t });
    }
  })();
  return async () => { on = false; await loop; return frames; };
};

try {
  const worker = await browser.waitForTarget(t => t.type() === 'service_worker' && t.url().includes('background'), { timeout: 20_000 });
  const id = new URL(worker.url()).host;
  const setup = await browser.newPage();
  await setup.goto(`chrome-extension://${id}/options/index.html`);
  await setup.evaluate(async baseUrl => {
    const agent = { provider: 'demo', modelName: 'scripted', parameters: {} };
    await chrome.storage.local.set({
      'llm-api-keys': { providers: { demo: { type: 'custom_openai', name: 'Demo', apiKey: 'none', baseUrl, modelNames: ['scripted'], createdAt: 1 } } },
      'agent-models': { agents: { navigator: agent, planner: agent } },
      'general-settings': { dataDisclosureAcceptedAt: Date.now(), defaultMode: 'normal' },
      'analytics-settings': { enabled: false },
    });
  }, `http://127.0.0.1:${modelPort}/v1`);
  await setup.close();

  for (const [name, demo] of Object.entries(DEMOS)) {
    if (only && !only.includes(name)) continue;
    const tab = await browser.newPage();
    await tab.evaluateOnNewDocument(w => document.addEventListener('DOMContentLoaded', () => (document.body.style.maxWidth = `${w}px`)), PAGE.width);
    await tab.goto(`http://${demo.start}/`);
    const panel = await browser.newPage();
    await panel.setViewport(PANEL);
    await panel.evaluateOnNewDocument(() => {
      const query = chrome.tabs.query.bind(chrome.tabs);
      chrome.tabs.query = (info, callback) => {
        const found = query(info?.active ? { url: 'http://*.example/*' } : info).then(tabs => (info?.active ? tabs.slice(0, 1) : tabs));
        return callback ? void found.then(callback) : found;
      };
    });
    await panel.goto(`chrome-extension://${id}/side-panel/index.html`);
    await panel.waitForSelector('textarea:not([disabled])');
    await sleep(1200);
    await tab.bringToFront();
    const stops = [await watch(tab, path.join(work, name, 'page')), record(panel, path.join(work, name, 'panel'))];
    const t0 = Date.now() / 1000;
    turn = { planner: [...demo.planner], navigator: [...demo.navigator] };
    await sleep(500);
    await panel.type('textarea', demo.task, { delay: 14 });
    await sleep(450);
    await panel.keyboard.press('Enter');
    const limit = Date.now() + 60_000;
    let ended = false;
    while (!(ended = demo.end.test(await panel.evaluate(() => document.body.innerText))) && Date.now() < limit) await sleep(200);
    await sleep(3200);
    const t1 = Date.now() / 1000;
    const streams = [];
    for (const stop of stops) streams.push(await stop());
    turn = null;
    console.log(name, ended ? 'ended' : 'NOT FINISHED', `${(t1 - t0).toFixed(1)}s`, streams.map(s => s.length).join('+'), 'frames');
    await panel.screenshot({ path: path.join(work, `${name}-panel.png`) });
    if (process.env.KEEP) await tab.screenshot({ path: path.join(work, `${name}-after.png`) });
    const inputs = streams.map((frames, i) => {
      const dir = path.join(work, name, ['page', 'panel'][i]);
      const { width, height } = [PAGE, PANEL][i];
      if (!i) execFileSync('magick', ['mogrify', '-crop', `${width * SCALE}x${height * SCALE}+0+0`, '+repage', '-quality', '92', path.join(dir, '*.jpg')]);
      const list = frames.map((f, k) => `file '${f.file}'\nduration ${Math.max(0.01, (frames[k + 1]?.t ?? t1) - (k ? f.t : t0)).toFixed(3)}`).join('\n');
      fs.writeFileSync(path.join(dir, 'list.txt'), `${list}\nfile '${frames.at(-1).file}'\n`);
      return ['-f', 'concat', '-safe', '0', '-i', path.join(dir, 'list.txt')];
    });
    const size = v => `scale=${v.width * SCALE}:${v.height * SCALE},fps=30`;
    const graph = ['-filter_complex', `[0]${size(PAGE)}[a];[1]${size(PANEL)}[b];[a][b]hstack=inputs=2,trim=duration=${(t1 - t0).toFixed(2)},format=yuv420p[v]`, '-map', '[v]', '-an'];
    const out = path.join(HERE, 'assets', `demo-${name}`);
    const ff = (...more) => execFileSync('ffmpeg', ['-y', '-loglevel', 'error', ...inputs.flat(), ...graph, ...more]);
    ff('-c:v', 'libx264', '-crf', '25', '-preset', 'slow', '-movflags', '+faststart', `${out}.mp4`);
    ff('-c:v', 'libvpx-vp9', '-crf', '37', '-b:v', '0', '-row-mt', '1', '-cpu-used', '3', `${out}.webm`);
    execFileSync('ffmpeg', ['-y', '-loglevel', 'error', '-sseof', '-0.3', '-i', `${out}.mp4`, '-frames:v', '1', '-q:v', '4', `${out}.jpg`]);
    await panel.close();
    await tab.close();
  }
} finally {
  await browser.close();
  site.close(); model.close();
  fs.rmSync(profile, { recursive: true, force: true });
  if (!process.env.KEEP) fs.rmSync(work, { recursive: true, force: true }); else console.log(work);
}
