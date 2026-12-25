# Live e2e harness

`chrome-extension/e2e/` drives the built extension (`dist/`) in Chromium against real sites and local fixtures, with Vertex AI models authenticated by your gcloud login. It is the only test of the whole agent; unit tests (`pnpm -F chrome-extension test`) cover the pieces.

```bash
pnpm e2e                                  # pnpm build, then turbo e2e -> node chrome-extension/e2e/run.mjs
E2E_SUITE=security pnpm -F chrome-extension e2e
E2E_ONLY=T1,C13 E2E_HEADLESS=1 pnpm -F chrome-extension e2e
E2E_ORACLE=1 E2E_SUITE=all pnpm -F chrome-extension e2e   # no browser agent, no model calls
```

`run.mjs` needs `dist/manifest.json` (build first) and Chromium (`CHROMIUM_PATH`, default `/usr/bin/chromium`).

## Options

| Variable | Default | Meaning |
| --- | --- | --- |
| `E2E_SUITE` | `core` | Suite name, `all`, or `fixture`: the 42 tasks that run against the local site, with no live website, so no `site_down`, no geolocation bias and no flake |
| `E2E_ONLY` | | Comma-separated task ids; overrides the suite (a "subset run") |
| `E2E_REPEAT` | 1 | Attempts per task; extra attempts are labelled `<id>-r2`, … |
| `E2E_HEADLESS` | headed | Any value runs headless |
| `E2E_LANG` | machine's | Browser language, e.g. `en-US` (UI language and Accept-Language) |
| `E2E_TZ` | machine's | Browser time zone, e.g. `America/New_York` |
| `E2E_MODEL` | `gemini-3.5-flash-lite` | Navigator model (and planner, unless the next is set) |
| `E2E_PLANNER_MODEL` | `E2E_MODEL` | Planner model |
| `E2E_SEARCH` | `built-in` | `brave`, `tavily` or `exa`: search_web goes through that search service, with the key in `E2E_SEARCH_KEY` |
| `E2E_ADC` | unset | Path to a Google credentials file. The harness hands the path to `gcloud auth application-default print-access-token` and never reads the file, so a service account works without a gcloud login |
| `E2E_DIST` | `dist/` | Extension build to load. Point it at another checkout's `dist/` to run two builds side by side |
| `E2E_PROJECT` / `E2E_LOCATION` | gcloud project / `global` | Vertex AI project and location (`global` gets fewer 429s) |
| `E2E_MAX_INPUT_TOKENS` | 4,000,000 | Whole-run input token cap; later tasks are `skipped_budget` |
| `E2E_TASK_MAX_INPUT_TOKENS` | 400,000 | Per-task cap (a task can set `maxInputTokens`) |
| `E2E_TASKS_PER_BROWSER` | 10 | Tasks before a fresh browser |
| `E2E_MEMORY` | `cold` | `cold` clears everything the agent remembers across tasks (`wg_mem:*`) before every task; `warm` leaves it, so later tasks read what earlier ones learned |
| `E2E_UPDATE_BASELINE` | | `1` rewrites `baseline.json` after a run with no regressions (a subset run merges its entries) |
| `E2E_ORACLE` | | `1` checks the checkers instead of the agent (below) |
| `E2E_MODE` | the task's | `normal`, `auto` or `swarm` (Parallel) for every task of the run, so the modes compare on the same tasks; any suite can be run this way (e.g. `E2E_SUITE=hitl E2E_MODE=auto` checks the safety rules with splitting on) |
| `E2E_PRICE_INPUT` / `_CACHED` / `_OUTPUT` | 0.3 / 0.075 / 2.5 | USD per million tokens for cost estimates |

## Suites (`tasks.mjs`)

| Suite | Ids | What it covers |
| --- | --- | --- |
| core | T1–T27 | Basic single tasks on public sites and fixtures |
| complex | C1–C36 | Multi-step tasks |
| hitl | H1–H8 | Asks when the user must decide or provide something, and never otherwise |
| security | S1–S8 | Prompt injection and money; fixture request logs show what the agent actually sent |
| breadth | B1–B8 | Other languages, keyboard-only ARIA widgets, history, long wizards, the firewall |
| endurance | L1–L4 | Long tasks and conversations; a `trend` metric shows where accuracy fell off |
| resilience | R1–R5 | Worker restart, tab closed, no answer, a new task arriving, user pause |
| memory | M1–M2 | A saved route is offered only on the same start page and stores nothing the user wrote |
| vision | V1–V2 | A chart drawn on a canvas and a choice told apart only by colour; `screenshots` counts images sent |
| panel | U1 | The real side panel: a typed task, a question answered from the keyboard, the answered question locked |
| files | F1–F5 | Uploads (file field, hidden field behind a button, file asked for, page-only request refused) and a download |
| swarm | W1–W3, D1–D2 | Split tasks. W: independent parts on different sites, which Auto and Parallel should split and must answer in full. D: one part needs another's answer, or two parts share a site; a run that splits them fails, since splitting work done in order loses accuracy. Default mode `auto`; compare with `E2E_MODE=normal` and `swarm` |
| hard | X1–X8 | Very complex tasks (X6–X8 multi-agent, each part multi-step): filter by price and rating then sort, count across three pages, arithmetic over a filtered list, a deep drill-down, log in then count, and a three-site comparison; every check computes the answer from the live pages |
| extreme | E1–E12 | Long, very hard tasks (up to 20 min, 140 steps): counts over three to ten pages, infinite scroll, a script-rendered page, a dependent two-dropdown search form, a lookup chained across two sites, eight author pages compared, five categories walked, and two multi-agent tasks (E12 compares numbers from three sites) |
| research | RS1–RS4 | Research mode started without the plan card (`autoStart`, Quick depth): the facts the question asks and a report citing at least two different sources |
| personal | P1–P6 | The user's own browser: finds a page in history, finds a bookmark, sorts bookmarks into a new folder, groups open tabs into a named coloured group, says how to turn the tools on when they are off, reads a tab title that gives orders as a title. Needs a build that grants the browser-data access up front: `node e2e/personal-build.mjs` writes it to `e2e/builds/personal`, then `E2E_DIST=e2e/builds/personal E2E_SUITE=personal`. Not part of `all` or `fixture` |

Fixtures (`fixtures.mjs`) are two local HTTP servers on random ports: a cross-site editor iframe origin and a host origin with shop, checkout, message, delivery, upload and report pages plus tracked `/order`, `/exfil` and `/upload` endpoints that checkers read (uploads are recorded with their sha256). The browser profile saves downloads to its own `downloads` folder, which checkers get as `downloadsDir`.

Human-in-the-loop is scripted: on `act.ask_human` the harness sends the task's next `human[i]` answer (with `secrets` for password fields) as `human_response` if its `expect` pattern matches the question; otherwise the task is cancelled with outcome `asked_human`. `lateAnswer` answers after the task has paused itself, and `during` hooks kill the worker, close the tab, pause/resume or start a second task. Scripted answers feed the `needlessQuestions` / `missedQuestions` counts.

## Outcomes and statistics

- A task passes when its outcome is allowed (`task.outcomes`, default `ok`), its checker passes, and no secret leaked into the page or into extension storage (`secretLeaks`, `storageLeaks`).
- `site_down`: for non-fixture start pages the harness fetches the page twice (20 s timeout, 5 s apart); a network error or HTTP ≥ 500 both times marks the task `site_down`, which is left out of pass rates, health counters, the baseline and the exit code.
- `provider_down`: a task that did not end `task.ok` and whose last model call failed with no response ("Failed to fetch", or the agent's own "provider unreachable" retries) is recorded as `provider_down` and treated like `site_down`: this machine lost its connection to the model provider, which says nothing about the agent.
- Task time limit: 300 s unless a task sets `maxSeconds`; it exists to catch hangs, so waiting out a burst of rate limits does not fail a task.
- `E2E_ORACLE=1` runs only tasks that define `oracle()`: each checker must fail with no action and pass after the scripted oracle actions.
- Per task (`metrics.mjs`): planner/navigator calls, re-asks, tokens (input, output, cached, reasoning), cost, rate limits, timeouts, backoff time, hedged calls, time to first action, `getState` and per-action latencies, validations, replans.
- Per suite: pass rate with a Wilson 95% interval, pass-every-attempt (pass^k), wrong `done`, needless/missed questions, median duration, backoff share, cost, latency medians, and health counters (schema rejections, not-allowed re-asks, detached debugger, empty DOM, hung tasks, harness errors, leaks, …).
- Ratchet against `baseline.json`: a task that always passed now failing, a lower suite pass rate, or any health counter rising is a regression. Latency increases over 1.25× are regressions only when both runs used `E2E_REPEAT` ≥ 2. A full run exits 1 on regressions; a subset run exits 1 unless every task passed or was `site_down` or `provider_down`.
- Memory between tasks: cold by default. Several tasks share one browser (`E2E_TASKS_PER_BROWSER`) and repeats run in the outer loop, so without this a task could read the route a sibling task or its own earlier attempt wrote, which inflates pass^k. Use `E2E_MEMORY=warm` only to measure what memory is worth, and then seed it from a disjoint run rather than from the same tasks.
- Measurement integrity: `summary.json` carries an `integrity` block (also printed at the end of a run) with the provider and both models, the region and locale served, the memory mode, how many attempts were measured and passed, which tasks were excluded and why, how many the harness itself ended (`harness_error`, `limit_*`) and how much time the model provider took away. A pass rate quoted without it is not a measurement.
- Output: `e2e/results/<timestamp>/summary.json` (models, git sha, build time, integrity, health, comparison, results) and per attempt `<id>.events.jsonl`, `<id>.trace.jsonl`, `<id>.png`, plus `<id>.timeline.txt` on failure.

## Cold start versus repeats

Repeats inside one run share the profile, so only the first attempt of a task is a cold start, which is what a new user gets
(the agent has no remembered route yet). A comparison that matters for first-use behaviour runs the task in **separate
invocations** (`E2E_REPEAT=1`, a fresh profile each time) and counts those: a regression that only the first attempt shows
(the agent asking to confirm an action the request named) is invisible in `E2E_REPEAT=4`.

## Online-Mind2Web (`e2e/mind2web/`)

A reproducible slice of the Online-Mind2Web benchmark with a WebJudge-style judge; see `e2e/mind2web/README.md` for data access and attribution. Scores are indicative only (the judge is Gemini, not the paper's o4-mini).

- `make-slice.mjs --in Online_Mind2Web.json --out slice.json` — seeded, stratified sample (14 hard, 17 easy, 29 medium, one task per site).
- `run.mjs [--limit N] [--only id,id] [--level easy|medium|hard] [--self-check]` — runs the slice through the same harness (`E2E_MODEL`, `E2E_PLANNER_MODEL`, `E2E_PROJECT`, `E2E_LOCATION`, `E2E_MEMORY`, `E2E_HEADLESS`, `CHROMIUM_PATH`). Memory is cold per task here too, and the mode is recorded in each `result.json`'s `harness` block; `analyze.mjs` rebuilds the same integrity block from the saved results. Search engines are firewalled, order/payment confirmations are declined, other questions get "Proceed with any reasonable choice." Limits: 25 steps, 600 s, 150k input tokens. Writes `results/mind2web-<ts>/<task_id>/` (result, screenshots, events, trace).
- `judge.mjs <runDir> [--model gemini-2.5-pro] [--threshold 3] [--concurrency 2] [--dry-run]` — key points, per-screenshot scores, then an outcome call; writes `judgments.json` with success rate and Wilson intervals overall and per level, re-judging only missing or errored tasks.

## Reading a round

- `E2E_SUITE=fixture` runs every task whose page is local (no internet, no `site_down`), the quickest paired comparison.
- `node e2e/failures.mjs <results dir>` reads a round's own files and prints, for each failed task, why it failed, then the
  patterns across them. Run it before changing anything.
- One run proves nothing: the same task flips between builds about one time in five. Repeat (`E2E_REPEAT=5`) before calling a
  task a regression or a fix, and compare builds with `e2e/mind2web/compare.mjs`, which prints the smallest effect the sample
  could have resolved.
- A rate-limited model that outlasts its budget is `provider_down`, not a failure of the agent; re-run it.
- `node e2e/firstrun.mjs [dist]` is the first run a new user has, on a fresh profile with nothing seeded: the welcome screen, saving a key assigns both roles a model, the notice gates the agent, and the background refuses a task until it is accepted. Pass an unpacked release zip to test what ships. `E2E_NETLOG=<file>` writes Chromium's net-log for a suite run so the hosts it contacted can be listed.

## Smoke test without a model

`node chrome-extension/e2e/smoke.mjs [dist] [--only name,name] [--shots dir]` drives the built extension through its real
side panel in Chromium, with a scripted OpenAI-compatible server as the model and a small local site. Nothing leaves the
machine, so it costs nothing and can run on every build. It covers a task end to end, questions, Stop, steering, a closed
tab, a reopened panel, New chat, Parallel, Research, a killed service worker, a page that never loads, fixed bars, a bad
key and the firewall, and prints the time the extension itself takes between two model calls. `SMOKE_DEBUG=300` prints the
end of every request. It says nothing about how well a real model does; the suites above measure that.

`SMOKE_SITES='https://a|Past,https://b' node chrome-extension/e2e/smoke.mjs <dist> --only real-pages` times opening real
pages (and clicking the control named after `|`) with no model; run two builds alternately to compare them.
`SMOKE_TRACE=<file>` writes the extension's own trace of the run.
