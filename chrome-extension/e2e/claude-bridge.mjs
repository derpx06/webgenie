#!/usr/bin/env node
/**
 * Test-only bridge: an OpenAI-compatible chat server that answers each request with one run of the local `claude` CLI
 * (`claude -p`, the user's own sign-in), so the benchmark can run when no API key is available. Not shipped.
 *
 *   node claude-bridge.mjs <port> <log.jsonl>        env: BRIDGE_MODEL (default haiku), BRIDGE_GAP_MS (default 2000),
 *                                                    BRIDGE_CLAUDE (the CLI to run, default `claude`)
 *   node claude-bridge.mjs --self-check
 *
 * One request at a time, at least BRIDGE_GAP_MS apart. After a usage-limit or sign-in error every later request is
 * refused (429 or 403) until restart, so a runner stops instead of calling on. Tools are described in the system prompt and
 * the reply is read back as JSON tool calls; images go in as image blocks.
 */
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';

const MODEL = process.env.BRIDGE_MODEL ?? 'haiku';
const GAP_MS = Number(process.env.BRIDGE_GAP_MS ?? 2000);
const CALL_TIMEOUT_MS = Number(process.env.BRIDGE_TIMEOUT_MS ?? 180_000);

const TOOL_RULES = `

# How to answer
The conversation so far is in the user message, between <conversation> tags. Write the assistant's next turn.`;

const toolRules = (tools, choice) => `${TOOL_RULES}
You can call these tools (JSON Schema for the arguments):
${JSON.stringify(tools.map(t => ({ name: t.function.name, description: t.function.description, parameters: t.function.parameters })))}

To call tools, reply with only this JSON and nothing else (no prose, no code fence):
{"tool_calls":[{"name":"<tool name>","arguments":{...}}]}
${choice === 'required' ? 'You must call at least one tool now.' : choice?.function?.name ? `You must call the tool ${choice.function.name} now.` : 'If no tool is needed, reply with plain text instead.'}`;

/** OpenAI content (a string or parts) as Anthropic blocks: text stays text, data-URL images become image blocks. */
function blocks(content) {
  if (typeof content === 'string') return [{ type: 'text', text: content }];
  return (content ?? []).flatMap(part => {
    if (part.type === 'text') return [{ type: 'text', text: part.text }];
    if (part.type === 'image_url') {
      const url = typeof part.image_url === 'string' ? part.image_url : part.image_url?.url;
      const m = /^data:(image\/[a-z+]+);base64,(.*)$/s.exec(url ?? '');
      return m ? [{ type: 'image', source: { type: 'base64', media_type: m[1], data: m[2] } }] : [{ type: 'text', text: `[image: ${url}]` }];
    }
    return [{ type: 'text', text: JSON.stringify(part) }];
  });
}

/** The request as one system prompt and one user message. */
export function toPrompt(body) {
  const system = [];
  const turns = [{ type: 'text', text: '<conversation>\n' }];
  const say = text => turns.push({ type: 'text', text });
  for (const m of body.messages ?? []) {
    if (m.role === 'system' || m.role === 'developer') {
      system.push(blocks(m.content).map(b => b.text ?? '').join('\n'));
      continue;
    }
    if (m.role === 'tool') {
      say(`\n[tool result${m.name ? ` of ${m.name}` : ''}, call ${m.tool_call_id}]\n`);
      turns.push(...blocks(m.content));
      continue;
    }
    say(`\n[${m.role}]\n`);
    if (m.content) turns.push(...blocks(m.content));
    if (m.tool_calls?.length) {
      say(`\n${JSON.stringify({ tool_calls: m.tool_calls.map(c => ({ name: c.function.name, arguments: safeJson(c.function.arguments) })) })}`);
    }
  }
  say('\n</conversation>');
  const tools = body.tool_choice === 'none' ? [] : (body.tools ?? []).filter(t => t.type === 'function');
  let rules = tools.length ? toolRules(tools, body.tool_choice) : TOOL_RULES;
  const schema = body.response_format?.json_schema?.schema;
  if (schema) rules += `\nReply with only JSON matching this schema (no code fence): ${JSON.stringify(schema)}`;
  else if (body.response_format?.type === 'json_object') rules += '\nReply with only a JSON object (no code fence).';
  return { system: system.join('\n\n') + rules, content: turns, tools };
}

const safeJson = text => {
  try {
    return JSON.parse(text);
  } catch {
    return text;
  }
};

/** The first JSON value in a reply, code fences allowed. */
function firstJson(text) {
  const s = text.replace(/^\s*```(?:json)?\s*|\s*```\s*$/g, '').trim();
  for (let i = 0; i < s.length; i++) {
    if (s[i] !== '{' && s[i] !== '[') continue;
    for (let j = s.length; j > i; j--) {
      if (s[j - 1] !== '}' && s[j - 1] !== ']') continue;
      try {
        return JSON.parse(s.slice(i, j));
      } catch {
        /* shorter */
      }
    }
    return undefined;
  }
  return undefined;
}

/** Tool calls read from a reply, or null when the reply is not a tool call; throws when it names an unknown tool. */
export function readToolCalls(text, tools) {
  const value = firstJson(text);
  if (value === undefined) return null;
  const list = Array.isArray(value) ? value : value.tool_calls ?? (value.name || value.tool ? [value] : null);
  if (!Array.isArray(list) || !list.length) return null;
  const names = new Set(tools.map(t => t.function.name));
  return list.map((c, i) => {
    const name = c.name ?? c.tool ?? c.function?.name;
    if (!names.has(name)) throw new Error(`unknown tool "${name}"`);
    const args = c.arguments ?? c.args ?? c.function?.arguments ?? {};
    return { id: `call_${Date.now().toString(36)}_${i}`, type: 'function', function: { name, arguments: typeof args === 'string' ? args : JSON.stringify(args) } };
  });
}

/** One `claude -p` run. Resolves { text, usage, error }. */
function runClaude(system, content, cli) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'claude-bridge-'));
  fs.writeFileSync(path.join(dir, 'system.txt'), system);
  const args = ['-p', '--model', MODEL, '--input-format', 'stream-json', '--output-format', 'stream-json', '--verbose', '--tools', '', '--strict-mcp-config', '--setting-sources', '', '--no-session-persistence', '--system-prompt-file', path.join(dir, 'system.txt')];
  return new Promise(resolve => {
    const child = spawn(cli, args, { cwd: dir, stdio: ['pipe', 'pipe', 'pipe'] });
    let out = '';
    let err = '';
    const timer = setTimeout(() => child.kill('SIGKILL'), CALL_TIMEOUT_MS);
    child.stdout.on('data', d => (out += d));
    child.stderr.on('data', d => (err += d));
    child.on('error', e => (err += String(e)));
    child.on('close', code => {
      clearTimeout(timer);
      fs.rmSync(dir, { recursive: true, force: true });
      const result = out
        .split('\n')
        .map(line => safeJson(line))
        .find(r => r && typeof r === 'object' && r.type === 'result');
      if (!result) return resolve({ error: `claude exited ${code}${code === null ? ' (timed out)' : ''}: ${(err || out).slice(-500)}`, timeout: code === null });
      if (result.is_error) return resolve({ error: String(result.result ?? result.subtype ?? 'error'), usage: result.usage });
      resolve({ text: String(result.result ?? ''), usage: result.usage ?? {} });
    });
    child.stdin.end(`${JSON.stringify({ type: 'user', message: { role: 'user', content } })}\n`);
  });
}

const LIMIT = /usage limit|rate limit|limit reached|quota|too many requests|overloaded|\b429\b/i;
const AUTH = /not logged in|log ?in|authenticat|unauthori[sz]ed|forbidden|\b40[13]\b|invalid api key|oauth|suspend|disabled/i;

export function createBridge({ cli = process.env.BRIDGE_CLAUDE ?? 'claude', log = null, gapMs = GAP_MS } = {}) {
  let queue = Promise.resolve();
  // A caller's duplicate of a slow request (hedging) shares the running answer instead of costing a second run.
  const inFlight = new Map();
  let lastEnd = 0;
  let stopped = null; // { status, message } once the account refused or hit its limit
  const write = row => log && fs.appendFileSync(log, `${JSON.stringify(row)}\n`);

  async function complete(body) {
    if (stopped) return { status: stopped.status, error: stopped.message };
    const wait = Math.max(0, lastEnd + gapMs - Date.now());
    if (wait) await new Promise(r => setTimeout(r, wait));
    const { system, content, tools } = toPrompt(body);
    const usage = { input: 0, cached: 0, output: 0 };
    let calls = 0;
    const ask = async extra => {
      calls++;
      const r = await runClaude(system, extra ? [...content, { type: 'text', text: extra }] : content, cli);
      const u = r.usage ?? {};
      usage.input += (u.input_tokens ?? 0) + (u.cache_read_input_tokens ?? 0) + (u.cache_creation_input_tokens ?? 0);
      usage.cached += u.cache_read_input_tokens ?? 0;
      usage.output += u.output_tokens ?? 0;
      return r;
    };
    try {
      let r = await ask();
      if (r.error) {
        if (LIMIT.test(r.error)) stopped = { status: 429, message: `claude usage limit: ${r.error}` };
        else if (AUTH.test(r.error)) stopped = { status: 403, message: `claude refused: ${r.error}` };
        return { status: stopped?.status ?? (r.timeout ? 504 : 502), error: stopped?.message ?? r.error, usage, calls };
      }
      let toolCalls = null;
      if (tools.length) {
        let problem = null;
        try {
          toolCalls = readToolCalls(r.text, tools);
        } catch (e) {
          problem = e.message;
        }
        const required = body.tool_choice === 'required' || body.tool_choice?.function?.name;
        if (problem || (required && !toolCalls)) {
          r = await ask(`\n\nYour last reply could not be used (${problem ?? 'no tool call'}): ${r.text.slice(0, 300)}\nReply again with only the JSON {"tool_calls":[...]}, using only the tools listed.`);
          if (r.error) return { status: 502, error: r.error, usage, calls };
          try {
            toolCalls = readToolCalls(r.text, tools);
          } catch (e) {
            return { status: 502, error: `bad tool call after a re-ask: ${e.message}`, usage, calls };
          }
          if (required && !toolCalls) return { status: 502, error: 'no tool call after a re-ask', usage, calls };
        }
      }
      return { status: 200, text: toolCalls ? '' : r.text, toolCalls, usage, calls };
    } finally {
      lastEnd = Date.now();
    }
  }

  return http.createServer(async (req, res) => {
    const started = Date.now();
    if (req.method === 'GET' && /\/models\/?$/.test(req.url)) {
      res.writeHead(200, { 'content-type': 'application/json' });
      return res.end(JSON.stringify({ object: 'list', data: [{ id: MODEL, object: 'model', owned_by: 'claude-bridge' }] }));
    }
    if (req.method !== 'POST' || !/\/chat\/completions\/?$/.test(req.url)) {
      res.writeHead(404);
      return res.end();
    }
    let raw = '';
    for await (const chunk of req) raw += chunk;
    const body = safeJson(raw);
    let job = inFlight.get(raw);
    const duplicate = !!job;
    if (!job) {
      job = queue.then(() => complete(body));
      queue = job.catch(() => {});
      inFlight.set(raw, job);
      job.finally(() => inFlight.delete(raw)).catch(() => {});
    }
    let out;
    try {
      out = await job;
    } catch (e) {
      out = { status: 500, error: String(e?.stack ?? e) };
    }
    const u = duplicate ? { input: 0, cached: 0, output: 0 } : out.usage ?? { input: 0, cached: 0, output: 0 };
    write({ at: new Date(started).toISOString(), path: req.url, status: out.status, ms: Date.now() - started, reqBytes: raw.length, cliCalls: duplicate ? 0 : out.calls ?? 0, ...(duplicate ? { duplicate: true } : {}), tools: out.toolCalls?.map(c => c.function.name), tokens: { input: u.input, output: u.output, thinking: 0, cached: u.cached }, ...(out.error ? { error: out.error.slice(0, 300) } : {}) });
    if (out.status !== 200) {
      res.writeHead(out.status, { 'content-type': 'application/json', ...(out.status === 429 ? { 'retry-after': '3600' } : {}) });
      return res.end(JSON.stringify({ error: { message: out.error, type: out.status === 429 ? 'rate_limit_error' : 'bridge_error', code: out.status } }));
    }
    const id = `chatcmpl-${started.toString(36)}`;
    const created = Math.floor(started / 1000);
    const finish = out.toolCalls ? 'tool_calls' : 'stop';
    const usage = { prompt_tokens: u.input, completion_tokens: u.output, total_tokens: u.input + u.output, prompt_tokens_details: { cached_tokens: u.cached } };
    const model = body?.model ?? MODEL;
    if (body?.stream) {
      res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache', connection: 'keep-alive' });
      const send = obj => res.write(`data: ${JSON.stringify({ id, object: 'chat.completion.chunk', created, model, ...obj })}\n\n`);
      send({ choices: [{ index: 0, delta: { role: 'assistant', ...(out.toolCalls ? { tool_calls: out.toolCalls.map((c, index) => ({ index, ...c })) } : { content: out.text }) }, finish_reason: null }] });
      send({ choices: [{ index: 0, delta: {}, finish_reason: finish }] });
      send({ choices: [], usage });
      return res.end('data: [DONE]\n\n');
    }
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ id, object: 'chat.completion', created, model, choices: [{ index: 0, message: { role: 'assistant', content: out.toolCalls ? null : out.text, ...(out.toolCalls ? { tool_calls: out.toolCalls } : {}) }, finish_reason: finish }], usage }));
  });
}

async function selfCheck() {
  const assert = (ok, what) => {
    if (!ok) throw new Error(`self-check failed: ${what}`);
  };
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'claude-bridge-check-'));
  // A stand-in CLI: its reply depends on a marker in the prompt.
  const fake = path.join(dir, 'fake-claude.mjs');
  fs.writeFileSync(
    fake,
    `#!/usr/bin/env node
let input = ''; process.stdin.on('data', d => (input += d)); process.stdin.on('end', () => {
  const s = input;
  const reasks = (s.match(/could not be used/g) || []).length;
  const result = (text, extra = {}) => console.log(JSON.stringify({ type: 'result', is_error: false, result: text, usage: { input_tokens: 10, cache_read_input_tokens: 5, output_tokens: 3 }, ...extra }));
  if (s.includes('MARK_LIMIT')) return result("You've hit your usage limit", { is_error: true });
  if (s.includes('MARK_BAD')) return result(reasks ? '{"tool_calls":[{"name":"click","arguments":{"index":2}}]}' : 'I will click it');
  if (s.includes('MARK_TOOL')) return result('\`\`\`json\\n{"tool_calls":[{"name":"click","arguments":{"index":1}}]}\\n\`\`\`');
  if (s.includes('MARK_IMAGE')) return result(s.includes('"type":"image"') ? 'saw image' : 'no image');
  result('plain answer');
});`,
  );
  fs.chmodSync(fake, 0o755);
  const log = path.join(dir, 'log.jsonl');
  const server = createBridge({ cli: fake, log, gapMs: 0 });
  await new Promise(r => server.listen(0, '127.0.0.1', r));
  const url = `http://127.0.0.1:${server.address().port}/v1/chat/completions`;
  const tools = [{ type: 'function', function: { name: 'click', description: 'click', parameters: { type: 'object', properties: { index: { type: 'number' } } } } }];
  const post = async body => {
    const r = await fetch(url, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
    return { status: r.status, text: await r.text() };
  };
  const user = text => [{ role: 'system', content: 'sys' }, { role: 'user', content: text }];

  let r = await post({ model: 'm', messages: user('hello') });
  assert(r.status === 200 && JSON.parse(r.text).choices[0].message.content === 'plain answer', `text reply ${r.text}`);
  r = await post({ model: 'm', messages: user('MARK_TOOL'), tools, tool_choice: 'required' });
  let msg = JSON.parse(r.text).choices[0];
  assert(msg.finish_reason === 'tool_calls' && JSON.parse(msg.message.tool_calls[0].function.arguments).index === 1, `tool call ${r.text}`);
  assert(JSON.parse(r.text).usage.prompt_tokens === 15 && JSON.parse(r.text).usage.prompt_tokens_details.cached_tokens === 5, 'usage');
  r = await post({ model: 'm', messages: user('MARK_BAD'), tools, tool_choice: 'required' });
  msg = JSON.parse(r.text).choices[0];
  assert(JSON.parse(msg.message.tool_calls[0].function.arguments).index === 2, `re-ask ${r.text}`);
  r = await post({ model: 'm', messages: user('MARK_TOOL'), tools, stream: true });
  assert(r.text.includes('"tool_calls":[{"index":0') && r.text.includes('"finish_reason":"tool_calls"') && r.text.trim().endsWith('data: [DONE]'), `stream ${r.text}`);
  r = await post({ model: 'm', messages: [{ role: 'user', content: [{ type: 'text', text: 'MARK_IMAGE' }, { type: 'image_url', image_url: { url: 'data:image/png;base64,AAAA' } }] }] });
  assert(JSON.parse(r.text).choices[0].message.content === 'saw image', `image ${r.text}`);
  const history = [
    { role: 'user', content: 'go' },
    { role: 'assistant', content: null, tool_calls: [{ id: 'c1', type: 'function', function: { name: 'click', arguments: '{"index":3}' } }] },
    { role: 'tool', tool_call_id: 'c1', content: 'clicked' },
  ];
  const p = toPrompt({ messages: history, tools });
  const flat = p.content.map(b => b.text).join('');
  assert(flat.includes('"name":"click","arguments":{"index":3}') && flat.includes('[tool result, call c1]') && p.system.includes('"name":"click"'), `history ${flat}`);
  const [a, b] = await Promise.all([post({ model: 'm', messages: user('twin') }), post({ model: 'm', messages: user('twin') })]);
  assert(a.status === 200 && b.status === 200, 'twins answered');
  r = await post({ model: 'm', messages: user('MARK_LIMIT') });
  assert(r.status === 429, `limit ${r.status}`);
  r = await post({ model: 'm', messages: user('hello') });
  assert(r.status === 429, 'stays stopped after a limit');
  const rows = fs.readFileSync(log, 'utf8').trim().split('\n').map(l => JSON.parse(l));
  assert(rows.length === 9 && rows.at(-1).status === 429 && rows[2].cliCalls === 2 && rows.filter(x => x.duplicate).length === 1, `log ${rows.length}`);
  server.close();
  fs.rmSync(dir, { recursive: true, force: true });
  console.log('self-check ok');
}

if (import.meta.url === `file://${process.argv[1]}`) {
  if (process.argv[2] === '--self-check') await selfCheck();
  else {
    const port = Number(process.argv[2] ?? 8455);
    createBridge({ log: process.argv[3] ?? null }).listen(port, '127.0.0.1', () => console.log(`claude bridge (${MODEL}) on http://127.0.0.1:${port}/v1`));
  }
}
