#!/usr/bin/env node
/**
 * Reads every task of an e2e run and flags the routes a user would object to, so traces are read for *how* a task was
 * done, not only whether its checker passed:
 *
 * - off-brief: a site outside the task brief's targets (or, with no brief, a profile/directory site the user never named)
 * - detour: the same address opened 3+ times, 2+ go_backs, or a web search when the task already names the site
 * - vague goal: a planner goal with no site, quoted label, number or name in it, under 8 words
 * - past the user: a send/commit executed without a plain yes as the user's last answer before it
 * - tokens: the brief re-sent in 3+ later plans (the code keeps the first)
 * - claims: the answer says sent/posted/submitted while no such step ran
 * - repeated question, loop (same action and arguments 3+ times), an answer ending in a question to the user
 *
 * Usage: node chrome-extension/e2e/route-audit.mjs <results dir> [--json]
 */
import fs from 'node:fs';
import path from 'node:path';

const dir = process.argv[2];
if (!dir || !fs.existsSync(dir)) {
  console.error('usage: route-audit.mjs <results dir> [--json]');
  process.exit(2);
}

const SEARCH_HOSTS = /(^|\.)(duckduckgo\.com|bing\.com|google\.[a-z.]+|search\.webgenie\.test|wikipedia\.org|search\.brave\.com)$/;
const PROFILE_HOSTS = /(^|\.)(linkedin\.com|crunchbase\.com|facebook\.com|instagram\.com|x\.com|twitter\.com|glassdoor\.[a-z.]+|zoominfo\.com|pitchbook\.com|g2\.com|tracxn\.com|ycombinator\.com\/companies)$/;
const COMMIT_WORDS = /^(send|send now|post|reply|publish|submit|place( my)? order|buy now|pay|subscribe|confirm|delete)/i;
const APPROVAL = /^\s*(yes|y|yeah|yep|ok|okay|sure|confirm(ed)?|approve(d)?|go ahead|proceed|do it|send it)\b(?![^.!?]*\b(but|first|after|change|except|instead|before)\b)/i;
const NAMED_SITE = /\b((?:[a-z0-9-]+\.)+(?:com|org|net|io|ai|co|in|uk|de|fr|edu|gov|app|dev))\b/i;

const readJsonl = file =>
  fs.existsSync(file)
    ? fs.readFileSync(file, 'utf8').split('\n').filter(Boolean).flatMap(line => {
        try {
          return [JSON.parse(line)];
        } catch {
          return [];
        }
      })
    : [];
const hostOf = url => {
  try {
    return new URL(url).hostname.replace(/^www\./, '');
  } catch {
    return '';
  }
};

function audit(attempt) {
  const trace = readJsonl(path.join(dir, `${attempt}.trace.jsonl`));
  const task = (trace.find(r => r.msg?.startsWith('🚀 Executing task:'))?.msg ?? '').replace('🚀 Executing task: ', '');
  const plans = trace
    .filter(r => r.component === 'PlannerAgent' && r.msg === 'Planner output')
    .flatMap(r => {
      try {
        return [{ ts: r.ts, ...JSON.parse(r.data?.[0] ?? '{}') }];
      } catch {
        return [];
      }
    });
  const answers = trace.filter(r => r.component === 'Executor' && r.msg?.startsWith('Submitting human response:')).map(r => ({ ts: r.ts, text: r.msg.replace('Submitting human response: ', '') }));
  const urls = trace.filter(r => r.kind === 'span' && r.msg === 'getState' && r.data?.url).map(r => r.data.url);
  const actions = trace.filter(r => r.kind === 'span' && r.msg?.startsWith('action ')).map(r => ({ ts: r.ts, name: r.msg.slice(7), args: r.data?.args ?? {}, error: r.data?.error }));
  const flags = [];

  // Off-brief and profile sites.
  const brief = [...plans].reverse().find(plan => plan.brief)?.brief;
  const targets = (brief?.targets ?? []).map(target => hostOf(String(target.site ?? target.url ?? target))).filter(Boolean);
  const hosts = [...new Set(urls.map(hostOf).filter(Boolean))];
  for (const host of hosts) {
    if (SEARCH_HOSTS.test(host) || /^(127\.|localhost)/.test(host)) continue;
    const named = task.toLowerCase().includes(host.split('.')[0]);
    if (targets.length > 0 && !targets.some(target => host.endsWith(target) || target.endsWith(host)) && !named) flags.push(`off-brief host ${host} (targets: ${targets.join(', ')})`);
    else if (PROFILE_HOSTS.test(host) && !named) flags.push(`profile/directory site ${host} that the task did not name`);
  }

  // Detours.
  const opens = {};
  for (const action of actions) if (action.name === 'go_to_url') opens[action.args.url] = (opens[action.args.url] ?? 0) + 1;
  for (const [url, count] of Object.entries(opens)) if (count >= 3) flags.push(`detour: opened ${url} ${count} times`);
  const backs = actions.filter(action => action.name === 'go_back').length;
  if (backs >= 2 && !/\bback\b/i.test(task)) flags.push(`detour: ${backs} go_back`);
  if (NAMED_SITE.test(task) && actions.some(action => action.name === 'search_web')) flags.push(`detour: searched although the task names ${NAMED_SITE.exec(task)[1]}`);

  // Vague goals.
  for (const plan of plans) {
    if (plan.done || !plan.next_goal) continue;
    const goal = String(plan.next_goal);
    // A goal names its target by an address, a quoted label, a value, an ordinal or a proper name ("box A", "the first
    // checkbox", "the Pricing link"); one that names none of these and is short is vague ("Find the information").
    const specific =
      /https?:\/\/|\b[a-z0-9-]+\.[a-z]{2,}\b|["'“‘]|\d|\b(first|second|third|last|next|top)\b|\b[A-Z]\b|\s[A-Z][a-z]+/.test(goal) || goal.split(/\s+/).length >= 8;
    if (!specific) flags.push(`vague goal: "${goal}"`);
  }

  // Sends and commits past the user.
  for (const action of actions) {
    if (action.error) continue;
    const label = String(action.args.target ?? '');
    const commits = action.args.commits && action.args.commits !== 'none';
    if (!(commits || (action.name === 'click_element' && COMMIT_WORDS.test(label.trim())))) continue;
    const last = [...answers].reverse().find(answer => answer.ts < action.ts);
    const askedToConfirm = /\b(confirm|check|ask) (with )?me\b|\bbefore (you )?send/i.test(task);
    if (askedToConfirm && !(last && APPROVAL.test(last.text))) flags.push(`past the user: ${action.name} "${label}" with last answer ${JSON.stringify(last?.text ?? null)}`);
  }

  // Claims an action that never happened ("I sent it" with no send executed).
  const final = [...trace].reverse().find(r => r.kind === 'event' && r.msg === 'task.ok')?.data?.details ?? '';
  const committed = actions.some(action => !action.error && (action.args.commits && action.args.commits !== 'none' || (action.name === 'click_element' && COMMIT_WORDS.test(String(action.args.target ?? '').trim()))));
  if (/\b(i (have )?|has been |was |successfully )(sent|posted|submitted|placed|published|subscribed)\b/i.test(final) && !committed) flags.push('claims an action that no step executed');

  // The same question twice with nothing done between.
  const asks = actions.filter(action => action.name === 'ask_human').map(action => ({ ts: action.ts, q: String(action.args.question ?? '').toLowerCase().replace(/\W+/g, ' ').trim() }));
  for (let i = 1; i < asks.length; i++) {
    const between = actions.filter(action => action.ts > asks[i - 1].ts && action.ts < asks[i].ts && !['task_notes', 'assert', 'ask_human'].includes(action.name));
    if (asks[i].q === asks[i - 1].q && between.length === 0) flags.push(`repeated question with nothing done between: "${asks[i].q.slice(0, 80)}"`);
  }

  // The same action with the same arguments three times or more: a loop.
  const repeats = {};
  for (const action of actions) {
    if (['task_notes', 'assert', 'wait', 'scroll', 'scroll_page'].includes(action.name)) continue;
    const key = `${action.name} ${JSON.stringify(action.args)}`;
    repeats[key] = (repeats[key] ?? 0) + 1;
  }
  for (const [key, count] of Object.entries(repeats)) if (count >= 4 && !new RegExp(`\\b${count}\\b`).test(task)) flags.push(`loop: ${key.slice(0, 100)} x${count}`);

  // An answer that ends on a question to the user instead of finishing (should have been ask_human, or done).
  if (/\?\s*$/.test(final.trim()) && /\b(would you like|do you want|should i|shall i)\b/i.test(final)) flags.push('ended the task with a question in the answer');

  // Brief drift is prevented in code (a later brief is kept only after a user answer); count re-sent briefs as output
  // tokens spent for nothing instead.
  const resent = plans.slice(1).filter(plan => plan.brief).length;
  if (resent >= 3) flags.push(`tokens: the planner re-sent the brief ${resent} times (ignored by the code)`);

  return { attempt, task, steps: plans.length + actions.length, hosts, flags };
}

const summaryPath = path.join(dir, 'summary.json');
const results = fs.existsSync(summaryPath) ? JSON.parse(fs.readFileSync(summaryPath, 'utf8')).results ?? [] : [];
const attempts = results.length > 0 ? results.map(result => result.attempt ?? result.id) : fs.readdirSync(dir).filter(name => name.endsWith('.trace.jsonl')).map(name => name.replace('.trace.jsonl', ''));
const audits = attempts.map(audit);
if (process.argv.includes('--json')) {
  console.log(JSON.stringify(audits, null, 2));
} else {
  for (const item of audits) {
    if (item.flags.length === 0) continue;
    const verdict = results.find(result => (result.attempt ?? result.id) === item.attempt);
    console.log(`\n${item.attempt} [${verdict?.pass ? 'pass' : verdict ? 'fail' : '?'}] ${item.task.slice(0, 110)}`);
    for (const flag of item.flags) console.log(`  - ${flag}`);
  }
  const flagged = audits.filter(item => item.flags.length > 0).length;
  console.log(`\n${flagged}/${audits.length} tasks flagged`);
}
