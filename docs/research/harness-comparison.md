# How WebGenie compares with other web-agent harnesses

Checked 2026-11-29. Sources: READMEs, shallow clones of the repositories and the vendors' computer-use docs. Reading was
selective, so every "lacks" below is a lead to confirm in WebGenie's code before building. Nothing here was run.

Compared: browser-use (tag 0.13.14, the last release with the Agent/Tools loop; main is now a REPL harness), Nanobrowser (main),
Stagehand (extension, protocol and SDK shells only), Skyvern, Magentic-UI (the newer "omniagent" layout), Anthropic's and OpenAI's
computer-use guidance.

## Benchmarks and how to report
- Pick **Online-Mind2Web**: live sites, public WebJudge, and `e2e/mind2web/` already runs it.
- Report: success with a Wilson 95% interval, results by difficulty, median and p90 steps, time, tokens and cost per task
  (from `kind: 'llm'` traces, failed calls included), model and reasoning setting, repeat count, and safe hand-backs counted
  separately from failures. Publish the task IDs; do not drop tasks; count unreachable sites as `site_down` and also as failures
  in a second figure.
- Compare with another harness only on the same model, judge, slice and day. Leaderboard rows are mostly self-reported with their
  own judges (one agent scored 78.7% under its own judge and 64.7% under WebJudge).
- Last measured here: 53.8% on build 2137fa6 (old build). Not re-run by request.

## Where WebGenie is ahead
Planner-gated completion (requirements, stale-evidence, unread-absence checks, goal-repeat limit); observation fingerprints and
settling; checkpointed pause/resume; route-only memory; commit gating and page-blind intent checks; hedged calls and the
tool-validation re-ask loop; client-side only; provider-agnostic; e2e suites with intervals.

## Candidate improvements (ordered; each needs an A/B before it stays)
| # | Idea | Seen in | WebGenie file |
| - | ---- | ------- | ------------- |
| 1 | Deterministic pre-action check on destination origin and sink, before the model-based intent checks; ship in log-only mode first | Skyvern `browser_action_policy.py` | `validation/service.ts` |
| 2 | Bind each commit approval to the page fingerprint; reject if the page changed | Skyvern `browser_effect_approval.py` | `validation/observation.ts`, navigator gate |
| 3 | Domain rules at the network layer (redirects, subresources, pop-ups) | Stagehand `domainPolicyDnr.ts`, Nanobrowser `navigation-guard.ts` | `browser/context.ts` |
| 4 | Bind `{{secret_N}}` to the origin it was given for | Skyvern, browser-use | navigator substitution |
| 5 | Final done-only call on max steps, max failures or rate-limit pause ("salvage") | browser-use, Nanobrowser | `executor.ts` |
| 6 | Overflow ladder: stub tool results, then compact, then compact again; summary labelled "may be wrong", user messages kept verbatim | Nanobrowser `loop.ts`, `compaction.ts` | `agents/base.ts`, `context-builder.ts` |
| 7 | Effect receipts: dispatched / page reacted / expected state reached, reported separately | Nanobrowser `evidence.ts` | `validation/observation.ts` |
| 8 | One bounded re-read and retry when an action fails | Stagehand `actService.ts` | navigator action wrapper |
| 9 | Fallback model on auth, billing, rate-limit and 5xx errors | browser-use | `agent/helper.ts`, `agents/base.ts` |
| 10 | Per-site Allow / Ask / Block and an "approve for this session" reply | Nanobrowser, Magentic-UI | options, `human_response` |
| 11 | Per-session nonce on the untrusted-content wrapper | Nanobrowser `text.ts` | `agent/messages/utils.ts` |
| 12 | Replay of saved routes with a per-step check and agent fallback (highest risk) | Stagehand, Skyvern | `memory-store.ts` |

## Vendor safety guidance
Followed: confirmations for consequential actions, page text treated as untrusted, secrets kept from the model, URL firewall,
cancel and pause, step and rate budgets, verification of page state. Not followed or partly: sandbox or isolated profile (not
possible in an extension; recommend a separate profile), network-level domain rules, scanning returned images for injected
instructions.

## Not read
Stagehand's core engine, Skyvern's planner and scraper, Magentic-UI's co-planning, browser-use `llm/` and `dom/service.py`,
Nanobrowser `llm/` and tests, Anthropic docs past character 100000, all evals.
