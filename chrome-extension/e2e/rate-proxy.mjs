// A local stand-in for generativelanguage.googleapis.com that spaces model calls to at most `rpm` a minute and logs every
// call (time, path, status, duration, bytes; never a key or a body). The browser under test is pointed at it with
// --host-resolver-rules and --ignore-certificate-errors (test flags), so the extension itself is untouched.
//   node rate-proxy.mjs <port> <rpm> <log file> <key.pem> <cert.pem>
import fs from 'node:fs';
import https from 'node:https';

const [port, rpm, logFile, keyFile, certFile] = process.argv.slice(2);
const spacing = 60_000 / Number(rpm);
const HOST = process.env.PROXY_HOST ?? 'generativelanguage.googleapis.com';
// PROXY_ADC=<credentials path>: Vertex. The proxy puts a fresh bearer token on every call (the file is only handed to gcloud, never read).
import { execFileSync } from 'node:child_process';
let token = '', tokenAt = 0;
const bearer = () => {
  if (!process.env.PROXY_ADC) return undefined;
  if (Date.now() - tokenAt > 25 * 60_000) {
    try {
      token = execFileSync('gcloud', ['auth', 'application-default', 'print-access-token'], { encoding: 'utf8', env: { ...process.env, GOOGLE_APPLICATION_CREDENTIALS: process.env.PROXY_ADC } }).trim();
      tokenAt = Date.now();
    } catch {
      // a network blip: keep the last token (valid for an hour) and try again on the next call
      if (!token) throw new Error('no access token');
    }
  }
  return `Bearer ${token}`;
};
let next = 0;
let line = Promise.resolve();
// PROXY_STOP=1: the first 401, 403 or 429 is the last call that leaves this machine.
let refusedWith = 0;
for (const d of [process.env.PROXY_DUMP].filter(Boolean)) fs.mkdirSync(d, { recursive: true });
// The counts Gemini reports for a call (the last chunk of a stream carries the totals): the same measure for every client.
const tokens = reply => {
  const last = name => Number([...reply.matchAll(new RegExp(`"${name}":\\s*(\\d+)`, 'g'))].at(-1)?.[1] ?? 0);
  return { input: last('promptTokenCount'), output: last('candidatesTokenCount'), thinking: last('thoughtsTokenCount'), cached: last('cachedContentTokenCount') };
};
// PROXY_TPM: input tokens a minute, for a free Gemini key (250,000 there). A call is counted by its size until its own count
// is known, and it waits until the last minute has room. The window is read back from the log given in PROXY_TPM_LOGS too,
// so two proxies on one key (one per agent) share it.
const TPM = Number(process.env.PROXY_TPM ?? 0);
const spent = [];
const spentElsewhere = since => {
  let sum = 0;
  for (const file of (process.env.PROXY_TPM_LOGS ?? '').split(',').filter(name => name && name !== logFile && fs.existsSync(name))) {
    for (const line of fs.readFileSync(file, 'utf8').trim().split('\n').slice(-60).filter(Boolean)) {
      const row = JSON.parse(line);
      if (Date.parse(row.at) > since) sum += row.tokens?.input ?? 0;
    }
  }
  return sum;
};
/** Images are about 1,100 tokens whatever their size in bytes; the rest is about four bytes a token. */
export const estimate = body => {
  let images = 0;
  const text = body.toString('utf8').replace(/"data":\s*"[A-Za-z0-9+/=]{2000,}"/g, () => (images++, ''));
  return Math.ceil(text.length / 3.5) + images * 1100;
};
let turn = Promise.resolve();
const room = entry => (turn = turn.then(async () => {
  while (TPM) {
    const since = Date.now() - 61_000;
    while (spent.length && spent[0].at < since) spent.shift();
    const used = spent.reduce((sum, call) => sum + call.tokens, 0) + spentElsewhere(since);
    if (used + entry.tokens <= TPM || used === 0) break;
    await sleep(1000);
  }
  entry.at = Date.now();
  spent.push(entry);
}));
const sleep = ms => new Promise(r => setTimeout(r, ms));
const log = row => fs.appendFileSync(logFile, `${JSON.stringify(row)}\n`);

https
  .createServer({ key: fs.readFileSync(keyFile), cert: fs.readFileSync(certFile) }, async (req, res) => {
    const isCall = req.method === 'POST' && /generateContent|streamGenerateContent|chat\/completions/i.test(req.url);
    const queuedAt = Date.now();
    // Paused until the body has arrived, so a slot is not held by a request that never finishes sending.
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    // A caller that hung up (timed out, lost to its duplicate) leaves the line without using a slot, or a slow spell feeds itself.
    let gone = false;
    let out;
    res.on('close', () => {
      gone = !res.writableFinished;
      if (gone) out?.destroy();
    });
    if (isCall) {
      await (line = line.then(async () => {
        if (gone) return;
        if (next > Date.now()) await sleep(next - Date.now());
        if (!gone) next = Date.now() + spacing;
      }));
      if (gone) return;
    }
    const entry = { at: 0, tokens: isCall && TPM ? estimate(Buffer.concat(chunks)) : 0 };
    if (isCall && TPM) await room(entry);
    if (gone) return;
    if (refusedWith) return void res.writeHead(503).end(`stopped after a ${refusedWith}`);
    const sentAt = Date.now();
    const headers = { ...req.headers, host: HOST };
    delete headers['content-length'];
    const auth = bearer();
    if (auth) {
      headers.authorization = auth;
      delete headers['x-goog-api-key']; // Vertex takes the bearer token; a client's placeholder key would be refused
    }
    headers['accept-encoding'] = 'identity'; // so the token counts in the reply can be read
    const body = Buffer.concat(chunks);
    if (body.length) headers['content-length'] = body.length;
    out = https.request({ host: HOST, port: Number(process.env.PROXY_UPSTREAM_PORT ?? 443), path: req.url, method: req.method, headers }, upstream => {
      if (process.env.PROXY_STOP && [401, 403, 429].includes(upstream.statusCode)) refusedWith = upstream.statusCode;
      res.writeHead(upstream.statusCode ?? 502, { ...upstream.headers, connection: 'close' });
      let bytes = 0;
      let reply = '';
      upstream.on('data', d => {
        bytes += d.length;
        if (isCall) reply += d;
      });
      upstream.pipe(res);
      upstream.on('error', () => res.destroy()); // broken off: the caller hears of it at once instead of waiting
      const refused = isCall && upstream.statusCode === 503 && process.env.PROXY_DUMP;
      // PROXY_DUMP_ALL=1 keeps every request body, to see what changes between two calls and breaks a cached prefix.
      if (refused || (isCall && process.env.PROXY_DUMP && process.env.PROXY_DUMP_ALL)) fs.writeFileSync(`${process.env.PROXY_DUMP}/${Date.now()}.json`, body);
      upstream.on('end', () => {
        const counted = tokens(reply).input;
        if (counted) entry.tokens = counted;
      });
      upstream.on('end', () => isCall && log({ at: new Date(sentAt).toISOString(), path: req.url.split('?')[0], status: upstream.statusCode, waitedMs: sentAt - queuedAt, ms: Date.now() - sentAt, reqBytes: body.length, bytes, tokens: tokens(reply), ...(upstream.statusCode >= 400 ? { refusal: reply.slice(0, 1000) } : {}) }));
    });
    out.on('error', error => {
      isCall && log({ at: new Date(sentAt).toISOString(), path: req.url.split('?')[0], status: 0, error: gone ? 'caller hung up' : (error.code ?? error.message), reqBytes: body.length, ms: Date.now() - sentAt });
      // Lost halfway through an answer (the computer slept): the headers are out, and a second set would end this process.
      if (res.headersSent || gone) res.destroy();
      else res.writeHead(502).end();
    });
    out.end(body);
  })
  .listen(Number(port), '127.0.0.1');
