# WebGenie

<div align="center">
    <img src="chrome-extension/public/icon-128.png" alt="WebGenie icon" width="128" style="margin-top: 8px; margin-bottom: 12px;">
</div>

> **The Open-Source AI Web Automation Extension** — an LLM browser agent that runs entirely inside your browser.

<div align="center">

[![License](https://img.shields.io/badge/License-Apache%202.0-blue.svg)](LICENSE)
[![Chrome Extension](https://img.shields.io/badge/Platform-Chrome%20%7C%20Edge-informational?logo=google-chrome)](https://chrome.google.com)
[![TypeScript](https://img.shields.io/badge/Language-TypeScript-informational?logo=typescript)](https://www.typescriptlang.org/)
[![React](https://img.shields.io/badge/UI-React%2018-informational?logo=react)](https://react.dev)
[![Ask DeepWiki](https://deepwiki.com/badge.svg)](https://deepwiki.com/derpx06/webgenie)

</div>

---

<div align="center">

[![Watch the WebGenie launch film](website/public/assets/launch.webp)](https://webgenie.derpx06.com/assets/launch.mp4)

**[Watch the launch film](https://webgenie.derpx06.com/assets/launch.mp4)** (72 seconds, with sound; music: “Discovery” by [Scott Buckley](https://www.scottbuckley.com.au), CC BY 4.0) · **[Add to Chrome](https://chromewebstore.google.com/detail/mhagfkijiejnlldapgagkmlgchcpdkki)** · **[Website](https://webgenie.derpx06.com)**

</div>

An earlier demo:

https://github.com/user-attachments/assets/f2a8e7eb-eeee-4b39-abce-5368a4facd80

---

## Vision

WebGenie is an open-source, local alternative to cloud-based web automation agents. The agent loop runs inside a standard Chrome extension, so your browsing session never goes through a remote server — only the prompts you send to the model provider you configure.

> [!NOTE]
> WebGenie is built on Chrome Manifest V3 and has no backend. It talks directly to your configured AI endpoints.

---

## How it works

### Planner and navigator
* **Planner** — decides the plan, replans when the navigator reports completion, hits an error, stalls or stops making validated progress, and makes the final call on whether the task is done.
* **Navigator** — reads the page and acts through tools: click, type (optionally pressing Enter), keys, scroll, hover, drag, dropdowns, dialogs, tabs, back/forward, waiting for text, reading the full page text, saving findings, and asking you.
* **Verification** — every page-changing action is checked by comparing the page before and after it; a `done` is checked against what was actually read on the page. There is no separate validator model.

### Perception
The agent reads the page's accessibility tree over the Chrome DevTools Protocol (`chrome.debugger`), across frames, and acts with real input events. No script is injected to read the page.

### Asking you, not guessing
* **Orders, payments, accounts and card details are yours.** WebGenie takes a task to the decision (the right items in the cart, the options and address chosen, the checkout open) and hands the browser back. It does not place orders, make payments, open accounts or type card, CVC or bank details, even ones you give it. Subscriptions and other account changes are still asked about first, in words WebGenie writes rather than the page; a "no" is respected for the rest of the task.
* **Passwords** you type into its questions are never shown to the model; they are filled in only into a password field on the site where you gave them.
* **Personal data and addresses** — before sending an email address or number from your task to a site, or opening a link that came from page text rather than from you, a separate check that sees only your messages confirms you asked for it.
* **Prompt injection** — page text is wrapped as untrusted content, with look-alike delimiters defanged.
* **Domain firewall** — an allow/deny list checked on every navigation.

### Interruptions
While a task runs you can steer it: type in the composer and send, and the note joins the conversation as an update to the same task, so the next step plans with it and the progress so far is kept (a message after the task ends starts a new one). The on-page cursor shows each action at the exact point the click is sent to, with a gradient frame around the window and a status pill, and it stops moving for people who ask for reduced motion.

Tasks are checkpointed every step. Closing the side panel or the tab, an unanswered question, or a provider rate limit pauses the task instead of failing it; reopen the panel to resume or discard it, or answer a pending question late.

### Memory
After a successful task WebGenie remembers the *route* it took (pages and the kinds of elements used — never what you typed), keyed by the start page, and offers it as a hint the next time a task starts there.

It also remembers what you tell it about yourself (your city, sizes, preferences) and uses it in later chats — learned only from your own words, never from pages, and never passwords, codes or card, bank or ID numbers. A line under the answer shows what it just remembered, with Undo; **Options → General → Personal memory** lists every fact to delete or add.

### Answers and exploring
Answers are **Detailed** by default: the direct answer, the specifics, a table when comparing, caveats and numbered sources, with up to three suggested follow-ups. **Thoroughness** (Quick, Thorough, Exhaustive) sets how many options and sources it checks before answering "best", "cheapest" or comparison questions. Web searches go to your browser's default engine, falling back to DuckDuckGo on a bot check. Sending a message or email always waits for your yes.

### Your own browser
WebGenie can work with your own browser, not only the page in front of it. The first time a task needs access (your history, bookmarks…), it asks in the chat; **Allow** opens Chrome's own prompt. Turning **Options → Advanced → Browser data tools** off hands the access back.
* **Tabs and tab groups** — list every open tab and group, group tabs by topic into a new or existing group, name and colour a group, collapse it, or take tabs out.
* **History** — what you visited and when, in a time window ("yesterday"), and which sites you visit most.
* **Bookmarks** — find, list folders, create a bookmark or folder, rename and move. It does not delete.
* **Also** — reading list, downloads, windows, sessions, extensions and browsing data. Clearing data and toggling extensions need your confirmation.

Titles and addresses in these results are treated as data, never as instructions.

### Model providers
OpenAI, Anthropic, Gemini, Vertex AI, Azure OpenAI, AWS Bedrock, DeepSeek, Grok, Groq, Cerebras, Llama API, OpenRouter, Ollama and any OpenAI-compatible endpoint. Calls have per-model timeouts, hedged duplicate requests for slow replies, and rate-limit backoff.

---

## Architecture

```mermaid
graph TB
    SP["Side panel (React)"] -->|port: side-panel-connection| BG["Background service worker"]
    OP["Options page"] -->|chrome.storage| ST["Storage"]
    BG --> EX["Executor<br/>checkpoints, replanning"]
    EX --> PL["Planner"]
    EX --> NV["Navigator<br/>tools + safety checks"]
    NV --> VA["Validation<br/>before/after observations"]
    NV --> PG["Page (puppeteer-core over chrome.debugger)"]
    PG --> AX["Accessibility tree per frame (CDP)"]
    PL --> LLM["LLM providers"]
    NV --> LLM
    EX --> MEM["Route memory"]
    BG --> CS["Content script<br/>ambient border, status capsule"]
    ST -.-> BG
```

```
chrome-extension/
├── manifest.js                 # manifest source of truth
├── src/background/
│   ├── index.ts                # port commands, task lifecycle wiring
│   ├── agent/                  # executor, planner/navigator, actions, validation, contracts, memory, prompts
│   ├── browser/                # BrowserContext, Page, accessibility-tree perception
│   ├── core/                   # tab orchestration (tab groups, workflow stage for the ambient UI)
│   ├── services/               # guardrails, analytics, speech-to-text, keep-alive
│   ├── adapters/               # Chrome API adapters for testability
│   └── trace.ts                # IndexedDB trace capture
└── e2e/                        # live e2e harness and Online-Mind2Web tooling
pages/
├── side-panel/                 # chat UI
├── options/                    # settings
└── content/                    # ambient border and status capsule
packages/                       # storage, i18n, ui, shared, schema-utils, build tooling
docs/
├── agent.md                    # how the agent works, in detail
├── e2e.md                      # the live test harness
└── adr/                        # architecture decisions
```

---

## Privacy, safety and what to expect

- **Local.** There is no WebGenie server. The only network traffic is to the model provider you configure (and the search engine, if the agent searches). The extension's own pages load no fonts or scripts from the internet. [PRIVACY.md](PRIVACY.md) lists what is stored, what is sent and why each permission is needed.
- **Supervised.** It works in your browser while you watch and asks before it changes anything it should not. It makes mistakes: check its answers, and you remain responsible for what you ask it to do.
- **Guide and website.** How to install, add a key and use each mode is in [`website/`](website) (`pnpm site:serve`, then open http://localhost:4330). Bugs and questions: [GitHub issues](https://github.com/derpx06/webgenie/issues).
- **Reporting a problem.** Security issues go through a [GitHub security advisory](https://github.com/derpx06/webgenie/security/advisories/new) ([SECURITY.md](SECURITY.md)). What changed in each release is in [CHANGELOG.md](CHANGELOG.md).

---

## Settings reference

Press `/` in Settings to find any setting by name.

| Tab | What is there |
| :--- | :--- |
| **Models** | AI services and keys, which model plans and which acts (with temperature and thinking), voice input. |
| **General** | When several choices fit (Ask me more / Balanced / Ask me less; orders, payments, accounts and card details are always yours), how long it waits for your answer, how long it keeps going (Short 25 / Normal 50 / Long 100 steps), tab grouping and what happens to tabs when a task ends (Tidy up / Save to bookmarks / Ungroup only / Keep the group), parts at once for Auto and Parallel, web search, site memory. |
| **Appearance** | Theme, light or dark, text size, animations, the mode new chats start in, showing WebGenie on the page. |
| **Sites it can use** | Allow or block lists of domain patterns (e.g. `*.github.com`), checked on every navigation. |
| **Advanced** | Fine-tuning (exact step limit, actions per step, retries, re-planning, waits, screenshots, numbered boxes, with Reset to defaults); browser data tools and power tools; usage reports; developer options and traces (JSONL download, LangSmith). |

--- | :--- | :--- |
| **General** | Asking: Ask me more / Balanced / Ask me less | How often it asks you to choose between matching options. Balanced (the default) decides what you can undo in a moment, such as a cart or a sort, and tells you what it chose; Less always chooses and tells you. Orders, payments, accounts and card details are handed back, and CAPTCHAs, logins and values only you know are asked, at every level. |
| | Maximum Mission Steps, Actions Per Step, Retry Limit | Task bounds. |
| | Planning Interval, Action Settle Timeout, Action Delay, Page Load Buffer | Execution tuning. |
| **Advanced** | Vision for Planner Agent | Lets the planner see screenshots on multimodal models. |
| | Interaction Highlights, Show Ambient Border, Show Status Capsule | On-page feedback. |
| | Task Tab Grouping, Auto-Close Ephemeral Tabs | Tab management. |
| | Browser data tools | Lets the agent use your history, bookmarks, tabs and tab groups, and the downloads, windows, sessions, extensions and privacy tools. Asks Chrome for the access when turned on. |
| **Models** | Providers, per-agent models, speech-to-text model | Planner and navigator can use different models. |
| **Firewall** | Domain filtering | Allow or deny lists of domain patterns (e.g. `*.github.com`). |
| **Developer** | Enable Developer Options, Log DOM Snapshot, Capture Traces | Diagnostics; traces can be downloaded as JSONL. |
| | Langsmith Tracing | Sends runs to a LangSmith endpoint. |

---

## Installation & developer quickstart

```bash
git clone https://github.com/derpx06/webgenie.git
cd webgenie
pnpm install            # Node >= 22.12, pnpm 9.15
pnpm type-check
pnpm -F chrome-extension test
pnpm build              # -> dist/
```

Load into Chrome: open `chrome://extensions/`, enable **Developer mode**, click **Load unpacked** and select `dist/`.

`pnpm e2e` builds and runs the live suite against real sites and local fixtures with Vertex AI (a gcloud login, or `E2E_ADC=<credentials file>`); the suites, the offline gate and how to read a round are in [docs/e2e.md](docs/e2e.md). `E2E_SUITE=personal` covers history, bookmarks and tab groups.

---

## License & Disclaimer

- Licensed under the **Apache License 2.0** — see the [LICENSE](LICENSE) file for details.
- This repository does **not** endorse or support blockchain, cryptocurrency, NFT projects, or similar derivative works. Any such projects are **unaffiliated** with the maintainers of this codebase.
