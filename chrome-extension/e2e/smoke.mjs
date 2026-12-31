// The whole product without a model provider: the built extension in Chromium, driven through its real side panel, with a
// scripted OpenAI-compatible server on this machine as the model and a small local shop as the site. No request leaves
// the machine. It checks the parts unit tests fake (the panel, the worker, CDP clicks and reads) and measures how long
// the extension itself takes between two model calls.
//   node e2e/smoke.mjs [dist] [--only name,name] [--shots dir]
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import puppeteer from 'puppeteer-core';

const args = process.argv.slice(2);
const option = name => (args.includes(name) ? args.splice(args.indexOf(name), 2)[1] : undefined);
const only = option('--only')?.split(',');
const shots = option('--shots');
const DIST = path.resolve(args[0] ?? path.join(import.meta.dirname, '../../dist'));
const sleep = ms => new Promise(r => setTimeout(r, ms));
const checks = [];
const check = (name, ok, detail = '') => {
  checks.push(!!ok);
  console.log(`  ${ok ? 'PASS' : 'FAIL'} ${name}${detail && !ok ? ` (${String(detail).replace(/\s+/g, ' ').slice(0, 300)})` : ''}`);
};
const until = async (test, ms = 20_000) => {
  for (const end = Date.now() + ms; Date.now() < end; await sleep(100)) {
    const value = await test();
    if (value) return value;
  }
  return null;
};

// ── The site ─────────────────────────────────────────────────────────────────
const SITE = 'http://shop.smoke.test';
const page = (title, body, script = '') =>
  `<!doctype html><title>${title}</title><style>.sr{position:absolute;width:1px;height:1px;opacity:0;clip:rect(0 0 0 0)}.list{height:60px;overflow:auto}</style><h1>${title}</h1>${body}<script>${script}</script>`;
const pages = {
  '/': page(
    'Mug shop',
    '<nav><a href="/mug">Blue mug</a> <a href="/filters">All wine</a> <a href="/empty">Vet finder</a> <a href="http://denied.smoke.test/">Partner</a></nav>',
  ),
  '/mug': page(
    'Blue mug',
    '<p>Price: $12.00</p><button id=add>Add to basket</button><p id=out></p>',
    "add.onclick=()=>setTimeout(()=>{out.textContent='Basket: 1 item, total $12.00'},400)",
  ),
  // The two shapes of a filter that looks clickable and has no box of its own: a hidden input behind its label, below
  // the fold of a short scrolling list.
  '/filters': page(
    'All wine',
    `<div class=list>${['France', 'Italy', 'Spain', 'Chile', 'United States'].map((c, i) => `<div><input class=sr type=checkbox id=c${i} value="${c}"><label for=c${i}>${c} (${90 + i})</label></div>`).join('')}</div><p id=out>Showing 500 wines</p>`,
    "document.querySelectorAll('input').forEach(i=>i.onchange=()=>{out.textContent='Showing wines from '+[...document.querySelectorAll('input:checked')].map(x=>x.value)})",
  ),
  // Menus and filters are there at once; the list says "Loading..." for two seconds.
  '/late': page(
    'Job search',
    `<nav>${Array.from({ length: 12 }, (_, i) => `<a href="/mug?${i}">Section ${i}</a> `).join('')}</nav><p id=list>Loading...</p>`,
    "setTimeout(()=>{list.innerHTML='<a href=\"/mug\">Night baker, 12 miles</a>'},2000)",
  ),
  // Controls that were got wrong: "No" on a radio, an option that cannot be chosen, a field that cuts what is typed, and
  // a button inside a frame that only the keyboard reaches.
  '/form': page(
    'Order form',
    `<form onsubmit="return false"><label>Name <input id=who maxlength=20></label>
     <fieldset><legend>Gift wrap</legend><label><input type=radio name=gift value=yes>Yes</label> <label><input type=radio name=gift value=no>No</label></fieldset>
     <label>Size <select id=size><option value="">Choose</option><option value=l disabled>Large</option><option value=s>Small</option></select></label></form>
     <iframe srcdoc="<button onclick='parent.pressed=(parent.pressed||0)+1;parent.show()'>Check stock</button>"></iframe><p id=out></p>`,
    "var show=()=>{out.textContent='State: '+who.value+' / gift '+(document.querySelector('input[name=gift]:checked')||{}).value+' / size '+size.value+' / stock '+(window.pressed||0)};document.addEventListener('input',show);document.addEventListener('change',show)",
  ),
  // A button whose request the site refuses, and one that does nothing at all.
  '/dead': page('Locator', '<button id=seek>Find a box</button><button>Filters</button>', "seek.onclick=()=>fetch('/refused')"),
  '/freeze': page('Frozen', '<button id=f>Freeze</button><p>Press it.</p>', "f.onclick=()=>setTimeout(()=>{for(;;);},50)"),
  // A list that scrolls inside a web component, and prices in a table.
  '/shelf': page(
    'Shelf',
    `<table><tr><th>Mug</th><th>Price</th><th>Old price</th></tr><tr><td>Blue</td><td>12</td><td>15</td></tr><tr><td>Red</td><td></td><td>9</td></tr></table><x-list></x-list>`,
    "customElements.define('x-list',class extends HTMLElement{connectedCallback(){this.attachShadow({mode:'open'}).innerHTML='<div id=box style=\"height:80px;overflow:auto\">'+Array.from({length:60},(_,i)=>'<p><button>Shelf '+i+'</button></p>').join('')+'</div>'}})",
  ),
  // An app drawn on a canvas, whose real button is there for the keyboard only, and a slider inside a web component.
  '/drawn': page(
    'Atom lab',
    `<canvas width=300 height=80></canvas><div style="pointer-events:none"><button id=decay style="position:absolute;left:0;top:0;width:2px;height:2px;padding:0;border:0;overflow:hidden;pointer-events:none">Decay screen</button></div><x-dial></x-dial><p id=out></p>`,
    "var n=0,age=20,show=()=>{out.textContent='State: opened '+n+' / age '+age};decay.onclick=()=>{n++;show()};customElements.define('x-dial',class extends HTMLElement{connectedCallback(){this.attachShadow({mode:'open'}).innerHTML='<label>Age <input type=range min=18 max=85 value=20></label>'}});document.addEventListener('input',e=>{age=e.composedPath()[0].value;show()})",
  ),
  '/guide': page('Guides', '<a href="/mug" target=_blank rel="noopener noreferrer">Mug guide</a>'),
  '/empty': page('Vet finder', '<footer>Terms</footer>'),
  // An app whose data never comes: a layer over everything until a request that is never answered.
  '/stuck': page(
    'Box finder',
    `${['Home', 'Send', 'Receive', 'Help', 'Boxes', 'Sign in'].map(name => `<p><a href="/">${name}</a></p>`).join('')}<div style="position:fixed;inset:0;background:#0003"></div>`,
    "fetch('/hang')",
  ),
  // A newsletter pop-up over the only link, with a close button that is not a <button>.
  '/popup': page(
    'Offers',
    `<a href="/mug">Todays offer</a><div id=pop style="position:fixed;inset:0;background:#fff"><h2>Get 10% off</h2><input placeholder="Email"><button>Subscribe</button><span aria-label="Close" onclick="pop.remove()" style="cursor:pointer;padding:8px">×</span></div>`,
  ),
  // Suggestions that arrive after the typing: Enter before them finds nothing, Enter with them opens the first.
  '/homes': page(
    'Homes',
    `<input role="combobox" aria-label="City or zip" id=q><ul role="listbox" id=list></ul><p id=out></p><script>let timer;
q.oninput=()=>{clearTimeout(timer);list.innerHTML='<li role="option">Yogyakarta</li>';timer=setTimeout(()=>{list.innerHTML='<li role="option">'+q.value+' AZ</li>'},500)};
q.onkeydown=e=>{if(e.key==='Enter'){const first=list.textContent;out.textContent=first.includes(q.value)?'Homes in '+first:'We could not find '+q.value+' ('+first+')'}}</script>`,
  ),
  // The window never scrolls here; the panel beside the menu does.
  '/panel': page(
    'Entry',
    `<div style="position:fixed;inset:0;display:flex"><nav style="width:200px;overflow-y:auto"><div style="height:3000px">Menu</div></nav><main style="flex:1;overflow-y:auto"><div style="height:2500px">Top of the entry</div><button onclick="out.textContent='Second disease opened'">Second disease</button><p id=out></p></main></div>`,
  ),
  // One value of the answer at the top, three together far below, and a label and its value in two elements between them.
  '/sailings': page(
    'Sailings',
    `<p>Blue Star 17:00 59.25</p><div style="height:1500px"></div><dl><dt>Baggage rule</dt><dd>two <b>pieces</b> each</dd></dl><div style="height:1500px"></div><p>Blue Star 17:00 59.25</p><p>Minoan 21:15 44.75</p><p>Anek 21:35 41.50</p><div style="height:1500px"></div>`,
  ),
  // A filter in three presses: its section, a choice, and the Apply of that panel (another Apply belongs to something else).
  '/topics': page('Topics', `<h1>Guides</h1><button aria-expanded="false" onclick="panel.hidden=false;this.setAttribute('aria-expanded','true')">Filter and sort</button>
    <div id="panel" hidden><details><summary><span>Filter by</span> <b>Date</b></summary><input aria-label="After"></details>
    <details><summary><span>Filter by</span> <b>Topic</b></summary><select aria-label="All topics" onchange="out.textContent='Topic '+this.value"><option>All topics</option><option>Money</option><option>Work</option></select></details></div><p id="out">None</p>`),
  // A drop-down of checkboxes: each option has a count, the tick is on the option, and the control's own text never changes.
  '/diets': page('Recipes', `<h1>Recipes</h1><div role=combobox aria-label=Diets aria-expanded=false aria-controls=dl tabindex=0 style="width:200px;height:30px" onclick="dl.hidden=!dl.hidden">Diets</div>
    <ul role=listbox id=dl hidden>${['Vegan (109)', 'Vegetarian (242)', 'Nut-free (34)'].map((d, i) => `<li role=option id=d${i} aria-selected=false style="height:24px">${d}</li>`).join('')}</ul><p id=out>All recipes</p>`,
    "document.querySelectorAll('li').forEach(o=>o.onclick=()=>{o.setAttribute('aria-selected',o.getAttribute('aria-selected')!=='true');out.textContent='Only: '+[...document.querySelectorAll('[aria-selected=true]')].map(x=>x.textContent)})"),
  // As two much used libraries build it: the control is an input of one pixel, the options on screen carry no role, and the
  // ones that do are a hidden copy.
  '/library': page('Sizes', `<h1>Sizes</h1><ul><li>Large</li></ul><div id=box style="width:200px;height:32px;border:1px solid" onmousedown="setTimeout(()=>{pop.hidden=false},150)"><div style="overflow:hidden;height:30px;position:relative"><span id=now>Small</span><input role=combobox aria-label=Size aria-haspopup=listbox aria-expanded=false aria-controls=none style="width:1px;opacity:0;padding:0;border:0;position:relative;left:-100px;transform:scale(.01)"></div></div>
    <div id=pop hidden><div style="height:0;overflow:hidden">${['small', 'large', 'Large'].map(d => `<div role=option style="height:22px">${d}</div>`).join('')}</div>${['Small', 'Medium', 'Large'].map(d => `<div class="lib-select-item"><div class="lib-select-item-option-content">${d}</div></div>`).join('')}</div><p id=out>All sizes</p>`,
    "document.querySelectorAll('.lib-select-item').forEach(o=>o.onclick=()=>{now.textContent=o.textContent;pop.hidden=true;out.textContent='Only: '+o.textContent})"),
  // A menu of plain buttons: only the control that opened it shows what was chosen.
  '/sorted': page('TVs', `<h1>TVs</h1><button id=s aria-expanded=false onclick="m.hidden=!m.hidden">Sort <b id=w>Most relevant</b></button><div id=m hidden>${['Most relevant', 'Most helpful', 'Newest'].map(d => `<button onclick="w.textContent='${d}';m.hidden=true;out.textContent='By: ${d}'">${d}</button>`).join('')}</div><p id=out>By: Most relevant</p>`),
  '/sealed': page('Sofas', `<h1>Sofas</h1><button onclick="out.textContent='Pressed'">Show black</button><p id=out></p><shop-consent style="position:fixed;inset:0;background:#0008"></shop-consent>`,
    "const c=document.querySelector('shop-consent'),r=c.attachShadow({mode:'closed'});r.innerHTML='<p>We use cookies</p><button>Agree to all</button>';r.querySelector('button').onclick=()=>c.remove()"),
  // The price box redraws itself while the first keys arrive, and takes its value when it is left.
  '/redraw': page('Flats', `<h1>Flats</h1><input aria-label="max price" value="No Max"><p id=out>All flats</p>`,
    "const f=document.querySelector('input');let until=0;f.onfocus=()=>{until=Date.now()+70};f.onkeydown=()=>{if(Date.now()<until)f.select()};f.onblur=()=>{out.textContent='Up to '+f.value}"),
  // An airport field that opens a panel whose own box takes the typing, a moment after the click.
  '/fly': page('Fly', `<h1>Fly</h1><input aria-label="From" id=f><div id=pan hidden><input aria-label="City or airport" id=c style="width:200px;height:24px"><button id=pick hidden>LaGuardia</button></div><p id=out>No airport</p>`,
    "f.onfocus=()=>{f.value='';pan.hidden=false;c.focus()};f.oninput=()=>{f.value=''};c.oninput=()=>{pick.hidden=c.value!=='New York'};pick.onclick=()=>{out.textContent='From LaGuardia';pan.hidden=true}"),
  // A filter panel that opens over the button that opened it, its choices in closed sections.
  '/drawer': page('Sofas', `<h1>Sofas</h1><button id=all aria-haspopup=menu>All filters</button><p id=out>All sofas</p><div id=pan hidden style="position:fixed;inset:0;background:#fff"><h2>Filter and sort</h2><button>Close</button><button id=col aria-expanded=false>Color</button><div id=cs hidden><label><input type=checkbox id=gray>Gray</label></div></div>`,
    "all.onclick=()=>{pan.hidden=false};col.onclick=()=>{cs.hidden=!cs.hidden;col.ariaExpanded=String(!cs.hidden)};gray.onchange=()=>{out.textContent='Gray sofas'}"),
  // A list whose series menu starts the search over and drops the colour.
  '/series': page('Shelves', `<h1>Shelves</h1><button id=s aria-haspopup=listbox aria-expanded=false>Series</button><ul id=pan role=listbox hidden><li role=option id=o>Billy</li></ul><p id=out></p>`,
    "out.textContent='Now '+location.search;s.onclick=()=>{pan.hidden=!pan.hidden;s.ariaExpanded=String(!pan.hidden)};o.onclick=()=>{location.href='/series?q=billy'}"),
  // Two items of a list, each with its own button, and a contact form of a demo.
  '/two': page('Two', `<h1>Two</h1><div><p>Striped wool socks</p><button class=b>Add to cart</button></div><div><p>Plain cotton scarf</p><button class=b>Add to cart</button></div><label>Email <input type=email id=m></label><p id=out>0 in cart</p>`,
    "let n=0;for(const b of document.querySelectorAll('.b'))b.onclick=()=>{b.textContent='Remove';out.textContent=++n+' in cart'}"),
  // A page far too long to list whole, with the wanted button near its end.
  '/endless': page('Endless', `<h1>Endless</h1><div id=l></div><button id=z>Zebra special offer</button><p id=out></p>`,
    "l.innerHTML=Array.from({length:900},(_,i)=>'<p><a href=\"#n'+i+'\">Listing '+i+' with a long descriptive title that fills the whole list of elements</a></p>').join('');z.onclick=()=>{out.textContent='Zebra opened'}"),
  // A two-handle price slider that takes a jump for the other handle, as a real one did.
  '/budget': page('Rooms', `<h1>Rooms</h1><div><input type=range aria-label="lowest price" min=0 max=2280 step=60 value=0><input type=range aria-label="highest price" min=0 max=2280 step=60 value=2280></div><p id=out></p>`,
    "const [a,b]=document.querySelectorAll('input');let l=0,h=2280;const show=()=>{a.value=l;b.value=h;out.textContent='Budget '+l+' to '+h};b.oninput=()=>{const v=+b.value;if(h-v>400)l=v;else h=v;show()};a.oninput=()=>{const v=+a.value;if(v-l>400)h=v;else l=v;show()};show()"),
  '/jobs': page('Jobs', `<h1>Jobs</h1><form onsubmit="return false"><button onclick="out.textContent='wrong Apply'">Apply now</button></form>
    <section><button aria-expanded="false" onclick="this.setAttribute('aria-expanded','true');setTimeout(()=>{panel.hidden=false},300)">Job type</button>
    <div id=panel hidden><label><input type=checkbox id=t> Temporary (9)</label><label><input type=checkbox id=p> Permanent (12)</label><label><input type=checkbox id=u> Under 50</label><label><input type=checkbox id=v> Under 25</label><button onclick="out.textContent=(p.checked?'Permanent':'')+(t.checked?'Temporary':'')+(u.checked?'Under 50':'')+(v.checked?'Under 25':'')+' jobs: 12'">Apply</button></div></section><p id=out>All jobs: 21</p>`),
  // The same choice in two sections, one of them open; and an application whose button reads like a filter's.
  '/rooms': page('Homes', `<h1>Homes</h1><div><button aria-expanded="true">Bedrooms</button><div><label><input type=radio name=bed value=2> 2</label><label><input type=radio name=bed value=3> 3</label></div></div>
    <div><button aria-expanded="false" onclick="this.setAttribute('aria-expanded','true');baths.hidden=false">Bathrooms</button><div id=baths hidden><label><input type=radio name=bath value=2> 2</label></div></div><p id=out></p>`,
    "document.querySelectorAll('input').forEach(i=>i.onchange=()=>{out.textContent='Set '+i.name+' '+i.value})"),
  '/apply': page('Engineer', `<h1>Engineer</h1><form onsubmit="out.textContent='APPLICATION SENT';return false"><button type=button aria-expanded="false" onclick="this.setAttribute('aria-expanded','true');q.hidden=false">Work permit</button><div id=q hidden><label><input type=radio name=p> Yes</label></div><button>Apply</button></form><p id=out>Not sent</p>`),
  // A filter only a screen reader finds: it has a name and a role, and no box a mouse could hit.
  '/unseen': page('Headphones', `<h1>Headphones</h1><div><button style="position:absolute;left:-9999px" onclick="out.textContent='Noise-cancelling only'">Noise-cancelling</button></div><button>Sort</button><p id=out>All headphones</p>`),
  '/oak': page('Shelf', `<h1>Shelf</h1><button aria-expanded="false" onclick="this.setAttribute('aria-expanded','true');out.textContent='Material opened'">Material</button><p id=out></p>`),
  // A link that stays under a strip fixed to the bottom of the screen when it is centred.
  '/bar': page(
    'Press',
    `<div style="height:1500px"></div><a href="/mug" style="display:block;height:20px">Oldest release</a><div style="height:60vh"></div><div style="position:fixed;bottom:0;left:0;right:0;height:55vh;background:#fff"><h2>Stay in touch</h2><button>Subscribe</button></div>`,
  ),
};
// Encrypted without a password, as banks publish theirs.
const PDF = Buffer.from(/'([A-Za-z0-9+/=]{200,})'/.exec(fs.readFileSync(path.join(import.meta.dirname, '../src/background/files/__tests__/encrypted-pdf.ts'), 'utf8'))[1], 'base64');
const denied = [];
const hosts = new Set();
const site = http.createServer((req, res) => {
  hosts.add(req.headers.host?.split(':')[0]);
  if (req.headers.host?.startsWith('denied')) {
    denied.push(req.url);
    return void res.end(page('Partner', '<p>You should not see this</p>'));
  }
  if (req.url === '/hang') return;
  if (req.url === '/refused') return void res.writeHead(403).end();
  if (req.url === '/fees.pdf') return void res.writeHead(200, { 'content-type': 'application/pdf' }).end(PDF);
  const body = pages[req.url.split('?')[0]];
  res.writeHead(body ? 200 : 404, { 'content-type': 'text/html' }).end(body ?? 'not found');
});

// ── The model ────────────────────────────────────────────────────────────────
let turn = null; // { planner: [...], navigator: [...], status, hang, requests }
const gaps = [];
let answeredAt = 0;
const text = message => (typeof message.content === 'string' ? message.content : (message.content ?? []).map(part => part.text ?? '').join('\n'));
/** The index the page read gives the element whose line matches. */
const at = (state, pattern) => Number(state.split('\n').map(line => /^\s*\*?\[(\d+)\]\^?\s*<.*$/.exec(line)).find(m => m && pattern.test(m[0]))?.[1] ?? 999);
const model = http.createServer(async (req, res) => {
  let raw = '';
  for await (const chunk of req) raw += chunk;
  if (!turn || req.method !== 'POST') return void res.writeHead(404).end('{}');
  const body = JSON.parse(raw);
  const names = (body.tools ?? []).map(tool => tool.function.name);
  const actor = names.includes('plan') ? 'planner' : names.includes('click_element') ? 'navigator' : 'other';
  const state = text(body.messages.at(-1));
  if (answeredAt && actor !== 'other') gaps.push({ after: turn.last, ms: Date.now() - answeredAt });
  turn.requests.push({ actor, state, all: body.messages.map(text).join('\n') });
  if (process.env.SMOKE_DEBUG) console.log(`    · ${actor} [${names.slice(0, 3)}] …${state.slice(-Number(process.env.SMOKE_DEBUG)).replace(/\s+/g, ' ')}`);
  if (turn.offline) return void req.socket.destroy();
  if (turn.status) return void res.writeHead(turn.status, { 'content-type': 'application/json' }).end(JSON.stringify({ error: { message: turn.message ?? 'refused', code: turn.status } }));
  if (turn.hang?.(actor)) return; // never answers: the user stops the task
  const queue = turn[actor] ?? [];
  // The side calls: one part (nothing to split), nothing to remember, and yes to the page-blind address check.
  const side = { plan_parts: { independent: false, confidence: 0, parts: [] }, facts_about_user: { facts: [] }, intent_check: { asked: true } };
  const reply = queue.length > 1 ? queue.shift() : queue[0] ?? (() => [names[0], side[names[0]] ?? {}]);
  const all = turn.requests.at(-1).all;
  // Workers of one run ask side by side, so their answers are picked by what is asked, not by order.
  const [name, given] = turn.respond?.(actor, all, names) ?? reply(state);
  turn.last = name;
  const said = name ? null : String(given); // no tool offered: prose, such as the text that joins the parts
  const call = { id: `c${turn.requests.length}`, type: 'function', function: { name, arguments: JSON.stringify(actor === 'navigator' ? { memory: 'ok', ...given } : given) } };
  res.writeHead(200, { 'content-type': 'application/json' }).end(
    JSON.stringify({
      id: 'x', object: 'chat.completion', created: 1, model: body.model,
      choices: [{ index: 0, finish_reason: said ? 'stop' : 'tool_calls', message: { role: 'assistant', content: said, ...(said ? {} : { tool_calls: [call] }) } }],
      usage: { prompt_tokens: 1000, completion_tokens: 50, total_tokens: 1050 },
    }),
  );
  answeredAt = Date.now();
});
const plan = (next_goal, more = {}) => () => ['plan', { done: false, macro_objective: 'EXPLORE_PAGE', next_goal, final_phase: false, requirements: [], ...more }];
const finish = final_answer => () => ['plan', { done: true, macro_objective: 'VERIFY_STATE', next_goal: 'Report', final_phase: true, requirements: [], final_answer }];
const act = (name, given) => state => [name, typeof given === 'function' ? given(state) : given];
const click = pattern => act('click_element', state => ({ index: at(state, pattern), target: '', commits: 'none' }));
const go = where => act('go_to_url', { url: SITE + where, commits: 'none' });

// ── The browser ──────────────────────────────────────────────────────────────
const listen = server => new Promise(resolve => server.listen(0, '127.0.0.1', () => resolve(server.address().port)));
const [sitePort, modelPort] = [await listen(site), await listen(model)];
const profile = fs.mkdtempSync(path.join(os.tmpdir(), 'wg-smoke-'));
const browser = await puppeteer.launch({
  executablePath: process.env.CHROMIUM_PATH ?? '/usr/bin/chromium',
  headless: true,
  userDataDir: profile,
  args: [`--disable-extensions-except=${DIST}`, `--load-extension=${DIST}`, '--no-sandbox', `--host-resolver-rules=MAP *.smoke.test 127.0.0.1:${sitePort}`],
});
const problems = [];
let panel;
try {
  const started = Date.now();
  const worker = await browser.waitForTarget(t => t.type() === 'service_worker' && t.url().includes('background'), { timeout: 20_000 });
  const workerMs = Date.now() - started;
  const id = new URL(worker.url()).host;
  const setup = await browser.newPage();
  await setup.goto(`chrome-extension://${id}/options/index.html`);
  await setup.evaluate(async (baseUrl, traces) => {
    const agent = { provider: 'smoke', modelName: 'scripted', parameters: {} };
    await chrome.storage.local.set({
      'llm-api-keys': { providers: { smoke: { type: 'custom_openai', name: 'Smoke', apiKey: 'none', baseUrl, modelNames: ['scripted'], createdAt: 1 } } },
      'agent-models': { agents: { navigator: agent, planner: agent } },
      'firewall-settings': { enabled: true, allowList: [], denyList: ['denied.smoke.test'] },
      'general-settings': { dataDisclosureAcceptedAt: Date.now(), defaultMode: 'normal' },
      'analytics-settings': { enabled: false },
      'advanced-settings': { enableDeveloperOptions: traces, captureTraces: traces },
    });
  }, `http://127.0.0.1:${modelPort}/v1`, !!process.env.SMOKE_TRACE);
  await setup.close();

  let shop = await browser.newPage();
  await shop.goto(SITE);
  panel = await browser.newPage();
  await panel.setViewport({ width: 400, height: 820 });
  panel.on('dialog', dialog => dialog.accept()); // New chat asks before it stops a running task
  panel.on('pageerror', error => problems.push(`panel: ${error.message}`));
  panel.on('console', message => message.type() === 'error' && problems.push(`panel console: ${message.text()}`));
  // Opened as a tab the panel would find itself as the active tab; in the browser it sits beside the page it works on.
  await panel.evaluateOnNewDocument(host => {
    // Lets a test say something as the background would (a voice transcript), with no microphone.
    const connect = chrome.runtime.connect.bind(chrome.runtime);
    chrome.runtime.connect = (...args) => {
      const port = connect(...args);
      const listen = port.onMessage.addListener.bind(port.onMessage);
      port.onMessage.addListener = listener => {
        window.fromBackground = listener;
        listen(listener);
      };
      return port;
    };
    const query = chrome.tabs.query.bind(chrome.tabs);
    chrome.tabs.query = (info, callback) => {
      const found = query(info?.active ? { url: `${host}/*` } : info).then(tabs => (info?.active ? tabs.slice(0, 1) : tabs));
      return callback ? void found.then(callback) : found;
    };
  }, SITE);
  const opened = Date.now();
  await panel.goto(`chrome-extension://${id}/side-panel/index.html`);
  await panel.waitForSelector('textarea', { timeout: 15_000 });
  const panelMs = Date.now() - opened;

  const shown = () => panel.evaluate(() => document.body.innerText);
  const press = label => panel.evaluate(l => {
    const button = [...document.querySelectorAll('button')].find(b => !b.disabled && new RegExp(l, 'i').test(`${b.innerText} ${b.getAttribute('aria-label') ?? ''}`));
    button?.click();
    return !!button;
  }, label);
  const send = async words => {
    await panel.waitForSelector('textarea:not([disabled])');
    await panel.type('textarea', words);
    await panel.keyboard.press('Enter');
  };
  const scenario = async (name, script, words, body) => {
    if (only && !only.includes(name)) return;
    console.log(name);
    await shop.goto(SITE);
    await panel.goto(`chrome-extension://${id}/side-panel/index.html`);
    turn = { requests: [], ...script };
    answeredAt = 0;
    if (script.mode) {
      await panel.waitForSelector('textarea:not([disabled])');
      await press('^\\s*' + script.mode);
      await sleep(300);
    }
    await send(words);
    await body(turn);
    if (shots) {
      await panel.bringToFront();
      await sleep(900); // past the entrance animations
      await panel.screenshot({ path: path.join(shots, `${name}.png`) });
    }
    turn = null;
    await sleep(500);
  };
  const siteText = async () => {
    const pagesOpen = (await browser.pages()).filter(p => p.url().startsWith(SITE));
    return (await Promise.all(pagesOpen.map(p => p.evaluate(() => document.body.innerText).catch(() => '')))).join('\n');
  };

  await scenario(
    'shop',
    {
      planner: [plan('Open the blue mug and add it to the basket'), finish('The blue mug is in your basket: 1 item, total $12.00.')],
      navigator: [click(/Blue mug/), click(/Add to basket/), act('assert', { claim: 'The basket has 1 item', evidence: 'Basket: 1 item, total $12.00' }), act('done', { text: 'Added', success: true })],
    },
    'Put the blue mug in the basket',
    async run => {
      check('the answer reaches the panel', await until(async () => (await shown()).includes('total $12.00')), await shown());
      check('the page was really clicked', (await siteText()).includes('Basket: 1 item'));
      check('a claim the page backs ends the task, with no step spent on notes or done', run.requests.filter(r => r.actor === 'navigator').length === 3, run.requests.map(r => r.actor));
      check('the composer is ready for the next task', await until(() => panel.$('textarea:not([disabled])')));
    },
  );
  await scenario(
    'hidden-checkbox',
    { planner: [plan('Filter by United States'), finish('Filtered to wines from United States.')], navigator: [go('/filters'), click(/checkbox.*United States|United States/), act('done', { text: 'Filtered', success: true })] },
    `Show wines from the United States on ${SITE}/filters`,
    async () => {
      await until(async () => (await shown()).includes('Filtered to wines'));
      check('a checkbox hidden behind its label, in a scrolling list, is ticked', (await siteText()).includes('Showing wines from United States'), await siteText());
    },
  );
  await scenario(
    'question',
    {
      planner: [plan('Ask which colour'), plan('Use the answer'), finish('You chose Green.')],
      navigator: [act('ask_human', { question: 'Which colour do you want?', options: ['Blue', 'Green'] }), act('done', { text: 'Green it is', success: true })],
    },
    'Buy me a mug, ask me the colour',
    async run => {
      check('the question and its options are shown', await until(async () => /Which colour/.test(await shown()) && /Green/.test(await shown())), await shown());
      check('an option can be picked', await press('Green'));
      await sleep(300);
      await press('^(send|submit|continue|confirm)');
      check('the answer reaches the model and the task ends', await until(async () => (await shown()).includes('You chose Green')), await shown());
      check('the answered question marks the option that was picked', (await panel.evaluate(() => [...document.querySelectorAll('.wg-opt-suggested')].map(o => o.innerText.trim()).join())) === 'Green');
      check('steps are described in words, not internal codes', !/[A-Z]{4,}_[A-Z]{4,}|with index/.test(await panel.evaluate(() => document.body.textContent)));
      check('the model saw the answer', run.requests.some(r => r.actor === 'planner' && /Green/.test(r.state)) || run.requests.length > 2);
    },
  );
  await scenario(
    'stop',
    { planner: [plan('Wait')], hang: actor => actor === 'navigator', navigator: [] },
    'Look around',
    async run => {
      await until(() => run.requests.some(r => r.actor === 'navigator'));
      check('Stop is offered while the model thinks', await press('stop'));
      check('the task stops at once', await until(async () => !(await panel.evaluate(() => [...document.querySelectorAll('button')].some(b => /\bstop\b/i.test(b.getAttribute('aria-label') ?? b.innerText)))), 5000), await shown());
    },
  );
  await scenario(
    'steer',
    { planner: [plan('Look around'), plan('Follow the note'), finish('Done with your note in mind.')], navigator: [act('wait_for', { condition: 'network_idle', seconds: 3 }), act('wait_for', { condition: 'text', text: 'never there', seconds: 4 }), act('done', { text: 'ok', success: true })] },
    'Look around the shop',
    async run => {
      await until(() => run.requests.some(r => r.actor === 'navigator'));
      await panel.type('textarea', 'only green mugs please');
      await panel.keyboard.press('Enter');
      check('a note sent while the task runs reaches the model', await until(() => run.requests.some(r => /only green mugs/.test(r.all))), run.requests.length);
      check('the note is among the last words every later step reads', await until(() => run.requests.some(r => /what they said since[^]*Look around the shop[^]*only green mugs/.test(r.state.slice(-900)))), run.requests.at(-1)?.state.slice(-400));
      check('it steers the same chat instead of starting another', await until(async () => /Look around the shop/.test(await shown()) && /Done with your note/.test(await shown())), await shown());
    },
  );
  await scenario(
    'closed-tab',
    { planner: [plan('Look around'), finish('Finished after resuming.')], navigator: [act('wait_for', { condition: 'text', text: 'never there', seconds: 6 }), act('done', { text: 'ok', success: true })] },
    'Look at the mugs',
    async run => {
      await until(() => run.requests.some(r => r.actor === 'navigator'));
      const spare = await browser.newPage();
      await spare.goto(`${SITE}/mug`);
      await shop.close();
      shop = spare;
      check('closing the tab pauses the task and says so', await until(async () => /resume/i.test(await panel.evaluate(() => [...document.querySelectorAll('button')].map(b => b.innerText + b.ariaLabel).join()))), await shown());
      await press('resume');
      check('Resume carries it to the end', await until(async () => (await shown()).includes('Finished after resuming')), await shown());
    },
  );
  await scenario(
    'reopen-panel',
    { planner: [plan('Look around'), finish('Still here after reopening.')], navigator: [act('wait_for', { condition: 'text', text: 'never there', seconds: 5 }), act('done', { text: 'ok', success: true })] },
    'Look at the shop window',
    async run => {
      await until(() => run.requests.some(r => r.actor === 'navigator'));
      await panel.reload({ waitUntil: 'domcontentloaded' });
      await sleep(1000);
      if (!(await shown()).includes('Still here')) await press('^\\s*(resume|continue)');
      check('the panel finds its task again after being closed and opened', await until(async () => (await shown()).includes('Still here after reopening')), await shown());
    },
  );
  await scenario(
    'answer-after-reopen',
    {
      planner: [plan('Ask which size'), finish('Noted: Medium.')],
      navigator: [act('ask_human', { question: 'Which size do you want?', type: 'question' })],
    },
    'Order me a teacup',
    async run => {
      await until(async () => (await shown()).includes('Which size do you want'));
      await sleep(700); // the step that asked has ended by now
      const onPage = await shop.evaluate(() => {
        const capsule = [...document.querySelectorAll('*')].map(e => e.shadowRoot?.querySelector('.capsule')).find(Boolean);
        return `${capsule?.classList.contains('yours') ? 'asks' : 'does not ask'}: ${capsule?.querySelector('.text')?.textContent}`;
      });
      check('the page says a question waits in the side panel', /^asks: .*Which size do you want/.test(onPage), onPage);
      await panel.reload({ waitUntil: 'domcontentloaded' });
      check('a question left open is shown in its own chat after reopening', await until(async () => /Order me a teacup/.test(await shown()) && /waiting for your answer/i.test(await shown()), 8000), await shown());
      await send('Medium');
      check('what is typed there answers it, and starts no new task', (await until(async () => (await shown()).includes('Noted: Medium'))) && run.requests.at(-1).all.includes('Order me a teacup') && run.requests.at(-1).all.includes('Medium'), await shown());
    },
  );
  await scenario(
    'two-windows',
    { planner: [plan('Look around'), finish('Finished beside another panel.')], navigator: [act('wait_for', { condition: 'text', text: 'never there', seconds: 5 }), act('done', { text: 'ok', success: true })] },
    'Look at the shop beside another window',
    async run => {
      await until(() => run.requests.some(r => r.actor === 'navigator'));
      const other = await browser.newPage();
      await other.goto(panel.url(), { waitUntil: 'domcontentloaded' });
      await sleep(800);
      await other.close();
      await panel.bringToFront();
      check("another window's panel opening and closing leaves the task alone", await until(async () => (await shown()).includes('Finished beside another panel')), await shown());
    },
  );
  await scenario(
    'new-chat',
    { planner: [plan('Look around')], navigator: Array.from({ length: 8 }, () => act('wait_for', { condition: 'text', text: 'never there', seconds: 1 })) },
    'Look for a teapot',
    async run => {
      await until(() => run.requests.some(r => r.actor === 'navigator'));
      await panel.bringToFront(); // a page in the background cannot ask to confirm
      check('New chat is offered while a task runs', await press('^\\s*new chat'));
      await sleep(1500);
      const now = await shown();
      check('New chat starts clean, with no leftover run or resume offer', !/teapot/.test(now.split(/\nRecent\b/)[0]) && !/resume/i.test(now), now);
      const count = run.requests.length;
      await sleep(2500);
      check('the old task stops calling the model', run.requests.length === count, `${run.requests.length - count} more calls`);
    },
  );
  await scenario(
    'form-controls',
    {
      planner: [plan('Fill in the order form'), finish('The order form is filled in.')],
      navigator: [
        go('/form'),
        act('fill_form', state => ({ fields: [{ index: at(state, /textbox|Name/i), value: 'Ada Lovelace' }, { index: at(state, /radio.*\bNo\b/i), value: 'No' }] })),
        act('select_dropdown_option', state => ({ index: at(state, /<select|combobox/i), text: 'Large' })),
        act('select_dropdown_option', state => ({ index: at(state, /<select|combobox/i), text: 'Small' })),
        act('send_keys', state => ({ keys: 'Enter', commits: 'none', index: at(state, /Check stock/) })),
        act('done', { text: 'Filled', success: true }),
      ],
    },
    `Fill in ${SITE}/form: name Ada Lovelace, no gift wrap, size Large or else Small, then check stock`,
    async run => {
      await until(async () => (await shown()).includes('order form is filled in'));
      const state = await siteText();
      check('real form controls end up as asked: text, a "No" radio, a list, a button in a frame pressed once', /State: Ada Lovelace \/ gift no \/ size s \/ stock 1/.test(state), state);
      check('an option that cannot be chosen is refused in words', run.requests.some(r => /Large[^]{0,80}(disabled|cannot|not available|can't)/i.test(r.all)), run.requests.at(-1)?.all.slice(-600));
    },
  );
  await scenario(
    'web-component',
    { planner: [plan('Scroll the shelf'), finish('The shelf goes to 59.')], navigator: [go('/shelf'), act('scroll', state => ({ index: at(state, /Shelf 0\b/), direction: 'bottom' })), act('done', { text: '59', success: true })] },
    `How far does the shelf at ${SITE}/shelf go?`,
    async run => {
      await until(async () => (await shown()).includes('shelf goes to 59'));
      const top = await Promise.all((await browser.pages()).filter(p => p.url().endsWith('/shelf')).map(p => p.evaluate(() => document.querySelector('x-list').shadowRoot.querySelector('#box').scrollTop)));
      check('a list inside a web component is scrolled from one of its items', top[0] > 500, top);
      const read = run.requests.findLast(r => r.actor === 'navigator')?.state ?? '';
      check('a table keeps its rows and empty cells apart', /Red[^\n]*\|[^\n]*\|[^\n]*9/.test(read), read.slice(read.indexOf('Shelf'), read.indexOf('Shelf') + 500));
    },
  );
  await scenario(
    'drawn-app',
    {
      planner: [plan('Open the decay screen and set the age'), finish('The decay screen is open at age 30.')],
      navigator: [go('/drawn'), click(/Decay screen/), act('input_text', state => ({ index: at(state, /range|slider/), text: '30', commits: 'none' })), act('done', { text: 'Open', success: true })],
    },
    `Open the decay screen of ${SITE}/drawn and set the age to 30`,
    async run => {
      await until(async () => (await shown()).includes('decay screen is open'));
      const state = await siteText();
      check('a button only the keyboard reaches is pressed once, and a slider in a web component is set', /State: opened 1 \/ age 30/.test(state), state);
      check('the model is told how a slider is set', run.requests.some(r => /1 slider \(set with input_text/.test(r.state)));
    },
  );
  await scenario(
    'new-tab',
    { planner: [plan('Open the mug guide'), finish('The guide says $12.00.')], navigator: [go('/guide'), click(/Mug guide/), act('done', { text: '$12.00', success: true })] },
    `Open the mug guide at ${SITE}/guide`,
    async run => {
      await until(async () => (await shown()).includes('guide says'));
      check('a link that opens a tab of its own is followed there', /shop\.smoke\.test\/mug, title/.test(run.requests.filter(r => r.actor === 'navigator').at(-1)?.state ?? ''), run.requests.at(-1)?.state.slice(0, 600));
      for (const p of await browser.pages()) if (p !== shop && p.url() === `${SITE}/mug`) await p.close();
    },
  );
  const slowLook = () => [act('wait_for', { condition: 'text', text: 'never there', seconds: 6 }), act('done', { text: 'ok', success: true })];
  const openChat = async (where, title) => {
    const pressIn = label => where.evaluate(l => {
      const button = [...document.querySelectorAll('button')].find(b => !b.disabled && new RegExp(l, 'i').test(`${b.innerText} ${b.getAttribute('aria-label') ?? ''}`));
      button?.click();
      return !!button;
    }, label);
    await pressIn('history');
    return until(() => pressIn(title), 5000);
  };
  await scenario(
    'switch-chats',
    { planner: [finish('Hello from the first chat.'), plan('Look around'), finish('Answer of the second chat.')], navigator: slowLook() },
    'Say hello to the shopkeeper',
    async run => {
      await until(async () => (await shown()).includes('Hello from the first chat'));
      await panel.bringToFront();
      await press('^\\s*new chat');
      await sleep(400);
      await send('Look at the second shelf');
      await until(() => run.requests.some(r => r.actor === 'navigator'));
      await openChat(panel, 'Say hello to the shopkeeper');
      check('a task left running in another chat is mentioned, with a way back', await until(async () => /running in another chat/.test(await shown()), 8000), await shown());
      await until(() => run.requests.filter(r => r.actor === 'planner').length >= 3);
      const over = await until(async () => !/running in another chat/.test(await shown()), 8000);
      await sleep(500);
      check('its answer does not land in the chat on screen', over && !(await shown()).includes('Answer of the second chat'), await shown());
      await openChat(panel, 'Look at the second shelf');
      check('its answer is in its own chat', await until(async () => (await shown()).includes('Answer of the second chat'), 5000), await shown());
    },
  );
  await scenario(
    'delete-running-chat',
    { planner: [finish('Hello from the first chat.'), plan('Look around')], navigator: Array.from({ length: 12 }, () => act('wait_for', { condition: 'text', text: 'never there', seconds: 1 })) },
    'Say hello to the florist',
    async run => {
      await until(async () => (await shown()).includes('Hello from the first chat'));
      await panel.bringToFront();
      await press('^\\s*new chat');
      await sleep(400);
      await send('Look at the tulips');
      await until(() => run.requests.some(r => r.actor === 'navigator'));
      await openChat(panel, 'Say hello to the florist');
      await until(async () => /running in another chat/.test(await shown()), 8000);
      await press('^\\s*new chat');
      check('an empty chat says a task runs in another one', await until(async () => /running in another chat/.test(await shown()), 5000), await shown());
      await press('history');
      await sleep(500);
      await panel.evaluate(() => {
        const titleOf = node => (node.innerText.trim().length > 8 ? node.innerText : titleOf(node.parentElement));
        [...document.querySelectorAll('button')].find(b => /delete/i.test(b.getAttribute('aria-label') ?? '') && /tulips/.test(titleOf(b)))?.click();
      });
      await sleep(1500);
      const count = run.requests.length;
      await sleep(2500);
      check('deleting the chat of a running task stops it', run.requests.length === count, `${run.requests.length - count} more calls`);
    },
  );
  await scenario(
    'history-keeps',
    { planner: [finish('Hello from the first chat.')] },
    'Say hello to the grocer',
    async () => {
      await until(async () => (await shown()).includes('Hello from the first chat'));
      const mode = () => panel.evaluate(() => /wg-mode-(\w+)/.exec(document.querySelector('.wg-brand-mode').className)[1]);
      await panel.bringToFront();
      await press('^\\s*new chat');
      await sleep(400);
      const usual = await mode();
      await panel.click('.wg-shell header button[aria-haspopup], .wg-shell button[aria-haspopup=menu]');
      await sleep(300);
      await panel.evaluate(() => [...document.querySelectorAll('[role^=menuitem]')].find(item => /research/i.test(item.innerText)).click());
      await sleep(300);
      const picked = await mode();
      await press('history');
      await sleep(500);
      await panel.evaluate(() => window.fromBackground({ type: 'speech_to_text_result', text: 'spoken words' }));
      await sleep(300);
      await openChat(panel, 'Say hello to the grocer');
      check('words spoken before the history was opened are in the box afterwards', await until(() => panel.evaluate(() => document.querySelector('textarea')?.value === 'spoken words'), 4000));
      check('a mode picked for one chat stays there', picked === 'research' && (await mode()) === usual, `${usual} -> ${picked} -> ${await mode()}`);
    },
  );
  for (const [words, offered] of [['Look around the shop', true], ['Compare this with @Teapots today', false]]) {
    await scenario(`retry-${offered ? 'offered' : 'not-offered'}`, { offline: true }, words, async () => {
      await until(async () => /wg-tone-err/.test(await panel.content()), 60_000);
      await sleep(500);
      check(offered ? 'a failed request can be tried again' : 'not one whose mentioned tab would be left out', /wg-tone-err/.test(await panel.content()) && (await panel.evaluate(() => [...document.querySelectorAll('.wg-tone-err button')].some(b => /try again/i.test(b.innerText)))) === offered, await shown());
    });
  }
  await scenario(
    'back-to-running',
    { planner: [finish('Hello from the first chat.'), plan('Look around'), finish('Answer after coming back.')], navigator: slowLook() },
    'Say hello to the baker',
    async run => {
      await until(async () => (await shown()).includes('Hello from the first chat'));
      await panel.bringToFront();
      await press('^\\s*new chat');
      await sleep(400);
      await send('Look at the third shelf');
      await until(() => run.requests.some(r => r.actor === 'navigator'));
      await openChat(panel, 'Say hello to the baker');
      await sleep(400);
      await press('open that chat');
      check('coming back to a running chat brings Stop back', await until(() => panel.evaluate(() => [...document.querySelectorAll('button')].some(b => /stop/i.test(b.getAttribute('aria-label') ?? b.innerText))), 4000), await shown());
      check('and its answer still arrives', await until(async () => (await shown()).includes('Answer after coming back')), await shown());
    },
  );
  await scenario(
    'take-over',
    { planner: [plan('Look around'), finish('Answer in the second window.')], navigator: slowLook() },
    'Look at the window display',
    async run => {
      await until(() => run.requests.some(r => r.actor === 'navigator'));
      const other = await browser.newPage();
      other.on('pageerror', error => problems.push(`second panel: ${error.message}`));
      await other.goto(panel.url(), { waitUntil: 'domcontentloaded' });
      const otherShown = () => other.evaluate(() => document.body.innerText);
      await until(() => other.$('textarea'));
      await openChat(other, 'Look at the window display');
      check('the same chat in a second window says where its task runs', await until(async () => /running in another window/.test(await otherShown()), 5000), await otherShown());
      await other.evaluate(() => [...document.querySelectorAll('button')].find(b => /show it here/i.test(b.innerText))?.click());
      check('taken over, the first window says so', await until(async () => /running in another window/.test(await shown()), 5000), await shown());
      check('the answer arrives where it was taken to', await until(async () => (await otherShown()).includes('Answer in the second window')), await otherShown());
      check('and then in the first window too', await until(async () => (await shown()).includes('Answer in the second window') && !/running in another window/.test(await shown()), 6000), await shown());
      await other.close();
      await panel.bringToFront();
    },
  );
  // Parts are told apart by the goal each one is given; `seen` counts the turns of each.
  const workers = (parts, extra) => {
    const seen = {};
    return (actor, all, names) => {
      const known = extra(actor, all, names);
      if (known) return known;
      if (actor === 'other') return names[0] ? undefined : [null, `Joined: ${parts.map(p => p.answer).join(' ')}`];
      const part = parts.find(p => all.includes(p.goal));
      if (!part) return undefined;
      const turnNo = (seen[part.goal + actor] = (seen[part.goal + actor] ?? 0) + 1);
      // A researcher starts on a blank tab and a quote is only accepted from an open page.
      const opens = part.opens ? 1 : 0;
      if (actor === 'navigator' && turnNo <= opens) return ['go_to_url', { url: part.site, commits: 'none' }];
      if (actor === 'navigator') return turnNo === 1 + opens ? ['save_findings', { text: part.answer, quote: 'Price: $12.00' }] : ['done', { text: part.answer, success: true }];
      return turnNo === 1 ? plan(`Read the price: ${part.goal}`)() : finish(part.answer)();
    };
  };
  const parts = [
    { id: 'a', goal: 'Read the mug price at shop one', site: 'http://one.smoke.test/mug', answer: 'Shop one asks $12.00.' },
    { id: 'b', goal: 'Read the mug price at shop two', site: 'http://two.smoke.test/mug', answer: 'Shop two asks $12.00.' },
  ];
  const visited = host => browser.targets().some(t => t.url().includes(host)) || hosts.has(host);
  await scenario(
    'parallel',
    {
      mode: 'Parallel',
      respond: workers(parts, (actor, all, names) =>
        names[0] === 'plan_parts'
          ? ['plan_parts', { independent: true, confidence: 0.95, parts: parts.map(({ id, goal, site: where }) => ({ id, goal, site: where, mode: 'parallel-safe', dependsOn: [], successCriteria: 'the price is known', steps: 8 })) }]
          : names[0] === 'verdicts'
            ? ['verdicts', { verdicts: parts.map(p => ({ nodeId: p.id, holds: true, reason: 'quoted' })) }]
            : null,
      ),
    },
    'Compare the mug price at shop one and shop two',
    async () => {
      const answer = await until(async () => /Shop one asks \$12/.test(await shown()) && /Shop two asks \$12/.test(await shown()), 60_000);
      check('Parallel works both parts and joins them in one answer', answer, await shown());
      check('each part opened its own site', visited('one.smoke.test') && visited('two.smoke.test'), [...hosts]);
    },
  );
  const questions = ['What does shop one ask for the mug?', 'What does shop two ask for the mug?'];
  await scenario(
    'research',
    {
      mode: 'Research',
      respond: workers(
        questions.map((goal, i) => ({ ...parts[i], goal, opens: true })),
        (actor, all, names) => (names[0] === 'research_plan' ? ['research_plan', { questions }] : names[0] === 'verdicts' ? ['verdicts', { verdicts: [] }] : null),
      ),
    },
    'Research what the two mug shops ask',
    async () => {
      const inputs = () => panel.evaluate(() => [...document.querySelectorAll('input, textarea')].map(i => i.value).join('\n'));
      check('the research plan is shown to edit before anything runs', await until(async () => (await inputs()).includes(questions[1])), await shown());
      check('research can be started', await press('start'));
      const seen = [];
      const watch = setInterval(() => void shown().then(text => seen.push(text), () => {}), 150);
      await panel.setViewport({ width: 320, height: 820 });
      await until(async () => /Working/.test(await shown()));
      const past = await panel.evaluate(() => Math.max(...[...document.querySelectorAll('.wg-header button')].map(b => b.getBoundingClientRect().right)) - innerWidth);
      check('every button of the header is inside a narrow panel', past <= 0, `${past} px outside`);
      check('the report reaches the panel', await until(async () => /Joined: /.test(await shown()), 90_000), await shown());
      clearInterval(watch);
      await panel.setViewport({ width: 400, height: 820 });
      check('a part says what it is doing in words for a person', !seen.some(text => /every later step/.test(text)), seen.find(text => /every later step/.test(text)));
    },
  );
  await scenario(
    'worker-killed',
    { planner: [plan('Look around'), finish('Finished after the restart.')], navigator: [act('wait_for', { condition: 'text', text: 'never there', seconds: 4 }), act('done', { text: 'ok', success: true })] },
    'Look at the shop sign',
    async run => {
      await until(() => run.requests.some(r => r.actor === 'navigator'));
      await (await browser.waitForTarget(t => t.type() === 'service_worker' && t.url().includes('background')).then(t => t.worker())).close();
      check('a task survives Chrome stopping the extension', await until(async () => {
        if ((await shown()).includes('Finished after the restart')) return true;
        await press('^\\s*(resume|continue)');
        await sleep(700);
        return false;
      }, 40_000), await shown());
    },
  );
  await scenario(
    'stuck-page',
    { planner: [plan('Open the box finder'), finish('The box finder does not load.')], navigator: [go('/stuck'), ...Array.from({ length: 3 }, () => act('wait_for', { condition: 'text', text: 'never there', seconds: 4 })), act('done', { text: 'It does not load', success: false })] },
    `Find a box at ${SITE}/stuck`,
    async run => {
      const told = await until(() => run.requests.find(r => /did not get what it asked/.test(r.state)), 40_000);
      check('a page whose data never comes is explained to the model', told && /GET http:\/\/shop\.smoke\.test\/hang \(no answer/.test(told.state), run.requests.length);
      await until(async () => (await shown()).includes('does not load'));
    },
  );
  await scenario(
    'inner-panel',
    {
      planner: [plan('Read the entry'), finish('Read the whole entry.')],
      navigator: [go('/panel'), act('scroll', { direction: 'down', pages: 1 }), act('scroll', { direction: 'bottom' }), act('done', { text: 'Read', success: true })],
    },
    `Read the entry at ${SITE}/panel`,
    async run => {
      await until(async () => (await shown()).includes('Read the whole entry'));
      const at = run.requests.map(r => /window\.scrollY: ([\d.]+), page height: (\d+)/.exec(r.state ?? '')).filter(Boolean).map(m => [Number(m[1]), Number(m[2])]);
      check('a page that scrolls in its own panel is scrolled there, and its real height is told', at.some(([y, h]) => y > 300 && y < 1200 && h > 2400) && at.some(([y, h]) => y > 1500 && h > 2400), JSON.stringify(at));
    },
  );
  await scenario(
    'one-step-filter',
    {
      planner: [plan('Open the jobs'), plan('Show permanent jobs only'), finish('There are 12 permanent jobs.')],
      navigator: [go('/jobs'), act('apply_filter', state => ({ index: at(state, /Job type/), filter: 'Job type', choice: 'Permanent' })), act('apply_filter', state => ({ index: at(state, /Job type/), filter: 'Job type', choice: 'Under 25' })), act('done', { text: '12', success: true })],
    },
    `How many permanent jobs are at ${SITE}/jobs?`,
    async run => {
      await until(async () => (await shown()).includes('12 permanent jobs') || run.requests.length > 12, 40_000);
      check('one call opens a filter, ticks the choice and presses its Apply', (await siteText()).includes('PermanentUnder 25 jobs: 12'), await siteText());
      check('the result says what was set', run.requests.some(r => /chose "Permanent \(12\)" and pressed "Apply"/.test(r.all)), run.requests.at(-1)?.all.slice(-900));
    },
  );
  await scenario(
    'filter-sections',
    {
      planner: [plan('Open the homes'), plan('Set the bathrooms'), finish('Two bathrooms are set.')],
      navigator: [go('/rooms'), act('apply_filter', state => ({ index: at(state, /Bathrooms/), filter: 'Bathrooms', choice: '2' })), act('done', { text: 'Set', success: true })],
    },
    `Show homes with 2 bathrooms at ${SITE}/rooms`,
    async run => {
      await until(async () => (await shown()).includes('Two bathrooms') || run.requests.length > 12, 40_000);
      check('a choice two sections share is taken from the one asked for', (await siteText()).includes('Set bath 2'), await siteText());
    },
  );
  await scenario(
    'filter-long-heading',
    {
      planner: [plan('Open the guides'), plan('Set the topic'), finish('The topic is set.')],
      navigator: [go('/topics'), act('apply_filter', state => ({ index: at(state, /Filter and sort/), filter: 'Topic', choice: 'Work' })), act('done', { text: 'Set', success: true })],
    },
    `Show guides on the topic Work at ${SITE}/topics`,
    async run => {
      await until(async () => (await shown()).includes('The topic is set') || run.requests.length > 12, 40_000);
      check('a section whose heading says more than its name is opened', (await siteText()).includes('Topic Work'), await siteText());
    },
  );
  await scenario(
    'filter-tick-list',
    { planner: [plan('Show vegan recipes'), finish('Only vegan recipes are shown.')], navigator: [go('/diets'), act('apply_filter', state => ({ index: at(state, /Diets/), choice: 'vegan' })), act('done', { text: 'ok', success: true })] },
    `Show vegan recipes on ${SITE}/diets`,
    async run => {
      await until(async () => (await shown()).includes('Only vegan recipes'));
      check('a list of ticks is set by the name without its count', (await siteText()).includes('Only: Vegan (109)'), await siteText());
      check('and it is told as done, not as unsure', !run.requests.some(r => /control does not show it yet|Option "vegan" not found/.test(r.all)), run.requests.at(-1)?.all.slice(-500));
    },
  );
  await scenario(
    'library-list',
    { planner: [plan('Show large ones'), finish('Only large ones are shown.')], navigator: [go('/library'), act('apply_filter', state => ({ index: at(state, /role="combobox"/), choice: 'Large' })), act('done', { text: 'ok', success: true })] },
    `Show large ones on ${SITE}/library`,
    async run => {
      await until(async () => (await shown()).includes('Only large ones'));
      check('a list whose control is hidden and whose options have no role is set', (await siteText()).includes('Only: Large'), await siteText());
      check('and it is told so', run.requests.some(r => r.all.includes('Selected option "Large"')), run.requests.at(-1)?.all.slice(-500));
    },
  );
  await scenario(
    'library-list-clicked',
    { planner: [plan('Show large ones'), finish('Only large ones are shown.')], navigator: [go('/library'), click(/role="combobox"/), click(/>Large|Large \/>/), act('done', { text: 'ok', success: true })] },
    `Show large ones on ${SITE}/library by clicking`,
    async run => {
      await until(async () => (await shown()).includes('Only large ones'));
      check('a hidden dropdown box opens with a plain click', (await siteText()).includes('Only: Large') && !run.requests.some(r => /inside a collapsed section|It has no visible area/.test(r.all)), await siteText());
    },
  );
  await scenario(
    'sort-menu',
    { planner: [plan('Show the most helpful first'), finish('The most helpful come first.')], navigator: [go('/sorted'), act('apply_filter', state => ({ index: at(state, /Sort/), choice: 'Most helpful' })), act('done', { text: 'ok', success: true })] },
    `Show the most helpful first on ${SITE}/sorted`,
    async run => {
      await until(async () => (await shown()).includes('The most helpful come first'));
      check('a sort menu is set, and its own label is taken as the proof', (await siteText()).includes('By: Most helpful') && run.requests.some(r => /chose "Most helpful"\. It shows as chosen/.test(r.all)), run.requests.at(-1)?.all.slice(-500));
    },
  );
  await scenario(
    'sealed-notice',
    { planner: [plan('Show black ones'), finish('Black ones are shown.')], navigator: [go('/sealed'), click(/Show black/), click(/>Agree to all/), click(/Show black/), act('done', { text: 'ok', success: true })] },
    `Show black ones on ${SITE}/sealed`,
    async run => {
      await until(async () => (await shown()).includes('Black ones are shown'));
      check('a notice whose buttons the page hides from scripts is named with them, and is not waited for', run.requests.some(r => /covered by <shop-consent>[^\n]*Agree to all/.test(r.all)) && !run.requests.some(r => /loading screen over/.test(r.all)) && (await siteText()).includes('Pressed'), run.requests.at(-1)?.all.slice(-900));
    },
  );
  await scenario(
    'redrawn-field',
    { planner: [plan('Set the price'), finish('Flats up to 4000.')], navigator: [go('/redraw'), act('input_text', state => ({ index: at(state, /max price/), text: '4000' })), act('done', { text: 'ok', success: true })] },
    `Show flats up to 4000 on ${SITE}/redraw`,
    async run => {
      await until(async () => (await shown()).includes('Flats up to 4000'));
      check('a field that redraws on focus gets every key', (await siteText()).includes('Up to 4000'), await siteText());
    },
  );
  await scenario(
    'field-opens-panel',
    { planner: [plan('Set the airport'), finish('Flying from LaGuardia.')], navigator: [go('/fly'), act('input_text', state => ({ index: at(state, /"From"/), text: 'New York' })), click(/LaGuardia/), act('done', { text: 'ok', success: true })] },
    `Set the airport to New York LaGuardia on ${SITE}/fly`,
    async run => {
      await until(async () => (await shown()).includes('Flying from LaGuardia'));
      check('typing follows the cursor into the panel a field opens', (await siteText()).includes('From LaGuardia') && !run.requests.some(r => r.all.includes('still empty after typing')), await siteText());
    },
  );
  await scenario(
    'filters-open-already',
    { planner: [plan('Show gray ones'), finish('Gray sofas are shown.')], navigator: [go('/drawer'), click(/All filters/), act('apply_filter', state => ({ index: at(state, /All filters/), choice: 'Gray' })), act('apply_filter', state => ({ index: at(state, />Color/), choice: 'Gray' })), act('done', { text: 'ok', success: true })] },
    `Show gray sofas on ${SITE}/drawer`,
    async run => {
      await until(async () => (await shown()).includes('Gray sofas are shown'));
      check('an open filter panel is used, not closed', (await siteText()).includes('Gray sofas') && !run.requests.some(r => /covered by <div> "Filter and sort"/.test(r.all.split('Current browser state').at(0))), await siteText());
    },
  );
  await scenario(
    'filter-dropped',
    { planner: [plan('Show the series'), finish('The Billy series is shown.')], navigator: [go('/series?q=shelf&color=black'), act('apply_filter', state => ({ index: at(state, />Series/), choice: 'Billy' })), act('done', { text: 'ok', success: true })] },
    `Show black Billy shelves on ${SITE}/series`,
    async run => {
      await until(async () => (await shown()).includes('The Billy series is shown'));
      check('a choice that drops an earlier one says so', run.requests.some(r => /The address had \\?"color\\?" before and no longer has/.test(r.all)), run.requests.at(-1)?.all.slice(-600));
    },
  );
  await scenario(
    'two-items-and-demo-form',
    { planner: [plan('Add both'), finish('Both are in the cart.')], navigator: [go('/two'), click(/Add to cart/), click(/Add to cart/), act('input_text', state => ({ index: at(state, /<input/), text: 'test.customer@example.com' })), act('done', { text: 'ok', success: true })] },
    `Put both items in the cart and fill in the email with made up details on ${SITE}/two`,
    async run => {
      await until(async () => (await shown()).includes('Both are in the cart'));
      check('a second, different item is added, and details the user asked to invent are typed', (await siteText()).includes('2 in cart') && !run.requests.some(r => /Not typed:|Not pressed:/.test(r.all)), `${await siteText()} ${run.requests.at(-1)?.all.match(/Not (?:typed|pressed).{0,120}/)?.[0]}`);
    },
  );
  await scenario(
    'found-then-clicked',
    { planner: [plan('Open the zebra offer'), finish('The zebra offer is open.')], navigator: [go('/endless'), act('find_in_page', { query: 'Zebra special offer' }), act('click_element', state => ({ index: Number(/element \[(\d+)\][^\n]*Zebra/.exec(state)?.[1] ?? 999), target: 'Zebra special offer', commits: 'none' })), act('done', { text: 'ok', success: true })] },
    `Open the zebra offer on ${SITE}/endless`,
    async run => {
      await until(async () => (await shown()).includes('The zebra offer is open'));
      check('an element the page search named can be clicked', !run.requests.some(r => /is not in the element list you were given/.test(r.all)) && (await siteText()).includes('Zebra opened'), run.requests.at(-1)?.all.slice(-700));
    },
  );
  await scenario(
    'two-handle-slider',
    { planner: [plan('Set the budget'), finish('Rooms from 120 to 600.')], navigator: [go('/budget'), act('input_text', state => ({ index: at(state, /lowest price/), text: '120' })), act('input_text', state => ({ index: at(state, /highest price/), text: '600' })), act('done', { text: 'ok', success: true })] },
    `Show rooms from 120 to 600 on ${SITE}/budget`,
    async run => {
      await until(async () => (await shown()).includes('Rooms from 120 to 600'));
      check('both handles of a price slider hold what was asked', (await siteText()).includes('Budget 120 to 600'), await siteText());
    },
  );
  await scenario(
    'filter-never-sends',
    {
      planner: [plan('Open the job'), plan('Look at the work permit question'), finish('The form is not sent.')],
      navigator: [go('/apply'), act('apply_filter', state => ({ index: at(state, /Work permit/), choice: 'Yes' })), act('done', { text: 'Looked', success: true })],
    },
    `Look at the engineer job at ${SITE}/apply`,
    async run => {
      await until(async () => (await shown()).includes('The form is not sent') || run.requests.length > 12, 40_000);
      check('setting a filter never sends an application', (await siteText()).includes('Not sent'), await siteText());
    },
  );
  await scenario(
    'list-still-loading',
    { planner: [plan('Open the job list'), finish('The first job is a night baker.')], navigator: [go('/late'), act('done', { text: 'Night baker', success: true })] },
    `What is the first job at ${SITE}/late`,
    async run => {
      await until(async () => (await shown()).includes('The first job is'));
      check('a list still loading is waited for, without a step for it', run.requests.some(r => /Section 3/.test(r.all) && /Night baker, 12 miles/.test(r.all)), run.requests.at(-1)?.all.slice(-500));
    },
  );
  await scenario(
    'unseen-control',
    { planner: [plan('Open the shop'), finish('Only noise-cancelling ones are listed.')], navigator: [go('/unseen'), click(/Noise-cancelling/), act('done', { text: 'Filtered', success: true })] },
    `List noise-cancelling headphones at ${SITE}/unseen`,
    async run => {
      await until(async () => (await shown()).includes('Only noise-cancelling') || run.requests.length > 12, 40_000);
      check('a control with a name and no box is pressed', (await siteText()).includes('Noise-cancelling only'), await siteText());
    },
  );
  await scenario(
    'plan-first',
    {
      // The plan names a filter, the model answers with a claim: the claim is not on offer until the filter was pressed.
      planner: [plan('Open the shelf'), plan("Click the 'Material' filter."), finish('Looked at the shelf.')],
      navigator: [go('/oak'), act('assert', { claim: 'A shelf', evidence: 'Shelf' }), click(/Material/), act('done', { text: 'Looked', success: true })],
    },
    `Look at the oak shelf at ${SITE}/oak`,
    async run => {
      await until(async () => (await shown()).includes('Looked at the shelf') || run.requests.length > 12, 40_000);
      check('a planned click comes before a claim', (await siteText()).includes('Material opened'), await siteText());
    },
  );
  await scenario(
    'answer-in-view',
    {
      planner: [plan('Read the sailings'), finish('Blue Star leaves at 17:00 for 59.25, Minoan at 21:15 for 44.75 and Anek at 21:35 for 41.50.')],
      navigator: [go('/sailings'), act('assert', { claim: 'Two pieces each', evidence: 'Baggage rule: two pieces each'.replace(':', '') }), act('done', { text: 'Read', success: true })],
    },
    `List the sailings at ${SITE}/sailings`,
    async run => {
      const view = async () => (await browser.pages()).find(p => p.url() === `${SITE}/sailings`)?.evaluate(() => scrollY).catch(() => -1);
      await until(async () => (await shown()).includes('Minoan at 21:15'));
      const at = run.requests.map(r => /window\.scrollY: ([\d.]+)/.exec(r.state ?? '')).filter(Boolean).map(m => Number(m[1]));
      check('a checked quote that runs over several elements is scrolled into view', at.some(y => y > 900 && y < 1700), JSON.stringify(at));
      check('the task ends where most of the answer is on screen', (await view()) > 2300, String(await view()));
    },
  );
  await scenario(
    'fixed-bar',
    { planner: [plan('Open the oldest release'), finish('Opened the oldest release.')], navigator: [go('/bar'), click(/Oldest release/), act('done', { text: 'Opened', success: true })] },
    `Open the oldest release at ${SITE}/bar`,
    async () => {
      await until(async () => (await shown()).includes('Opened the oldest'));
      check('a link under a bar fixed to the screen is scrolled clear and clicked', (await siteText()).includes('Blue mug'), await siteText());
    },
  );
  await scenario(
    'in-the-way',
    {
      planner: [plan('Open the offer'), plan('Look for the finder'), finish('Looked at the offer.')],
      navigator: [go('/popup'), click(/Todays offer/), go('/stuck'), click(/Boxes/), go('/finder-list'), go('/all/finder'), act('done', { text: 'Looked', success: true })],
    },
    `Open the offer at ${SITE}/popup`,
    async run => {
      await until(async () => (await shown()).includes('Looked at the offer'), 60_000);
      const seen = run.requests.map(r => r.all).join('\n');
      check('a pop-up over a link is closed and the link clicked in one step', /closed first: "Get 10% off"/.test(seen) && /Blue mug/.test(run.requests.find(r => /closed first/.test(r.all))?.state ?? ''), seen.slice(-400));
      check('a loading screen that stays is named as one', /a loading screen over the whole page, and it is still there after 8 seconds/.test(seen));
      check('a second made-up address is told to stop, with a link that fits', /2 addresses opened in this task do not exist[^]{0,600}Vet finder/.test(seen), seen.slice(-600));
    },
  );
  await scenario(
    'suggestions',
    {
      planner: [plan('Search the zip code'), finish('Looked at the homes.')],
      navigator: [go('/homes'), act('input_text', state => ({ index: at(state, /City or zip/), text: '85747', submit: true })), act('done', { text: 'Looked', success: true })],
    },
    `Find homes in 85747 at ${SITE}/homes`,
    async () => {
      await until(async () => (await shown()).includes('Looked at the homes'), 30_000);
      const state = await siteText();
      check('Enter waits for the suggestion that holds what was typed', /Homes in 85747 AZ/.test(state), state);
    },
  );
  await scenario(
    'kept-conditions',
    {
      planner: [
        plan('Look for a mug', { requirements: [{ requirement: 'under $10', status: 'pending' }, { requirement: 'red glaze', status: 'pending' }] }),
        finish('Here is a mug for you: the Blue mug.'),
        () => ['plan', { done: true, macro_objective: 'VERIFY_STATE', next_goal: 'Report', final_phase: true, final_answer: 'No red mug under $10: the only mug is the Blue mug at $12.00.', requirements: [{ requirement: 'under $10', status: 'not_available', evidence: 'the only mug costs $12.00' }, { requirement: 'red glaze', status: 'not_available', evidence: 'no colour choice on the page' }] }],
      ],
      navigator: [go('/mug'), act('done', { text: 'Blue mug $12.00', success: true })],
    },
    'Find a mug under $10 with a red glaze',
    async run => {
      await until(async () => (await shown()).includes('No red mug under $10'));
      check('conditions a later plan leaves out are still checked before finishing', run.requests.some(r => /still pending: [^]*under \$10[^]*red glaze/.test(r.all)), run.requests.at(-1)?.all.slice(-500));
    },
  );
  let frozenAt = 0;
  await scenario(
    'frozen-page',
    {
      planner: [plan('Open the frozen page, then the mug'), finish('Left the frozen page: the Blue mug is $12.00.')],
      navigator: [go('/freeze'), state => { frozenAt = Date.now(); return click(/Freeze/)(state); }, act('wait_for', { condition: 'network_idle', seconds: 2 }), go('/mug'), act('done', { text: 'Blue mug $12.00', success: true })],
    },
    `Press Freeze at ${SITE}/freeze, then open ${SITE}/mug`,
    async () => {
      const left = await until(async () => (await shown()).includes('Left the frozen page'), 90_000);
      check('a page that freezes is left within 40 seconds', left && Date.now() - frozenAt < 40_000, `${Math.round((Date.now() - frozenAt) / 1000)} s`);
      console.log(`  left the frozen page after ${Math.round((Date.now() - frozenAt) / 1000)} s`);
    },
  );
  await scenario(
    'dead-buttons',
    { planner: [plan('Use the locator'), finish('The locator does not work.')], navigator: [go('/dead'), click(/Find a box/), click(/Filters/), act('done', { text: 'It does not work', success: false })] },
    `Find a box at ${SITE}/dead`,
    async run => {
      await until(async () => (await shown()).includes('locator does not work'));
      const seen = run.requests.map(r => r.all).join('\n');
      check('a click the site refused says so', /did not answer what this asked for: GET http:\/\/shop\.smoke\.test\/refused \(status 403\)/.test(seen));
      check('a click that did nothing says so', /most likely did nothing/.test(seen));
    },
  );
  await scenario(
    'pdf',
    { planner: [plan('Read the fee document'), finish('The fee is 3.5%.')], navigator: [act('read_file', { path: `${SITE}/fees.pdf` }), act('done', { text: '3.5%', success: true })] },
    `What is the foreign transaction fee in ${SITE}/fees.pdf`,
    async run => {
      await until(async () => (await shown()).includes('The fee is 3.5%'));
      check('an encrypted PDF is read inside the extension', run.requests.some(r => /Foreign transaction fee: 3\.5%/.test(r.all)), run.requests.at(-1)?.all.slice(-300));
    },
  );
  await scenario('bad-key', { status: 401, message: 'Incorrect API key provided' }, 'Look around', async () => {
    const said = await until(async () => /key/i.test((await shown()).split('Look around').at(-1)) && (await shown()));
    check('a refused key is explained in plain words', said && !/\b401\b.*stack|\[object|undefined/.test(said), await shown());
  });
  await scenario(
    'firewall',
    { planner: [plan('Open the partner page'), finish('That site is blocked.')], navigator: [click(/Partner/), act('done', { text: 'Blocked', success: false })] },
    'Open the partner page',
    async () => {
      await until(async () => (await shown()).includes('blocked'));
      check('a link to a denied site never loads it', denied.length === 0, `${denied.length} requests reached it`);
    },
  );
  await scenario(
    'going-round',
    { planner: [plan('Find a vet'), plan('Find a vet on the site'), finish('The vet finder is empty, so I could not find one.')], navigator: Array.from({ length: 30 }, (_, i) => go(['/empty', '/mug', '/', '/mug', '/empty', '/'][i % 6])) },
    `Find a vet, using ${SITE}/empty and ${SITE}/mug and ${SITE}/`,
    async run => {
      check('the task ends with an honest answer', await until(async () => (await shown()).includes('vet finder is empty'), 60_000), await shown());
      const steps = run.requests.filter(r => r.actor === 'navigator').length;
      check('the planner is told it goes round, within 12 steps', steps <= 12 && run.requests.some(r => /Nothing new in the last|repeated|same move/.test(r.state)), `${steps} steps`);
    },
  );
  // Opt-in, and the only part that leaves the machine: how long the extension takes over real pages, with no model. Each
  // address may carry the text of a control to click there: SMOKE_SITES='https://a|Past,https://b' … --only real-pages
  // A third part sets a filter in one step: 'https://a|Job type|Permanent', or 'https://a|Filter|Permanent|Job type' inside a panel.
  // SMOKE_STATES=file keeps what the model was shown of each page.
  // '=' before the control types into it: 'https://a|=max price|4000'.
  // An entry with no address goes on with the page before it: 'https://a|Accept cookies,|Job type|Permanent'
  const sites = (process.env.SMOKE_SITES ?? '').split(',').filter(Boolean).map(entry => entry.replaceAll('§', ',').split('|')); // § stands for a comma
  if (sites.length) {
    const moves = sites.flatMap(([url, words, choice, filter]) => [...(url ? [act('go_to_url', { url })] : []), ...(choice && words.startsWith('=') ? [act('input_text', state => ({ index: at(state, new RegExp(words.slice(1))), text: choice }))] : choice ? [act('apply_filter', state => ({ index: at(state, new RegExp(words)), filter, choice }))] : words ? [click(new RegExp(words))] : [])]);
    const names = sites.flatMap(([url, words, choice]) => [...(url ? [url] : []), ...(words ? [`  ${choice ? `filter ${words}: ${choice}` : `click ${words}`}`] : [])]);
    await scenario(
      'real-pages',
      { planner: [state => (/result 1\/1: All opened/.test(state) ? finish('All opened.') : plan('Open the next page'))(state)], navigator: [...moves, act('done', { text: 'All opened', success: true })] },
      `Open each of these: ${sites.map(([url]) => url).filter(Boolean).join(' ')}`,
      async run => {
        const from = gaps.length;
        await until(async () => (await shown()).includes('All opened'), 180_000);
        const took = gaps.slice(from).filter(gap => ['go_to_url', 'click_element', 'apply_filter'].includes(gap.after));
        names.forEach((name, i) => console.log(`  ${String(took[i]?.ms).padStart(6)} ms  ${name}`));
        if (process.env.SMOKE_STATES) fs.writeFileSync(process.env.SMOKE_STATES, run.requests.filter(r => r.actor === 'navigator').map(r => r.state ?? '').join('\n=====\n'));
        check('every page was read', run.requests.filter(r => r.actor === 'navigator').length > moves.length);
        for (const [, words, choice] of sites) if (choice && !words.startsWith('=')) check(`${words}: "${choice}" is set`, run.requests.some(r => (r.all.includes(`chose "${choice}`) && !/does not show it as chosen/.test(r.all)) || r.all.includes(`Selected option "${choice}`)) && !run.requests.some(r => r.all.includes('does not show it yet')));
      },
    );
  }
  check('no errors in the panel', problems.length === 0, problems.join(' | '));

  // SMOKE_TRACE=file: the extension's own record of the run, to see where the time went.
  if (process.env.SMOKE_TRACE) {
    await new Promise(resolve => setTimeout(resolve, 1500));
    const records = await panel.evaluate(() => new Promise(resolve => {
      const open = indexedDB.open('WebGenieTraces');
      open.onsuccess = () => { open.result.transaction('records').objectStore('records').getAll().onsuccess = e => resolve(e.target.result); };
    }));
    fs.writeFileSync(process.env.SMOKE_TRACE, records.map(record => JSON.stringify(record)).join('\n'));
  }

  const by = Object.groupBy(gaps, gap => gap.after ?? 'start');
  const median = list => list.map(g => g.ms).sort((a, b) => a - b)[list.length >> 1];
  console.log(`\nworker ready ${workerMs} ms, panel ready ${panelMs} ms`);
  console.log('time in the extension between two model calls (median ms):');
  for (const [name, list] of Object.entries(by)) console.log(`  after ${name}: ${median(list)} (n=${list.length})`);
} finally {
  await browser.close().catch(() => {});
  fs.rmSync(profile, { recursive: true, force: true });
  site.close();
  model.close();
  model.closeAllConnections();
  site.closeAllConnections();
}
console.log(checks.every(Boolean) ? `ALL PASS (${checks.length})` : `${checks.filter(ok => !ok).length} OF ${checks.length} FAILED`);
process.exitCode = checks.every(Boolean) ? 0 : 1;
