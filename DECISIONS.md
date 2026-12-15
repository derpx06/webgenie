# Decisions

Every decision that changed the shape of the work, with the reasoning and what was
rejected. Written as the work happened, newest last.

## D1 — Everything ships inside the extension; the model is the only outside dependency

**Date:** 2026-09-18
**Decision:** The product is the Chrome extension. At runtime it talks to the model
provider and to the sites it browses, and to nothing else. No server, no cloud worker, no
Python package, no telemetry collector, no third-party search or scraping API.

**Why:** The user set this constraint directly ("everything should be in the extension
only", "nothing from outside except the model"). It is also the honest shape for this
product: the agent's power comes from driving a real browser the user is already signed
into, and every external hop would move their session data off their machine.

**Rejected:**
- *A Python SDK on Playwright*, which the task spec asked for. It would re-implement
  perception, validation, safety gates, memory and prompts that three benchmark rounds
  have already shaped, and would start from a measured 0% where the current agent is at
  55%.
- *A REST/websocket control plane*. Useful for multi-tenant serving, but it is a network
  service, and the port API the extension already exposes covers programmatic driving.
- *Routing the benchmark through a US VPN or a US cloud browser* to recover the ~18% of
  tasks that geo-block this network. It is outside infrastructure, and the blocked tasks
  can be reported honestly instead.

**Consequences:** §7 of the spec is delivered as an in-extension TypeScript API plus the
existing local Node harness; §8's dashboard becomes an extension page reading the trace
store directly; research search is browser-driven rather than an API; PDF export uses
Chrome's own `Page.printToPDF`; `data_analysis` is deterministic TypeScript rather than
pandas. Recorded in the plan's interpretation table.

## D2 — The Node harness in `chrome-extension/e2e/` stays, as developer tooling

**Date:** 2026-09-18
**Decision:** Keep the puppeteer-based harness (`e2e/run.mjs`, `e2e/mind2web/*`) and keep
investing in it, but treat it as local evaluation tooling rather than part of the shipped
product.

**Why:** It is the only way to run 300 live tasks reproducibly, it already carries the
outcome classification, judging, analysis and archiving that the evaluation phase needs,
and it never runs on a user's machine in production. D1 constrains the product, not the
test bench.

**Rejected:** *Moving evaluation inside the extension.* It would make every benchmark run
depend on a human clicking, and would put benchmark-only code in the shipped bundle.

## D3 — Both agent families share one tool layer

**Date:** 2026-09-18
**Decision:** The research agent is a second loop and prompt set over the same perception
and tool layer as the browser agent, not a separate codebase.

**Why:** Research is browsing plus bookkeeping: the expensive parts (main-content reading,
typed extraction, stable refs, caching, token discipline) are exactly the same, and a
shared layer means one place to fix a bug and one place to measure a token saving. The
mode (`quick`/`standard`/`deep`) is a parameter for the same reason.

**Rejected:** *A standalone research pipeline.* Faster to write in isolation, but it would
fork the perception code and double the maintenance and the evaluation surface.

## D4 — Accuracy and task performance outrank token efficiency

**Date:** 2026-09-18
**Decision:** Every efficiency change must be shown accuracy-neutral or better on the gate
set before it ships. The ≥60% token target is a target for reaching the *same or a better*
result more cheaply, never a licence to remove context the agent needs, skip a verification
step, or answer with less evidence.

**Why:** The user set the priority order explicitly while the token work was running. It is
also the right engineering order for this project: the benchmark exists to prove capability,
and a cheaper agent that solves fewer tasks is a worse agent, not a better one.

**Consequences:**
- The Phase C gate is now two-sided: tokens per successful task must fall **and** judged
  success must not fall. A token win with a success drop is reverted, not argued.
- Cuts that cannot be proven neutral stay behind a gate run. The planner's private copy of
  the element list (29,825 tokens a task) is the current example: plausibly wasteful,
  plausibly load-bearing for planning, so it is an experiment rather than a change.
- Where a trade-off is genuinely unavoidable, it goes to the user with both numbers rather
  than being settled quietly in favour of the cheaper side.

**Rejected:** *Shipping the measured cuts and checking the score afterwards.* Faster, but it
is how a silent regression gets baked in — this project has already had two harness bugs
misread as agent regressions.

## D6 — Personal memory from the user's own words; sending is the user's yes

**Date:** 2026-12-05
**Decision:** WebGenie keeps short facts about the user across chats (on by default, learned silently, each visible and
deletable in Settings, with a "Remembered · Undo" line under the answer). A fact is stored only when its words come from
the user's own messages, never from page content, and never when it is a secret (password, code, card, bank or ID number).
Separately, sending a message or email to someone is a system-gated commit: only an explicit yes sends.

**Rejected:** a fact store fed from pages (a page could plant "memories"); asking before every memory (noise the user
declined); letting a request that names "send" authorise it (a live run sent mail on "format the email").

**Consequences:** `agent/memory/global/personal.ts` (`rejectFact` is the trust boundary), the `remember` tool and a page-blind
end-of-task extraction; `COMMIT_LABEL` includes send wording, and `asksToConfirmFirst` overrides the named-by-user shortcut.

## D5 — The harness is model- and provider-agnostic

**Date:** 2026-09-19
**Decision:** Every harness change must work with any model and provider the extension
supports (OpenAI, Anthropic, Gemini API, Vertex, Ollama and the others in
`llmProviders.ts`). Gemini on Vertex is the provider the live benchmark uses, not a design
target.

**Why:** The user set this directly. Users run the agent on the model they choose; a harness
tuned to one provider's quirks would score on the benchmark and fail them.

**Consequences:**
- Provider-specific behaviour (implicit-cache minimums, quota semantics, cache APIs, thinking
  controls, computer-use action sets) lives behind `llmCapabilities.ts` and
  `helper.ts::createChatModel`, never in the loop, prompts or tools.
- Rate limiting, caching, timeouts and retries are driven by capabilities and by what the
  provider reports at runtime (retry hints, rate-limit headers, cache usage), not by
  hard-coded Vertex numbers.
- The planner-cache fix in `reports/TOKEN_BUDGET.md` becomes a capability ("explicit prefix
  cache") with Gemini's `cachedContents` as one implementation and Anthropic's
  `cache_control` as another; providers with automatic caching need only a stable prefix.
- Vision and coordinate grounding are optional, gated by a model capability, with a
  text-only path that always works.
- Measurements from Vertex runs are labelled as such; a claim about "the provider" names
  which one.

**Rejected:** *Optimising for Vertex now and generalising later.* The provider assumptions
would spread into prompts and control flow, where they are expensive to remove.
