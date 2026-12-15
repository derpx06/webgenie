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
    token = execFileSync('gcloud', ['auth', 'application-default', 'print-access-token'], { encoding: 'utf8', env: { ...process.env, GOOGLE_APPLICATION_CREDENTIALS: process.env.PROXY_ADC } }).trim();
    tokenAt = Date.now();
  }
  return `Bearer ${token}`;
};
let next = 0;
for (const d of [process.env.PROXY_DUMP].filter(Boolean)) fs.mkdirSync(d, { recursive: true });
const sleep = ms => new Promise(r => setTimeout(r, ms));
const log = row => fs.appendFileSync(logFile, `${JSON.stringify(row)}\n`);

https
  .createServer({ key: fs.readFileSync(keyFile), cert: fs.readFileSync(certFile) }, async (req, res) => {
    const isCall = req.method === 'POST' && /generateContent|streamGenerateContent|chat\/completions/i.test(req.url);
    const queuedAt = Date.now();
    // Paused until the body has arrived, so a slot is not held by a request that never finishes sending.
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    if (isCall) {
      const at = Math.max(Date.now(), next);
      next = at + spacing;
      if (at > Date.now()) await sleep(at - Date.now());
    }
    const sentAt = Date.now();
    const headers = { ...req.headers, host: HOST };
    delete headers['content-length'];
    const auth = bearer();
    if (auth) headers.authorization = auth;
    const body = Buffer.concat(chunks);
    if (body.length) headers['content-length'] = body.length;
    const out = https.request({ host: HOST, port: 443, path: req.url, method: req.method, headers }, upstream => {
      res.writeHead(upstream.statusCode ?? 502, { ...upstream.headers, connection: 'close' });
      let bytes = 0;
      upstream.on('data', d => (bytes += d.length));
      upstream.pipe(res);
      const refused = isCall && upstream.statusCode === 503 && process.env.PROXY_DUMP;
      if (refused) fs.writeFileSync(`${process.env.PROXY_DUMP}/${Date.now()}.json`, body);
      upstream.on('end', () => isCall && log({ at: new Date(sentAt).toISOString(), path: req.url.split('?')[0], status: upstream.statusCode, waitedMs: sentAt - queuedAt, ms: Date.now() - sentAt, reqBytes: body.length, bytes }));
    });
    out.on('error', error => {
      isCall && log({ at: new Date(sentAt).toISOString(), path: req.url.split('?')[0], status: 0, error: error.code ?? error.message, ms: Date.now() - sentAt });
      res.writeHead(502).end();
    });
    out.end(body);
  })
  .listen(Number(port), '127.0.0.1');
