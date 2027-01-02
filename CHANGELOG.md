# Changelog

All notable changes to this project will be documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/),
and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [0.2.0 beta] - 2026-12-28

WebGenie is in beta, and its version numbers now say so. This release follows 1.1.0; browsers list it as 1.1.2.0, because an
update needs a higher number than the last one.

### Fixed: found with a real AI doing real tasks, 31 December
- Right answers are no longer sent back for another look when the proof is there: a chosen radio button, a calculator's
  result, an article read as it is, a date for "latest", what the chosen item's own page says, or evidence from an earlier
  page of the task.
- Lists built with common web libraries (React Select, Ant Design) and price menus that write "4,000" for "$4,000" are set
  in one step. A button the page has redrawn is found again before the click.
- A sort button that now names the choice counts as proof that the sort was set.
- A list that says "Loading..." is waited for by itself, without spending a step on it.
- A cookie notice whose buttons a page hides from scripts is answered; it was taken for a loading screen and waited for.
- Answers of a slow model are no longer cut off seconds before they arrive.
- Answers read the way a person would write them, and what could not be applied is a short list, one line per reason.
- Typing follows the cursor when a field opens a panel with its own box, as "From" and "To" do on travel sites.
- An open filter panel is used instead of closed, a narrowed list counts as the same list, and links of a site's menu are no longer held back for an unused filter.
- A price slider with two handles is set by keys. On some sites setting the highest price moved the lowest one instead, so the wrong range was searched.
- A sort or filter list whose real control is a hidden box opens with a click. It was refused as "collapsed", and "cheapest" was then judged by eye.
- A task in dollars is no longer searched on a site showing another country and currency: it switches to a matching place first, or asks which one.
- "Cheapest" is not decided by a limit the task never set, and an item must be the kind of thing asked for.
- A field that redraws itself when clicked gets every key: a price limit of 4000 could arrive as 0.
- "Don't add it to the basket" no longer leads to being told to add it.
- "Fill it in with made-up details" now fills in the email and phone too. Unless you ask for that, they are still never invented, and card numbers never are.
- Putting two different things in the cart no longer stops to ask whether the first one was added twice.
- When a choice makes a shop drop a filter set earlier, the agent is told and can set it again.
- On very long pages, something found with the page search can be clicked straight away.

### Fixed: AI services, 2 January
- GPT-6 models on Azure are called at the address Microsoft gives for them, and Azure accounts outside .com keep their own.
- A wrong Amazon Bedrock key is reported as a key problem at once.
- When Ollama refuses the extension, the message says what to set. A slow model on your own computer gets four minutes to
  answer instead of 90 seconds.

### Fixed: 1 January
- On a list that says it holds nothing ("0 products"), another link can be opened at once; WebGenie was told to use the
  filter first.

### Changed: a new look, 1 January
- A new icon: browser windows and a pointer.
- Lamplight, warm gold, is the default theme of the panel, the settings and the agent on the page. The Genie theme now wears
  the website's colours: violet on pale lilac in the light, saffron on deep violet in the dark.
- Headings are set in the website's serif. The starting points on the first screen are one clean list.
- Settings are calmer: plain headings and one surface per group, without coloured icon boxes or cards inside cards.
- Opening the settings at the address of Help no longer shows an empty page.
- A long question in a research plan wraps instead of being cut off.
- A step that opens a page names the site ("Opening example.com") instead of its whole address.
- The microphone page follows the theme and the light or dark setting you chose.
- The default-mode switch in the menu is announced properly by screen readers.

### Changed: panel and page, 31 December
- In a narrow panel the mode switch stays and the name makes room. The first screen's button is always in sight.
- Wide tables show that there is more to the side, long codes wrap, and menus no longer darken the panel.
- Every screen passes an automatic accessibility check in light and dark; wide tables scroll from the keyboard.
- On the page: a calm border, a label that travels with the cursor, and plain words ("That didn't work, trying another way").

### Added: filters set in one step, and used
- A filter or sort is set in a single action: it opens the filter panel and the section in it, picks the choice, presses that
  panel's Apply and reads back what the page shows. Tried on real shop, job, course and government sites with a scripted
  model; some layouts still need separate clicks.
- All the filters a task needs are planned together. An answer sent back because nothing was filtered is no longer accepted
  in other words: the page's closed filter sections are named and have to be looked at first.
- Going back to a list keeps the filters it had, also when the address is typed without them.

### Changed: answers you can check
- Before a task ends, the page moves to where the answer stands, and stops briefly at parts of it that were not on screen.
- A value the page says is not given is not saved as a finding, and the same finding is not saved twice.
- When a form holds the opposite of what you asked ("Return" for a one-way trip), it is not sent until that is looked at.
- When a plan fails or the task goes in circles, the planner thinks longer for that one plan, on models that can.

### Fixed: parts of pages it could not use
- Pages that scroll inside a large panel are scrolled there.
- A control the page names but gives no visible area can be pressed, after the same purchase and send checks as any click.

### Fixed: found in the last review before release
- A line break in a message no longer counts as pressing Enter, which made some chat boxes send half a message.
- "OK, don't send it" is a no. Only a plain yes lets a send, purchase or booking go ahead.
- A question left open when the panel closed is shown again in its own chat, and what you type there answers it. Before, it
  started a new task.
- Deleting the chat of a running task stops the task, and an empty chat says when a task still runs in another one.
- An answer goes only to the task that asked, also with panels open in two windows.
- A question asked on a task's last step waits for you, and your answer can still be acted on.
- A form whose last field is a tick box is sent when asked to be, and an answer that arrives as you close the panel is kept.
- While a question waits, the page keeps saying so; the note was replaced a moment later by the end of the step.
- When the connection drops or the AI service keeps failing, there is a "Try again" button, with the technical error folded away.
- Words spoken while the history is open are kept, and a mode picked for one chat stays in it.
- Filter sections with longer headings ("Filter by Topic") are found.
- What the page shows while WebGenie works is in the browser's language (English, Portuguese, Chinese).

### Changed: look
- A quieter cursor, halo and border on the page, a clearer first screen, and provider logos and default models brought up to
  date.

### Changed: prompt caches that work on every provider, and fewer wrong finishes
- Measured honestly: on Gemini the planner prompt is under the provider's cache minimum, so token use is about the same as
  before (single-run suites showed no saving, up to +18% on some). The savings apply to providers with lower minimums
  (Claude, OpenAI) and are verified by wire tests, not live.
- Four more checks send a finish back once when the evidence is clear: every price in the answer is outside the price range
  the task states; the page is an access-denied page and the answer does not say so; the last step only opened a filter,
  sort or refine panel; the last step only picked a dropdown value and nothing pressed Search or Apply.
- Claude (Anthropic, Bedrock, OpenRouter) is now cached where its prefix ends: on the system prompt and the task, never on
  the page that changes every step. The single top-level marker before cached up to the page, so each call paid for a cache
  write that no later call could read. Bedrock caches at all now. Which models refuse markers is learned at runtime (one
  retry without them), not kept in a list of model names.
- The planner keeps one tool set for the whole task and writes the task brief once, so more of its prompt stays the same
  from call to call and providers can reuse it.
- A slow large call is duplicated only after twice its usual time, learned per prompt size: duplicates were 5-10% of input
  tokens, up to 22% on the planner.
- Token counts mean the same on every provider (cached tokens included in input), and cache hits are now read for
  Bedrock, DeepSeek, Groq, Cerebras and xAI. Ollama keeps the model loaded for 30 minutes so its prompt stays cached.

### Fixed: it never sends past what you said
- Sending a message, email, post or reply (by button or Ctrl/Cmd+Enter) is a confirmation the system asks, not the model,
  decided in code: only a plain yes sends it. An answer that gives an instruction ("format it first") or a qualified yes
  ("yes, but change the subject") is passed on as that instruction, with a note kept apart from your words, and the send is
  asked again. A yes to the agent's own question covers only the send control it named, never an order, account or other
  change, and it lapses on a new message or a refused action.
- Line breaks: an email body showed `\n` and ran on one line. Text a model escaped twice is unescaped, and multi-line text in
  a rich editor (Gmail, chat boxes) is typed line by line with Shift+Enter, so lines break and nothing sends early.

### Added: it remembers you, explores more and answers in depth
- **Personal memory**: it learns lasting facts you state about yourself (city, sizes, preferences) from your own words only,
  never from pages and never secrets. A quiet "Remembered: … · Undo" line appears under the answer; Settings → General →
  Personal memory lists every fact to delete or add, with a switch to turn it off.
- **Answer detail** (Brief / Standard / **Detailed**, the default): the direct answer first, then the specifics, a table when
  comparing, caveats, and numbered sources.
- **Thoroughness** (Quick / **Thorough**, the default / Exhaustive): how many options and sources it checks before answering;
  Exhaustive raises the step allowance to 100.
- **Suggested follow-ups**: up to three next requests as buttons under the newest answer.
- **Task brief**: the first plan writes down what you asked (goal, what the answer must contain, the sites or items you
  named, what must or must not happen) from your words alone, and both agents see it on every step. Only your answers can
  change it, never a page. The plan also lists its next few steps, each naming the page, control and values.

### Changed
- Web search uses your browser's default search engine (Google for most people); a bot check falls back to DuckDuckGo
  without asking you.
- Every tool is on by default, browser-data and advanced tools included. A browser-data tool whose access Chrome has not
  granted asks in the chat with an **Allow** button instead of failing.
- The microphone permission page matches the panel's design.

### Security
- Updated libraries with published security fixes (cross-spawn, ws, semver, postcss-selector-parser).

## [1.1.0] - 2026-12-05

### Changed: Settings in plain words
- **Find a setting** at the top of the sidebar (press `/` or Ctrl+K) lists matching settings from every tab and takes you
  straight to the row, opening a folded section first. Rows have their own links (`#general/after-task`), and each tab has
  a one-line description under its name.
- General asks plain questions with named choices: when several choices fit (Ask me more, Balanced, Ask me less), how long
  it waits for your answer (5, 10, 30 or 60 minutes), how long it keeps going (Short 25, Normal 50 or Long 100 steps, or
  Custom), your tabs, and how many parts run at once.
- The numbers moved to Advanced → **Fine-tuning**, each with a sentence on what it changes and **Reset to defaults** for
  just those values. "Planning interval" is described as a number of steps, which it is, not seconds.
- The on-page border and status pill have one switch, under Appearance.

### Added: what happens to tabs when a task ends
- Settings → General → When a task ends: **Tidy up** (the default: close the tabs the agent opened, keep the tab with the
  result, ungroup), **Save to bookmarks** (a folder named after the task, then tidy up; asks for bookmarks access the first
  time), **Ungroup only** or **Keep the group**. Tabs you had open before the task are never closed.
- The old "auto-close ephemeral tabs" switch closed nothing, because no tab was ever marked as opened by the agent. Tabs
  the agent opens are now marked, and the switch means Tidy up.
- A task's group is removed even when the service worker restarted during the task (the group is found from what was
  stored, not only from memory), so finished tasks no longer leave collapsed groups behind.

### Changed: side panel and page
- New chat and History stay in the header while a task runs; New chat asks before it stops the running task.
- Parallel and Research show their parts as compact rows: number, goal, status and a thin progress line.
- A cleaner on-page cursor.

### Added: links and a website
- Links to the project: GitHub and Report a problem in the Options sidebar, GitHub on the new-chat screen, and the
  extension's homepage in Chrome's extension details. `package.json` points at the right repository.
- `website/`: a landing page, a guide, and the privacy policy and this changelog rendered from the repository's own files.
  `pnpm site` builds it into `website/out/` and checks every internal link; `pnpm site:serve` previews it.

### Fixed
- The first-run check (`e2e/firstrun.mjs`) follows the new Settings and Models pages.
- When a task ends, a tab of yours the agent switched to is never closed, and a tab in a group of your own stays in it
  (the task's group starts with the first tab the agent opens). The tab the task finished on is the one kept as the result.
  Parallel and Research runs now finish their tabs as Settings say, and the setting applies after a resumed task too.
- Arrow keys in Settings choices move on from Save to bookmarks when bookmarks access is refused.
- New live tests: the `tabs` suite (every "When a task ends" choice, checked on the real browser), bookmarks with access
  in `personal`, and New chat during a task in `panel`.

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
