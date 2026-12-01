# Changelog

All notable changes to this project will be documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/),
and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [Unreleased]

### Changed: model lists come from the provider
- Each provider's model list is read live from the provider (Gemini, OpenAI, Anthropic, Grok, DeepSeek, Groq, Cerebras,
  OpenRouter, Ollama and OpenAI-compatible endpoints) when Settings opens and when a key is saved, with the recommended
  models first. An agent set to a model its provider no longer offers moves to the first one it does. The built-in
  lists are current and only a fallback.
- A retired or unknown model ends the task at once with a clear message (or hands it to the backup model) instead of
  failing four steps in a row.
- Saving a provider no longer writes its configuration, API key included, to the console.

### Changed: exact arithmetic, one working-memory tool, findings that survive long tasks
- New `calculate` tool: exact count, total, average, smallest, largest, sorted order and counts above or below a number,
  over values the agent read, with named lists that add up across pages. A count, total or ranking answered from three
  or more findings without it is sent back once.
- `notes` and `todo_list` are one tool, `task_notes`: the task's parts as a checklist and the agent's own notes, shown
  together in one block every step. Saved histories using the old names replay as the new tool.
- Older findings keep their claim when the findings budget is full, instead of being dropped, so a count over many pages
  sees every page. A requirement that reads or works out the answer is no longer sent back for want of page evidence.
- e2e: new `extreme` suite, twelve long very hard tasks (counts over up to ten pages, infinite scroll, script-rendered
  pages, a dependent search form, cross-site lookups, multi-agent comparisons).

### Added: Parallel and Auto modes
- A mode picker in the composer: Normal, Auto, Parallel and Research. Auto lets WebGenie split a task into parts that run
  side by side in their own tabs, in the task's tab group; Parallel asks it to. It splits only into parts that are clearly
  independent and on different sites, with the split call at least 80% sure; anything else runs as one agent, because
  splitting work done in order loses accuracy. Each part's goal repeats the request's constraints word for word.
- Workers keep every safety rule of a single task (disclosure, firewall before the first tab, approvals for buying,
  sending or account changes, passwords). Their questions come to the panel one at a time, named by part, while the other
  parts keep going; answers, pause, resume and steering reach them. One writer call combines the parts' answers; if parts
  fail or cannot be confirmed, one agent does the whole task instead. Settings: 1 to 5 parts at once (default 3).

### Added: Research mode
- A question becomes a plan of sub-questions you can edit, with Quick, Standard or Deep depth, before anything runs.
  Read-only workers search and read several sources and keep each fact with the page's own words and address; one call
  writes the report, and any citation to a source no worker read is removed. Unanswered questions are named.
- Answers have Copy and Download (.md) buttons, and links in answers open in a new tab.

### Added: a backup model
- An optional backup model in Models takes over for the rest of a task when the main model's service is down, keeps
  refusing or keeps failing. A bad key or a bad request still ends the task.

### Changed
- A task that hits the step limit now reports the best answer it found, as one ended by failures already did.
- Saved findings keep the page address they came from; a quote given with one is checked against the page, and counts
  as a checked claim.
- A claim checked on a page earlier in the task still counts after the task itself changed the page (a modal it was
  asked to close); this sent a live run back to reopen what it had closed.

### Fixed
- Search confirms the tab really reached the search engine before reporting a search, skips an engine that just showed a
  bot check for ten minutes, and puts the one that last worked first; research workers no longer get stuck on a blank tab.
- A password field takes only a password you gave or the page itself shows; the agent never makes up sign-in details.
- Star ratings drawn only with CSS icons are read ("Rating: 3 of 5"); the agent used to guess them.
- A count written as a word ("ten") counts as an answer, and a task never finishes with an empty answer.
- Parallel and Auto: a part's evidence includes every claim it checked; the final check accepts a worked-out count or
  total when its facts are in the evidence, keeps a part it did not judge, and the writer copies each number before
  calculating.
- A password written in the task is hidden from the moment the task starts, not only once it is typed; and the panel is
  told what a to-do update changed, not the items, so a password the page printed cannot reach it either.
- The stall check now sees three actions taken in turn (x, y, z, x, y, z), which ran to the step limit before.

## [1.0.0]

### Changed: it asks only when you did not
- A control your own request names is no longer asked about when the only reason it counted as a commit was the model's own
  flag: "Submit my job application", "Change my profile photo", "Book a delivery" go ahead. Orders, payments and new accounts
  are still handed back to you, subscriptions are still confirmed, and a deletion is never treated as named by the request.
  Cold-start live runs: file upload tasks 12/12, booking across two sites 6/6 (was 3/6).
- When a task would place an order, make a payment or open an account, the answer now says what is ready (items, quantity
  and the total the page shows) and that the last step is yours. Live: 6/6 (was 5/6).

### Fixed: the cursor you watch is where the click lands
- The on-page cursor used to fly to the middle of the element's box, while the browser clicks a point it picks inside the
  element (one line of a wrapped link, clear of anything overlapping it). On a link spanning several lines the two were
  50 px or more apart. The cursor now goes to the exact point the click is sent to, is drawn there even at the very edge of
  the window, and is given a moment to arrive before the press. Typing waits for the cursor to reach the field first.

### Added: steer a task while it runs
- Type in the composer while a task works and send it: the note joins the conversation as an update to the same task, and
  the next step plans with it. Progress, the requirement checklist and approvals are kept. A follow-up after the task ends
  still starts a new one.

WebGenie works in your browser while you watch. This is the first release meant for the Chrome Web Store, and it is
described by what it does and does not do rather than by a score: no accuracy figure is claimed.

### Changed: it asks less
- When two items match and the choice is easy to undo (a cart, a filter, a sort), it now chooses the closest match and tells you
  what it chose and what the other was, instead of asking. It still asks when a wrong pick would cost money, change an account,
  send a message or delete data. Before, it asked every time two options differed: on a test shop, 8 of 8 runs asked; now none do.
- New setting, **Options → General → Asking**: Ask me more, Balanced (default) or Ask me less. It changes only these choice
  questions; orders, payments, accounts and card details are handed back, and CAPTCHAs, logins and values only you know are asked,
  at every level.

### Added: your own browser (with Browser data tools on)
- Tabs and tab groups: list every open tab and group with its id, then group tabs by topic (a new group or an existing one),
  name and colour a group, collapse it, or take tabs out. Before, the agent could not see the ids of tabs you had opened.
- History: pages newest first with when and how often, in a time window (yesterday is "2 days ago to 1"); most visited sites.
- Bookmarks: find by text, list folders with their ids, create a bookmark or a folder, rename, and move. It does not delete.
- Long listings are cut, and the result says how many were left out. With the tools off, the agent tells you where to turn
  them on instead of searching the web for your history.

### Changed: what the agent will and will not do
- It no longer places orders, makes payments, opens accounts or types card, CVC or bank details, including details you gave
  it. It takes a task to the decision and hands the browser back. Subscriptions and other account changes are still asked
  about first.
- Checkout pages are recognised as a whole (a payment processor's frame, an iframe granted the Payment Request API, or a
  checkout address) rather than by finding a card field, which hosted checkouts keep in a frame the page cannot read.
- The first time you use it, a notice says what is sent and to whom. The agent does not start until you accept it.

### Fixed: privacy
- The side panel and the options page no longer load their fonts from Google. Opening either sent your address to Google every
  time. The four fonts now ship inside the package (Latin subsets, SIL Open Font Licence, licences in `fonts/`).
- A site you blocked in the firewall is reported as blocked. The note used to suggest reaching the goal another way, and the
  agent searched the web for the blocked site.

### Fixed: safety
- The confirmation dialog no longer quotes an amount. It was read from page text, where a hidden `$0.00` could set it.
- The check that asks "did the user want this address opened?" no longer sees page-supplied addresses, and a link on the page
  no longer counts as the user's permission. Addresses carrying a query string must match exactly.
- Commit wording is no longer overridden by markup (`<a href>`, `aria-expanded`), which the page controls.
- A commit approval is never restored after a restart, so a spent yes cannot be used twice.
- Provider error messages no longer echo API keys into the chat.
- The agent no longer sends the addresses and titles of the tabs you did not open it in. They are reduced to site names.
- The content filter no longer rewrites numbers and ordinary words in your own task.
- Only this extension's own pages can talk to its background worker, and the diagnostic message handlers no longer answer in
  a published build.
- A managed browser that blocks debugger access now says so, naming the policy, instead of suggesting DevTools is open.

### Fixed: reliability
- `extract` repairs the broken schemas models write (11 distinct broken schemas found in saved runs) instead of failing; when it
  cannot, it returns the page.
- A model that repeats one move at a changing element index is now stopped, and a refused action makes the planner replan at
  once rather than after a second refusal.
- The agent re-reads the page before accepting that a task is finished.
- The keep-alive document no longer stays open after the worker restarts.
- A failed read of saved task state is no longer reported as "no saved task".
- Saving a model provider now assigns a model to both roles. Before, a new user could not run a task.
- After a provider rejects tool calls, the rest of that provider's settings (timeouts, hedging) are kept.
- The default of 100 mission steps was outside the control that sets it; the default is 50 and the control goes to 100.
- The side panel keeps a task's events in the conversation it started in, clears the last screenshot when you change
  conversation, and shows a message instead of a blank pane if it fails to draw.

### Added
- Working across several tabs: the tabs the task opened are tracked and shown in full, a wrong tab id is answered with the
  list of open ones, and a switch says which page it landed on.
- A side panel that says whether a task is running, waiting for you or paused, and why.
- A privacy policy (`PRIVACY.md`).

### Changed: permissions and package
- Install-time permissions go from 20 to 11. Bookmarks, reading list, history, browsing data, sessions, extension
  management and system information are requested when you turn the browser-data tools on, and returned when you turn them
  off. `activeTab` and `alarms` are removed.
- `web_accessible_resources` is removed: it exposed the extension's scripts to every website.
- Icons are square at 16, 32, 48 and 128, the package is 4.1 MB instead of 9.1 MB, and the minimum Chrome version is 120.
- Usage reports are off by default, and the text describing them now says what they contain.

### Previously unreleased

### Added
- Redesigned `AgentSight` live screen preview component to be a neat, floating circular button/icon that smoothly morphs/expands to a detailed viewport modal on click.

### Changed
- Removed the large, non-interactive `AgentSight` and `TabOrchestrator` layouts from blocking/cluttering the header and messages in the active chat view.
- Enabled SOTA Accessibility Tree (`axtree`) perception mode as the default browser perception mode to reduce DOM serialization payload size by 60-80%.
- Bypassed heavy page load and network-idle wait periods during sequential actions in single-turn batches using a new `skipNetworkIdle` parameter.
- Reduced the default inter-action delay from 500ms to 150ms and adjusted default page load timings for faster execution.
