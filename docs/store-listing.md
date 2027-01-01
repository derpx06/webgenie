# Chrome Web Store listing — WebGenie 0.2 beta (uploaded as 1.1.2.0)

Everything the dashboard asks for, in the order it asks. Claims are limited to what the extension does and was measured to do:
it works while you watch, asks before account changes, and hands back purchases. No autonomy claim, no accuracy figure, and
never the word "safe".

## Store listing

**Name:** WebGenie

**Summary (132 characters max):** An AI assistant that works in your browser while you watch. It asks before it changes anything.

**Description**

WebGenie is a side-panel assistant that carries out a task in your browser while you watch: open a site, read a page, fill a
form, move through a few pages, bring back what it found. You use your own AI model key. There is no WebGenie server, and
nothing is sent to us unless you turn on usage reports.

What it does
• Reads and works on the pages you point it at, in tabs it opens for the task or the one you are on.
• Shows what it is doing on the page, and you can pause, stop or take over at any time.
• Asks you before it changes an account, for example subscribing.
• Never makes a purchase, a payment or an account. It takes the task to the checkout or sign-up page and hands the browser
  back to you. It does not type card, security-code or bank details, even ones you give it.
• Keeps an unfinished task so you can resume it after closing the panel or the browser.
• Four ways to work: Auto picks one for each task, Normal works in one tab, Parallel splits independent parts across
  tabs, and Research reads several sources and cites them in its report.
• Five colour themes, light and dark, and three text sizes.

What it sends, and to whom
The page the agent is working on and your task go to the AI provider you configure (Google, OpenAI, Anthropic or another), using
your key. If the agent searches the web, the search words go to DuckDuckGo or Google. Usage reports are off unless you turn
them on. A notice before your first task says all of this. The full policy is linked below.

Your responsibility
You remain responsible for all actions taken in your browser on your behalf. AI models make mistakes and web pages can try to
mislead them. The risk is not zero: watch what it does, and use a separate browser profile for sensitive accounts.

**Category:** Productivity  **Language:** English

**Homepage URL:** https://webgenie.derpx06.com

**Support URL:** https://github.com/derpx06/webgenie/issues

## Privacy practices

**Single purpose:** Carry out tasks the user describes in their browser, under their supervision, using an AI model the user
configures.

**Data collected (declare):** Website content (page text and structure, sent to the user's chosen AI provider); User activity
(the task text and the user's answers, same destination); Personal communications are not collected. Personal memory
(facts the user stated about themselves) is stored on the device and sent only inside prompts to the user's provider.
Nothing is sent to the developer unless the user turns on usage reports (off by default): when a task starts, finishes or fails,
how long it took, a broad error category and the website's name, under a random ID.

**Certifications:** data is not sold; not used for purposes unrelated to the single purpose; not used for creditworthiness or
lending.

**Privacy policy URL:** https://webgenie.derpx06.com/privacy.html

## Permission justifications (one sentence each)

| Permission | Justification |
| --- | --- |
| Host access `<all_urls>` | The task is the user's, and so is the site: the agent works on whichever site the user points it at, so no fixed list can cover it. |
| `debugger` | Reads a page's structure and performs clicks and typing the way DevTools does; Chrome shows its banner while it is attached. |
| `tabs`, `tabGroups`, `webNavigation` | Opens, switches between and groups the tabs a task uses, and notices when a page finishes navigating. |
| `scripting` | Reads the text of a tab the user mentions and runs small helpers that measure or read a page. |
| `storage`, `unlimitedStorage` | Keeps settings, chat history and unfinished tasks on the user's device. |
| `downloads` | Tells the agent which files a page saved during a task and reads a file it downloaded for the user. |
| `offscreen` | Keeps the extension alive through a model call that runs longer than 30 seconds. |
| `contextMenus` | The right-click shortcut that asks WebGenie about the current page. |
| `sidePanel` | The panel the user talks to it in. |
| `search` | Runs the agent's web searches through the user's own default search engine, as the user would search themselves. |
| Optional: `bookmarks`, `readingList`, `history`, `browsingData`, `sessions`, `management`, `system.cpu`, `system.memory` | Requested only when a task first needs one: the agent asks in the panel and the user's click on Allow opens Chrome's prompt. Handed back when the user turns the browser-data tools off. |
| Optional: `bookmarks` (also) | Requested when the user chooses "Save to bookmarks" for what happens to a task's tabs when it ends; used only to save that task's pages in a new folder. |

**Remote code:** none. All code ships in the package; the extension makes no remote-code requests.

## Assets

Kept outside the repo, ready to upload: the 128 px icon, five 1280×800 screenshots, the 440×280 tile and the 1400×560 marquee.
Four of the screenshots are real runs with a real model on public sites; the fifth (the panel asking a question) is the real panel
with scripted replies. The promo video field takes a YouTube link only, so the launch video has to be uploaded there first.

## Needs the owner

Developer account and fee, 2-step verification, trader/non-trader declaration, support email, and pushing `main` so the
privacy link resolves. Submission itself is the owner's click.
