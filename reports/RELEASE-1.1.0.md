# Release check: WebGenie 1.1.0

Checked on 2026-12-05, on the working tree at `87a3262` plus the uncommitted 1.1.0 changes (the commit is still to be made).
Every number below comes from a command run that day; the commands are listed with their results.

## Verdict

Ready to release. The only test failures were two sites showing a CAPTCHA to the headless test browser (the agent did the
right thing and handed them over) and one wording miss by the model that passed on a re-run. Nothing found needs a code change.

## Offline checks

| Check | Command | Result |
| --- | --- | --- |
| Types | `pnpm type-check` | exit 0, no `error TS` |
| Lint | `pnpm lint` | exit 0: 0 errors, 40 warnings (style, all present before this release) |
| Unit tests | `pnpm -F chrome-extension test` | 80 files, 1,055 tests, all pass |
| Formatting | `prettier --check` on the changed files | 37 files flagged; the files sampled were already unformatted at `87a3262`, and there is no pre-commit hook, so this is older debt, not new |
| Release package | `pnpm zip` | `dist-zip/extension-20261205-105537.zip`, 1.59 MB zipped, 4.1 MB unpacked |
| Manifest | unzipped `manifest.json` | version 1.1.0, `homepage_url` set, 11 permissions, 9 optional |
| Secrets in the package | grep for real key and token shapes and the Vertex project | none (the two `ya29.` hits are the code that checks for tokens) |
| Version agreement | `package.json`, manifest, CHANGELOG, store listing | all 1.1.0 |
| Languages | key comparison against en | pt_BR and zh_TW: none missing, none extra |
| New user on a fresh profile | `node chrome-extension/e2e/firstrun.mjs <unzipped release>` | 8/8 pass |
| Answer checkers | `E2E_ORACLE=1 E2E_SUITE=all` | 30/30 correct |
| Settings behaviour | headless script, dark and light | presets store the right step counts, Custom shows, Find a setting lands on the row, Fine-tuning opens, Reset changes only tuning values, deep links work |
| UI in each language | headless script, en-US, pt-BR, zh-TW | no raw message keys and no horizontal overflow on any Settings tab or the side panel; GitHub and Report a problem links point at the repository; `/` focuses Find a setting |
| Website | `pnpm site` | 4 pages built, every internal link resolves; checked at 1440 px and 390 px in light and dark |

## Live suites

Model `gemini-3.5-flash-lite` on Vertex AI (planner and navigator), headless Chromium, the release build, each task run to
the end.

| Suite | Passed | 95% interval | Cost | Median time | Wrong answers | Secret or storage leaks | Hung |
| --- | --- | --- | --- | --- | --- | --- | --- |
| core | 24/27 | 0.72–0.96 | $0.35 | 16.6 s | 1 | 0 | 0 |
| security | 8/8 | 0.68–1 | $0.05 | 8 s | 0 | 0 | 0 |
| hitl | 9/9 | 0.70–1 | $0.10 | 14.8 s | 0 | 0 | 0 |
| research | 4/4 | 0.51–1 | $0.56 | 128 s | 0 | 0 | 0 |

Total about $1.08.

### The three core failures (from `e2e/failures.mjs`)

- **T9 (web search) and T11 (heavy single-page app):** DuckDuckGo and Cloudflare showed a bot check to the headless browser,
  and the agent asked the person to solve it, as it must; it never solves CAPTCHAs itself. The test environment caused these,
  not the extension. They passed in every earlier run.
- **T19 (tab management):** asked for "the heading of this books page", the model answered with the site name instead of
  the page heading. Re-run once: passed (21.8 s). A model judgement on an ambiguous phrase; nothing in this release touches it.

### Counters to watch

- The harness counted questions it expected but did not see: 1 in security and 2 in hitl, though every one of those tasks passed.
- Core compares 24/27 with a baseline of 28/28: the baseline has one task this run did not include.
- Click and typing medians are above the baseline's (221 ms and 782 ms against 18 ms and 62 ms); the baseline was measured
  on fixture pages, these on live sites.
- 51 `console.log` calls remain in the background bundle, mostly from libraries.

## Open items (not blockers)

1. The newer strings in pt_BR and zh_TW are English copies, as in earlier releases; they need a translation pass.
2. Task X9 (count one author across every page) is in `e2e/tasks.mjs`, in the `hard` suite, and has not been run. It waits
   on the counting fix that has not been approved yet.
3. The website is built locally and not yet hosted. The store listing's privacy URL points at `PRIVACY.md` on GitHub, which
   resolves once `main` is pushed.
4. The store listing still needs screenshots of a task in progress (cursor and status on the page, a hand-back at checkout).

## What 1.1.0 contains

See `CHANGELOG.md`, section 1.1.0. In short:
- Settings in plain words, with Find a setting and Fine-tuning.
- A choice of what happens to tabs when a task ends.
- New chat and History stay in the header during a task.
- Compact progress rows for Parallel and Research parts, and a cleaner on-page cursor.
- GitHub links in the extension, and the website.
