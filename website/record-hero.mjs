// Records the home page's hero footage: the real extension (dist/) in Chromium, a real task typed into the real side panel,
// a real model (Vertex AI via your gcloud login, same as the e2e harness). Frames of the page tab and the panel tab are grabbed
// as the task runs, then joined side by side.   Run: E2E_HEADLESS=1 node website/record-hero.mjs "<url>" "<task>" <name>
// Needs: pnpm build (dist/), gcloud login, ffmpeg. Output: website/footage/<name>-{page,panel}/ and website/footage/<name>.mp4
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';

process.env.E2E_HEADLESS ??= '1';
const { launchSession, closeSession } = await import('../chrome-extension/e2e/run.mjs');
const [url, task, name = 'take'] = process.argv.slice(2);
const OUT = path.join(import.meta.dirname, 'footage');
const PAGE = { width: 880, height: 660 };
const PANEL = { width: 400, height: 660 };
const sleep = ms => new Promise(r => setTimeout(r, ms));

const session = await launchSession(null);
const { browser, harness } = session;
try {
  const taskId = `hero-${Date.now()}`;
  await harness.ensureControl();
  await harness.configure(taskId, 'Hero footage', { 'general-settings': { askLevel: 'less' } });
  const tab = await browser.newPage();
  await tab.setViewport(PAGE);
  await tab.goto(url, { waitUntil: 'load', timeout: 30_000 });
  await sleep(1500);
  const tabId = await harness.ctl.evaluate(async u => (await chrome.tabs.query({})).find(t => t.url?.startsWith(u))?.id, url);
  if (!tabId) throw new Error('tab not found');

  const streams = { page: [], panel: [] };
  const t0 = Date.now();
  let recording = true;
  const grab = async (key, getPage) => {
    while (recording) {
      const p = await getPage();
      if (!p) { await sleep(100); continue; }
      try {
        const buf = await p.screenshot({ type: 'jpeg', quality: 82 });
        streams[key].push({ t: Date.now() - t0, buf });
      } catch { await sleep(100); }
    }
  };
  const findPanel = async () => {
    for (const p of await browser.pages()) {
      if (p.url().includes('side-panel/index.html') && (await p.evaluate(() => !!window.__sent).catch(() => false))) {
        if (!p.__sized) { await p.setViewport(PANEL).catch(() => {}); p.__sized = true; }
        return p;
      }
    }
    return null;
  };
  const loops = [grab('page', async () => tab), grab('panel', findPanel)];

  const result = await harness.drivePanel({ tabId, task, maxMs: 170_000, script: {} });
  await sleep(3500);
  recording = false;
  await Promise.all(loops);
  console.log('outcome:', result.outcome, '| seconds:', result.seconds, '| frames:', streams.page.length, streams.panel.length);
  console.log('answer:', String(result.answer).slice(0, 300));

  fs.mkdirSync(OUT, { recursive: true });
  const parts = [];
  for (const [key, frames] of Object.entries(streams)) {
    if (!frames.length) throw new Error(`no ${key} frames`);
    const dir = path.join(OUT, `${name}-${key}`);
    fs.rmSync(dir, { recursive: true, force: true });
    fs.mkdirSync(dir, { recursive: true });
    const end = Date.now() - t0;
    let list = '';
    frames.forEach((f, i) => {
      const file = `f${String(i).padStart(5, '0')}.jpg`;
      fs.writeFileSync(path.join(dir, file), f.buf);
      const start = i === 0 ? 0 : f.t;
      const next = i + 1 < frames.length ? frames[i + 1].t : end;
      list += `file '${file}'\nduration ${Math.max(0.04, (next - start) / 1000).toFixed(3)}\n`;
    });
    list += `file 'f${String(frames.length - 1).padStart(5, '0')}.jpg'\n`;
    fs.writeFileSync(path.join(dir, 'list.txt'), list);
    const size = key === 'page' ? PAGE : PANEL;
    const mp4 = path.join(OUT, `${name}-${key}.mp4`);
    execFileSync('ffmpeg', ['-y', '-loglevel', 'error', '-f', 'concat', '-safe', '0', '-i', path.join(dir, 'list.txt'), '-vf', `fps=20,scale=${size.width}:${size.height}`, '-pix_fmt', 'yuv420p', '-c:v', 'libx264', '-crf', '20', mp4]);
    parts.push(mp4);
  }
  execFileSync('ffmpeg', ['-y', '-loglevel', 'error', '-i', parts[0], '-i', parts[1], '-filter_complex', 'hstack=inputs=2', '-c:v', 'libx264', '-crf', '24', '-pix_fmt', 'yuv420p', '-movflags', '+faststart', path.join(OUT, `${name}.mp4`)]);
  console.log('wrote', path.join(OUT, `${name}.mp4`));
} finally {
  await closeSession(session);
}
