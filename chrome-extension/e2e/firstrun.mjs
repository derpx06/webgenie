// The first run a new user has, on a fresh profile with no network and nothing pre-seeded (the suites seed settings and consent):
//   no key -> welcome screen; save a key -> both roles get a model; the notice gates the agent until it is accepted, and
//   the background refuses a task before that.
//   node e2e/firstrun.mjs [dist]        (default ../dist; pass an unpacked release zip to test what ships)
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import puppeteer from 'puppeteer-core';

const DIST = path.resolve(process.argv[2] ?? path.join(import.meta.dirname, '../../dist'));
const sleep = ms => new Promise(r => setTimeout(r, ms));
const profile = fs.mkdtempSync(path.join(os.tmpdir(), 'wg-firstrun-'));
const checks = [];
const check = (name, ok, detail = '') => {
  checks.push(ok);
  console.log(`${ok ? 'PASS' : 'FAIL'} ${name}${detail ? ` (${detail})` : ''}`);
};

const browser = await puppeteer.launch({
  executablePath: process.env.CHROMIUM_PATH ?? '/usr/bin/chromium',
  headless: true,
  userDataDir: profile,
  args: [`--disable-extensions-except=${DIST}`, `--load-extension=${DIST}`, '--no-sandbox', '--host-resolver-rules=MAP * ~NOTFOUND'],
});
try {
  const worker = await browser.waitForTarget(t => t.type() === 'service_worker' && t.url().includes('background'), { timeout: 20000 });
  const id = new URL(worker.url()).host;
  const open = async page => {
    const tab = await browser.newPage();
    await tab.goto(`chrome-extension://${id}/${page}`, { waitUntil: 'networkidle0' });
    return tab;
  };
  const bodyText = tab => tab.evaluate(() => document.body.innerText);
  const stored = tab => tab.evaluate(() => chrome.storage.local.get(null));

  const panel = await open('side-panel/index.html');
  check('no key: the panel shows the welcome screen', /Welcome to WebGenie|Meet WebGenie|do things on websites for you/i.test(await bodyText(panel)));

  const options = await open('options/index.html');
  const manifest = JSON.parse(fs.readFileSync(path.join(DIST, 'manifest.json')));
  check('options shows the real version, not a hard-coded one', (await bodyText(options)).toLowerCase().includes(`v${manifest.version_name ?? manifest.version}`));
  check('the store takes this version as newer than 1.1.0', manifest.version.localeCompare('1.1.0', 'en', { numeric: true }) > 0, manifest.version);
  await options.evaluate(() => [...document.querySelectorAll('button')].find(b => b.innerText.trim().split('\n')[0].trim() === 'Models').click());
  await sleep(500);
  await options.click('.provider-selector-container > button[aria-expanded]');
  await sleep(500);
  await options.evaluate(() => {
    [...document.querySelectorAll('button')].find(el => el.querySelector('span')?.textContent.trim() === 'OpenAI')?.click();
  });
  await sleep(800);
  // A service just added opens with its key field showing; open it only if it is folded.
  if (await options.$('[role=button][aria-label^="Toggle "][aria-expanded="false"]')) {
    await options.click('[role=button][aria-label^="Toggle "][aria-expanded="false"]');
    await sleep(600);
  }
  const keyInput = await options.$('input[id$="-api-key"]');
  check('adding a provider offers an API key field', !!keyInput);
  await keyInput.type('sk-firstrun-not-a-real-key');
  const goTo = name => options.evaluate(n => [...document.querySelectorAll('button')].find(b => b.innerText.trim().startsWith(n))?.click(), name).then(() => sleep(500));
  await goTo('Appearance');
  const hidden = await options.evaluate(() => !document.querySelector('input[id$="-api-key"]')?.offsetParent);
  await goTo('Models');
  check('a key typed but not saved is still there after a look at another tab', hidden && (await options.$eval('input[id$="-api-key"]', i => i.value).catch(() => '')) === 'sk-firstrun-not-a-real-key');
  await options.evaluate(() => [...document.querySelectorAll('button')].find(b => /^save$/i.test(b.innerText.trim()))?.click());
  // The key is checked with the service first. Nothing is reachable here, so the page has to say so and offer a way on.
  await options.waitForFunction(() => [...document.querySelectorAll('button')].some(b => /anyway/i.test(b.innerText)), { timeout: 20000 }).catch(() => {});
  const early = Object.keys((await stored(options))['llm-api-keys']?.providers ?? {});
  const anyway = await options.evaluate(() => {
    const button = [...document.querySelectorAll('button')].find(b => /anyway/i.test(b.innerText));
    button?.click();
    return !!button;
  });
  check('a key that could not be checked is not saved silently', anyway && early.length === 0, `button=${anyway} saved=${early}`);
  await sleep(1500);

  const afterSave = await stored(options);
  const models = Object.entries(afterSave).filter(([key]) => /agent-model/i.test(key));
  const roles = models.flatMap(([, value]) => Object.keys(value?.agents ?? value ?? {}));
  check('saving a key assigns a model to both roles', roles.includes('planner') && roles.includes('navigator'), `roles=${roles.join(',') || 'none'}`);

  // The panel is told by the same storage, so it moves on from the welcome screen to the notice.
  await panel.reload({ waitUntil: 'networkidle0' });
  await sleep(500);
  const gated = await bodyText(panel);
  check('with a key but before accepting: the notice is shown, not the composer', /sends|notice|before (you|we) start|accept|understand/i.test(gated) && !(await panel.$('textarea')), gated.replace(/\s+/g, ' ').slice(0, 80));

  // The background refuses a task until the notice is accepted, whatever the panel does.
  const refused = await panel.evaluate(
    () =>
      new Promise(resolve => {
        const port = chrome.runtime.connect({ name: 'side-panel-connection' });
        const seen = [];
        port.onMessage.addListener(m => seen.push(m));
        port.postMessage({ type: 'new_task', task: 'say hello', taskId: 'firstrun-1', tabId: 1 });
        setTimeout(() => resolve(seen.map(m => JSON.stringify(m).slice(0, 160))), 2500);
      }),
  );
  check('the background refuses a task before the notice is accepted', refused.some(m => /error|disclos|accept|notice/i.test(m)) && !refused.some(m => /act\.|step\.start|task\.start/i.test(m)), refused[0] ?? 'no reply');

  // Accepting is remembered.
  await panel.evaluate(() => [...document.querySelectorAll('button')].find(b => /accept|agree|understand|continue/i.test(b.innerText))?.click());
  await sleep(800);
  const settings = (await stored(options))['general-settings'];
  check('accepting the notice is stored', typeof settings?.dataDisclosureAcceptedAt === 'number');
  await panel.reload({ waitUntil: 'networkidle0' });
  await sleep(500);
  check('after accepting: the composer is available', !!(await panel.$('textarea')));
} finally {
  await browser.close().catch(() => {});
  fs.rmSync(profile, { recursive: true, force: true });
}
console.log(checks.every(Boolean) ? 'ALL PASS' : 'SOME FAILED');
process.exitCode = checks.every(Boolean) ? 0 : 1;
