// Records the home page's demos: the real extension doing real tasks with a real model on live public websites. Only the
// waiting is sped up, and the page says so.
//   pnpm build && MODEL=<name> [KEY=<key>] node website/record-demos.mjs <OpenAI-compatible address, e.g. http://127.0.0.1:8080/v1> [--only sofa,f1] [--dist dist] [--out dir]
// Needs the internet, Chromium, ffmpeg and ImageMagick. Writes demo-<name>.{mp4,jpg} and demos.json (addresses, speed, real seconds) to public/assets.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';
import { execFileSync } from 'node:child_process';
import { parseArgs } from 'node:util';

const HERE = import.meta.dirname;
const puppeteer = createRequire(path.join(HERE, '../chrome-extension/package.json'))('puppeteer-core');
const { values: opt, positionals } = parseArgs({ allowPositionals: true, options: { only: { type: 'string' }, dist: { type: 'string', default: path.join(HERE, '../dist') }, out: { type: 'string', default: path.join(HERE, 'public/assets') } } });
const DIST = path.resolve(opt.dist);
const SCALE = 1.5;
const PAGE = { width: 1060, height: 720 };
const PANEL = { width: 400, height: 720, deviceScaleFactor: SCALE };
const WORK_SECONDS = 11; // what the waiting is squeezed into
const HOLD = 6.5; // seconds the answer stays up
const sleep = ms => new Promise(r => setTimeout(r, ms));

const TASKS = {
  route: ['https://www.openstreetmap.org/directions', 'Plan a bike ride from Amsterdam Centraal to the Rijksmuseum. How long does it take?'],
  sofa: ['https://www.ikea.com/us/en/cat/sofas-sectionals-fu003/', 'Show me gray sofas with 3 seats, cheapest first. Which one costs the least?'],
  recipe: ['https://www.bbcgoodfood.com/', 'Find me an easy paneer recipe I can make in under 30 minutes, and tell me what to buy'],
  f1: ['https://en.wikipedia.org/wiki/Main_Page', 'Who won the last Formula 1 championship, and by how many points?'],
};

/** Does one task in the real panel and keeps every frame with its time. */
async function record(browser, id, [start, task], dir) {
  for (const d of ['page', 'panel']) fs.mkdirSync(path.join(dir, d), { recursive: true });
  const tab = await browser.newPage();
  await tab.goto(start, { waitUntil: 'networkidle2', timeout: 45000 }).catch(() => {});
  await sleep(1500);
  // The cookie question is answered before the recording, as a returning visitor's would be.
  for (let i = 0; i < 3; i++) {
    for (const f of tab.frames()) await f.evaluate(() => [...document.querySelectorAll('button')].find(b => /^\s*(accept( all| additional cookies)?|agree|i agree|yes, i agree|ok)\s*$/i.test(b.innerText))?.click()).catch(() => {});
    await sleep(900);
  }
  const urls = [];
  const note = () => urls.push({ t: Date.now() / 1000, url: tab.url() });
  tab.on('framenavigated', f => f === tab.mainFrame() && note());
  const panel = await browser.newPage();
  await panel.setViewport(PANEL);
  // The panel runs in a tab of its own here, so "the active tab" has to mean the page.
  await panel.evaluateOnNewDocument(() => {
    const query = chrome.tabs.query.bind(chrome.tabs);
    chrome.tabs.query = (info, cb) => {
      const found = query(info?.active ? { url: ['http://*/*', 'https://*/*'] } : info).then(t => (info?.active ? t.slice(0, 1) : t));
      return cb ? void found.then(cb) : found;
    };
  });
  await panel.goto(`chrome-extension://${id}/side-panel/index.html`);
  await panel.waitForSelector('textarea:not([disabled])');
  await sleep(1200);
  await tab.bringToFront();

  const frames = { page: [], panel: [] };
  const save = (kind, t, data) => {
    const file = `f${String(frames[kind].length).padStart(5, '0')}.jpg`;
    fs.writeFileSync(path.join(dir, kind, file), Buffer.from(data, 'base64'));
    frames[kind].push({ file, t });
  };
  const cast = await tab.createCDPSession();
  cast.on('Page.screencastFrame', e => {
    save('page', e.metadata.timestamp, e.data);
    cast.send('Page.screencastFrameAck', { sessionId: e.sessionId }).catch(() => {});
  });
  await cast.send('Page.startScreencast', { format: 'jpeg', quality: 92, everyNthFrame: 2 });
  let on = true;
  const shots = (async () => {
    const c = await panel.createCDPSession();
    while (on) {
      const t = Date.now() / 1000;
      const shot = await c.send('Page.captureScreenshot', { format: 'jpeg', quality: 92, optimizeForSpeed: true }).catch(() => null);
      if (shot) save('panel', t, shot.data);
      await sleep(60);
    }
  })();

  const T = { start: Date.now() / 1000 };
  note();
  await sleep(600);
  await panel.type('textarea', task, { delay: 22 });
  await sleep(400);
  T.sent = Date.now() / 1000;
  await panel.keyboard.press('Enter');
  const limit = Date.now() + 330000;
  const finished = () => panel.evaluate(() => /Done in/.test(document.body.innerText));
  while (!(await finished()) && Date.now() < limit) await sleep(300);
  if (!(await finished())) throw new Error(`"${task}" did not finish`);
  T.done = Date.now() / 1000;
  await sleep(1200);
  // The answer from its first line.
  await panel.evaluate(async () => {
    const mark = [...document.querySelectorAll('*')].filter(e => e.children.length < 6 && /^\s*Done in/.test(e.innerText ?? '')).at(-1);
    let box = mark;
    while (box && !(box.scrollHeight > box.clientHeight + 4 && /auto|scroll/.test(getComputedStyle(box).overflowY))) box = box.parentElement;
    box?.scrollBy({ top: mark.getBoundingClientRect().top - box.getBoundingClientRect().top - 14, behavior: 'smooth' });
  });
  await sleep((HOLD - 1.2) * 1000);
  T.end = Date.now() / 1000;
  on = false;
  await shots;
  await cast.send('Page.stopScreencast').catch(() => {});
  console.log((await panel.evaluate(() => document.body.innerText)).split('Show steps').at(-1).trim().slice(0, 400));
  await panel.close();
  await tab.close();
  return { T, urls, frames };
}

/** Joins page and panel, squeezes the wait, and returns the recording's entry in demos.json. */
function compose(name, task, dir, { T, urls, frames }) {
  const typing = T.sent - T.start;
  const work = T.done - T.sent;
  const speed = Math.max(1, Math.round((work / WORK_SECONDS) * 2) / 2);
  const at = t => (t <= T.start ? 0 : t <= T.sent ? t - T.start : t <= T.done ? typing + (t - T.sent) / speed : typing + work / speed + Math.min(t, T.end) - T.done);
  const length = at(T.end);
  for (const kind of ['page', 'panel']) {
    const kept = [];
    for (const f of frames[kind]) {
      const t = at(f.t);
      if (kept.length && t - kept.at(-1).t < 1 / 30) kept.at(-1).file = f.file;
      else kept.push({ file: f.file, t: kept.length ? t : 0 });
    }
    const list = kept.map((f, i) => `file '${f.file}'\nduration ${Math.max(0.02, (kept[i + 1]?.t ?? length) - f.t).toFixed(4)}`);
    fs.writeFileSync(path.join(dir, kind, 'list.txt'), `${list.join('\n')}\nfile '${kept.at(-1).file}'\n`);
  }
  // The page's frames change size when WebGenie attaches, and ffmpeg stops at the first change.
  const [w, h] = [PAGE.width * SCALE, PAGE.height * SCALE];
  execFileSync('sh', ['-c', `magick mogrify -crop ${w}x${h}+0+0 +repage -background white -extent ${w}x${h} -quality 92 *.jpg`], { cwd: path.join(dir, 'page') });
  const ffmpeg = (...a) => execFileSync('ffmpeg', ['-y', '-loglevel', 'error', '-threads', '4', ...a], { stdio: 'inherit' });
  const list = kind => ['-f', 'concat', '-safe', '0', '-i', path.join(dir, kind, 'list.txt')];
  const out = path.join(opt.out, `demo-${name}`);
  // JPEG frames are full range; browsers want tagged limited-range bt709, or the colours wash out.
  const join = '[0]scale=1460:990:flags=lanczos,setsar=1,fps=30[a];[1]scale=550:990:flags=lanczos,setsar=1,fps=30[b];[a][b]hstack,scale=in_range=full:out_range=tv:in_color_matrix=bt601:out_color_matrix=bt709,format=yuv420p';
  ffmpeg(...list('page'), ...list('panel'), '-filter_complex', join, '-t', length.toFixed(3), '-c:v', 'libx264', '-crf', '24', '-preset', 'slow', '-color_range', 'tv', '-colorspace', 'bt709', '-color_primaries', 'bt709', '-color_trc', 'bt709', '-movflags', '+faststart', `${out}.mp4`);
  ffmpeg('-i', `${out}.mp4`, '-frames:v', '1', '-q:v', '3', `${out}.jpg`);
  // `url` moves the address bar; `x` is where a phone's slice looks: the page while it works, the panel for the answer.
  const visited = urls.filter((u, i) => !u.url.startsWith('about:') && u.url !== urls[i - 1]?.url).map((u, i) => ({ t: i ? Number(at(u.t).toFixed(2)) : 0, url: u.url }));
  const looks = [{ t: typing + 0.6, x: 0.3 }, { t: typing + work / speed, x: 1 }].map(c => ({ ...c, t: Number(c.t.toFixed(2)) }));
  return { task, seconds: Number(length.toFixed(1)), speed, took: Math.round(work), cues: [...visited, ...looks].sort((a, b) => a.t - b.t) };
}

const baseUrl = positionals[0];
const model = process.env.MODEL;
if (!baseUrl || !model) throw new Error('Give the address of an OpenAI-compatible service, and its model in MODEL.');
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'wg-demo-'));
const browser = await puppeteer.launch({
  executablePath: process.env.CHROMIUM ?? '/usr/bin/chromium',
  headless: true,
  userDataDir: path.join(tmp, 'profile'),
  defaultViewport: null,
  args: [`--window-size=${PAGE.width},980`, `--force-device-scale-factor=${SCALE}`, `--disable-extensions-except=${DIST}`, `--load-extension=${DIST}`, '--no-sandbox', '--lang=en-GB'],
});
try {
  const worker = await browser.waitForTarget(t => t.type() === 'service_worker' && t.url().includes('background'), { timeout: 20000 });
  const id = new URL(worker.url()).host;
  const setup = await browser.newPage();
  await setup.goto(`chrome-extension://${id}/options/index.html`);
  await setup.evaluate(
    (url, name, apiKey) => {
      const agent = { provider: 'demo', modelName: name, parameters: {} };
      return chrome.storage.local.set({
        'llm-api-keys': { providers: { demo: { type: 'custom_openai', name: 'Demo', apiKey, baseUrl: url, modelNames: [name], createdAt: 1 } } },
        'agent-models': { agents: { navigator: agent, planner: agent } },
        'general-settings': { dataDisclosureAcceptedAt: Date.now(), defaultMode: 'normal' },
        'analytics-settings': { enabled: false },
      });
    },
    baseUrl,
    model,
    process.env.KEY ?? 'none',
  );
  await setup.close();
  const book = path.join(opt.out, 'demos.json');
  for (const name of opt.only?.split(',') ?? Object.keys(TASKS)) {
    const dir = path.join(tmp, name);
    const entry = compose(name, TASKS[name][1], dir, await record(browser, id, TASKS[name], dir));
    fs.writeFileSync(book, `${JSON.stringify({ ...(fs.existsSync(book) ? JSON.parse(fs.readFileSync(book, 'utf8')) : {}), [name]: entry }, null, 1)}\n`);
    console.log(`${name}: ${entry.took} s, shown at ${entry.speed}x in ${entry.seconds} s\n`);
  }
} finally {
  await browser.close();
  fs.rmSync(tmp, { recursive: true, force: true });
}
