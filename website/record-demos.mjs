// Records the home page's demos: the real extension (dist/) in Chromium, driven through its real side panel, on real public
// websites. Only the model's replies are scripted (below), so it needs no key; every open, click and keystroke is WebGenie's.
//   pnpm build && node website/record-demos.mjs [dist] [--only compare,route,shop,courses,holiday,form]     needs the internet, ffmpeg and ImageMagick
// Writes public/assets/demo-<name>.{webm,mp4,jpg} and public/assets/demos.json: when each address opened and where each click landed.
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';
import { execFileSync } from 'node:child_process';

const HERE = import.meta.dirname;
const puppeteer = createRequire(path.join(HERE, '../chrome-extension/package.json'))('puppeteer-core');
const args = process.argv.slice(2);
const only = args.includes('--only') ? args.splice(args.indexOf('--only'), 2)[1].split(',') : null;
const DIST = path.resolve(args[0] ?? path.join(HERE, '../dist'));
const SCALE = 1.5;
const PAGE = { width: 940, height: 660 };
const PANEL = { width: 400, height: 660, deviceScaleFactor: SCALE };
const sleep = ms => new Promise(r => setTimeout(r, ms));

const at = (state, pattern) => Number(state.split('\n').map(line => /^\s*\*?\[(\d+)\]\^?\s*<.*$/.exec(line)).find(m => m && pattern.test(m[0]))?.[1] ?? 999);
const plan = next_goal => () => ['plan', { done: false, macro_objective: 'EXPLORE_PAGE', next_goal, final_phase: false, requirements: [] }];
const finish = final_answer => () => ['plan', { done: true, macro_objective: 'VERIFY_STATE', next_goal: 'Report', final_phase: true, requirements: [], final_answer }];
const act = (name, given) => state => [name, typeof given === 'function' ? given(state) : given];
const type = (field, text) => act('input_text', state => ({ index: at(state, field), text }));
const press = (field, target) => act('click_element', state => ({ index: at(state, field), target, commits: 'none' }));
const done = text => act('done', { text, success: true });

const DEMOS = {
  compare: {
    start: 'https://en.wikipedia.org/wiki/Eiffel_Tower',
    task: 'Which is taller, the Eiffel Tower or Tokyo Skytree, and by how much?',
    planner: [plan('Read the height of both towers'), finish('**Tokyo Skytree is taller, by 304 m.**\n\n| Tower | Height | Opened |\n|---|---|---|\n| Tokyo Skytree | **634 m** | 2012 |\n| Eiffel Tower | 330 m | 1889 |')],
    navigator: [
      act('save_findings', { text: 'Eiffel Tower: 330 m tall', quote: '330 m' }),
      press(/Search Wikipedia/, 'Search'),
      type(/<input.*[Ss]earch/, 'Tokyo Skytree'),
      act('send_keys', { keys: 'Enter', commits: 'none' }),
      act('save_findings', { text: 'Tokyo Skytree: 634 m tall', quote: '634' }),
      done('Tokyo Skytree is taller: 634 m against 330 m, a difference of 304 m.'),
    ],
    end: /by 304 m/,
  },
  route: {
    start: 'https://www.openstreetmap.org/directions#map=13/52.3667/4.8900',
    task: 'Plan a bike ride from Amsterdam Centraal to the Rijksmuseum.',
    planner: [plan('Set both ends of the ride and choose cycling'), finish('**Your bike route is on the map**, from Amsterdam Centraal to the Rijksmuseum.\n\nThe turns are listed beside it.')],
    navigator: [type(/From/, 'Amsterdam Centraal'), type(/To/, 'Rijksmuseum, Amsterdam'), press(/Bicycle/, 'Bicycle'), done('The bike route is on the map.')],
    end: /is on the map/,
  },
  shop: {
    start: 'https://books.toscrape.com/',
    task: 'Find the cheapest travel book and open its page.',
    planner: [plan('Open Travel and compare the prices'), finish('**The Road to Little Dribbling** is the cheapest travel book, at **£23.21**. It is in stock, and its page is open.')],
    navigator: [press(/Travel/, 'Travel'), press(/Road to Little/, 'The Road to Little Dribbling'), done('The Road to Little Dribbling, £23.21, in stock.')],
    end: /its page is open/,
  },
  courses: {
    start: 'https://ocw.mit.edu/search/?type=course',
    task: 'Show me MIT’s free physics courses that have lecture videos.',
    planner: [plan('Filter the courses by topic and by lecture videos'), finish('**The list now shows only physics courses with lecture videos.** They are all free on MIT OpenCourseWare.')],
    navigator: [act('apply_filter', s => ({ index: at(s, /button.*>Filter/), filter: 'Topics', choice: 'Physics' })), act('apply_filter', s => ({ index: at(s, /button.*>Filter/), filter: 'Features', choice: 'Lecture Videos' })), done('The list shows physics courses with lecture videos.')],
    end: /now shows only/,
  },
  holiday: {
    start: 'https://www.gov.uk/bank-holidays',
    // The visitor has answered the cookie question and scrolled down before asking.
    before: () => { document.querySelector('[data-reject-cookies]')?.click(); document.querySelector('[data-hide-cookie-banner]')?.click(); scrollTo(0, 230); },
    task: 'Is Easter Monday a bank holiday in Scotland?',
    planner: [plan('Check Scotland’s list of bank holidays'), finish('**No.** Easter Monday is not on Scotland’s list. It is a bank holiday in England, Wales and Northern Ireland.')],
    navigator: [press(/tab.*Northern Ireland/, 'Northern Ireland'), press(/tab.*Scotland/, 'Scotland'), done('No, it is not on the list for Scotland.')],
    end: /not on Scotland/,
  },
  form: {
    start: 'https://www.selenium.dev/selenium/web/web-form.html',
    task: 'Fill in this form: Sam Rivera, option Two, New York, 14 March 2027, note “Please call after 5 pm.” Don’t send it.',
    planner: [plan('Fill in the form without sending it'), finish('The form is filled in and **not sent**. Check it, then press **Submit** yourself.')],
    navigator: [type(/my-text"/, 'Sam Rivera'), type(/my-textarea/, 'Please call after 5 pm.'), act('select_dropdown_option', s => ({ index: at(s, /my-select/), text: 'Two' })), type(/my-datalist/, 'New York'), type(/my-date"/, '03/14/2027'), done('Filled in and not sent.')],
    end: /not sent/,
  },
};

let turn = null;
const text = m => (typeof m.content === 'string' ? m.content : (m.content ?? []).map(p => p.text ?? '').join('\n'));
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
  if (process.env.DEBUG && actor === 'navigator') fs.writeFileSync(path.join(process.env.DEBUG, `state-${Date.now()}.txt`), text(body.messages.at(-1)));
  if (process.env.DEBUG) console.log(actor, name, JSON.stringify(given).slice(0, 160));
  if (actor !== 'other') await sleep(700);
  res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({
    id: 'x', object: 'chat.completion', created: 1, model: body.model,
    choices: [{ index: 0, finish_reason: 'tool_calls', message: { role: 'assistant', content: null, tool_calls: [{ id: `c${Math.random()}`, type: 'function', function: { name, arguments: JSON.stringify(actor === 'navigator' ? { memory: 'ok', ...given } : given) } }] } }],
    usage: { prompt_tokens: 1000, completion_tokens: 50, total_tokens: 1050 },
  }));
});
const listen = server => new Promise(r => server.listen(0, '127.0.0.1', () => r(server.address().port)));
const modelPort = await listen(model);
const profile = fs.mkdtempSync(path.join(os.tmpdir(), 'wg-demo-'));
const work = fs.mkdtempSync(path.join(os.tmpdir(), 'wg-demo-frames-'));
const browser = await puppeteer.launch({
  executablePath: process.env.CHROMIUM_PATH ?? '/usr/bin/chromium', headless: true, userDataDir: profile, defaultViewport: null,
  // Room for the tab strip and Chrome's debugging bar; frames are cut to PAGE. A set viewport is lost when WebGenie attaches.
  args: [`--window-size=${PAGE.width},900`, `--force-device-scale-factor=${SCALE}`, `--disable-extensions-except=${DIST}`, `--load-extension=${DIST}`, '--no-sandbox', '--lang=en-GB'],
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

  const cueFile = path.join(HERE, 'public/assets/demos.json');
  const book = fs.existsSync(cueFile) ? JSON.parse(fs.readFileSync(cueFile, 'utf8')) : {};
  for (const [name, demo] of Object.entries(DEMOS)) {
    if (only && !only.includes(name)) continue;
    const tab = await browser.newPage();
    // Where WebGenie presses, and which address is open, for the window's address bar and the smoke.
    const cues = [];
    let t0 = 0;
    const cue = more => t0 && cues.push({ t: +(Date.now() / 1000 - t0).toFixed(2), ...more });
    await tab.exposeFunction('__pressed', (x, y) => x > 0 && x < PAGE.width && y > 0 && y < PAGE.height && cue({ x: +(x / (PAGE.width + PANEL.width)).toFixed(4), y: +(y / PAGE.height).toFixed(4) }));
    await tab.evaluateOnNewDocument(() => addEventListener('mousedown', e => window.__pressed(e.clientX, e.clientY), true));
    await tab.goto(demo.start, { waitUntil: 'networkidle2', timeout: 40_000 });
    if (demo.before) { await tab.evaluate(demo.before); await sleep(800); await tab.evaluate(demo.before); }
    const address = async () => ({ url: tab.url(), title: await tab.title().catch(() => '') });
    const first = await address();
    tab.on('domcontentloaded', async () => cue(await address()));
    const panel = await browser.newPage();
    await panel.setViewport(PANEL);
    await panel.evaluateOnNewDocument(() => {
      const query = chrome.tabs.query.bind(chrome.tabs);
      chrome.tabs.query = (info, callback) => {
        const found = query(info?.active ? { url: ['http://*/*', 'https://*/*'] } : info).then(tabs => (info?.active ? tabs.slice(0, 1) : tabs));
        return callback ? void found.then(callback) : found;
      };
    });
    await panel.goto(`chrome-extension://${id}/side-panel/index.html`);
    await panel.waitForSelector('textarea:not([disabled])');
    await sleep(1200);
    await tab.bringToFront();
    const stops = [await watch(tab, path.join(work, name, 'page')), record(panel, path.join(work, name, 'panel'))];
    t0 = Date.now() / 1000;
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
    book[name] = { task: demo.task, seconds: +(t1 - t0).toFixed(1), cues: [{ t: 0, ...first }, ...cues] };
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
    const out = path.join(HERE, 'public/assets', `demo-${name}`);
    const ff = (...more) => execFileSync('ffmpeg', ['-y', '-loglevel', 'error', ...inputs.flat(), ...graph, ...more]);
    ff('-c:v', 'libx264', '-crf', '25', '-preset', 'medium', '-movflags', '+faststart', `${out}.mp4`);
    ff('-c:v', 'libvpx-vp9', '-crf', '37', '-b:v', '0', '-row-mt', '1', '-cpu-used', '5', '-threads', '6', `${out}.webm`);
    execFileSync('ffmpeg', ['-y', '-loglevel', 'error', '-sseof', '-0.3', '-i', `${out}.mp4`, '-frames:v', '1', '-q:v', '4', `${out}.jpg`]);
    await panel.close();
    await tab.close();
  }
  fs.writeFileSync(cueFile, `${JSON.stringify(book, null, 1)}\n`);
} finally {
  await browser.close();
  model.close();
  fs.rmSync(profile, { recursive: true, force: true });
  if (!process.env.KEEP) fs.rmSync(work, { recursive: true, force: true }); else console.log(work);
}
