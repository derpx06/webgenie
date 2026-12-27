# Product

<!-- impeccable:product-schema 1 -->

## Platform

web

## Users
Everyday Chrome users, mostly non-technical, who want help with web chores (comparing prices, filling forms, summarising pages, finding things across a few sites) and need it to feel safe and easy. Power users who bring their own key and care about providers and open source are a secondary audience, served lower on the page and in the guide. (Confirmed by the user, 2026-12-18.)

## Product Purpose
WebGenie is a Chrome side-panel extension that opens sites, reads pages, fills in forms and brings back what it found, while the user watches. Success on the marketing site: a visitor understands that in one viewport, trusts it, and clicks Add to Chrome.

## Positioning
Runs entirely inside the extension with the user's own AI key; there is no WebGenie server. It hands important decisions (payments, orders, account creation, card details) back to the person instead of acting on them.

## Operating Context
Installed from the Chrome Web Store (https://chromewebstore.google.com/detail/mhagfkijiejnlldapgagkmlgchcpdkki) or loaded unpacked from a GitHub release. Works in Chrome, Edge, Brave, Opera and other Chromium browsers, version 120 or later; not Firefox or Safari. Modes: Auto, Normal, Parallel, Research. Supported providers are listed in website/src/index.html and the guide.

## Capabilities and Constraints
- The site is static HTML built by website/build.mjs (no framework); privacy and changelog pages are rendered from PRIVACY.md and CHANGELOG.md.
- No external requests from the site: fonts and media are self-hosted.
- Light and dark follow the visitor's system setting (confirmed).

## Brand Commitments
Name WebGenie; lamp logo (website/assets/webgenie-logo.png, icon-128.png). Plain, honest voice: says what it does and where it stops. Visual reference the user pinned for the site: trymirage.app.

## Evidence on Hand
- Real recorded run: website/assets/hero.webm / hero.mp4 / hero-poster.jpg (extension + live model on books.toscrape.com). Must stay (confirmed).
- Real recordings of the extension on invented demo sites with scripted model replies: website/assets/demo-{compare,form,filter} (website/record-demos.mjs). On the home page since 2026-12-28; the older live-model run above is kept but no longer shown.
- Real panel screenshots (light and dark): empty, working, question, answer, research, swarm; options page.
- No testimonials, user counts, ratings, press or benchmark figures may be shown: none are confirmed. Do not invent them.

## Product Principles
1. Show the real product working before claiming anything.
2. Say where it stops: the safety section stays (confirmed).
3. Your key, your browser: the no-server story stays (confirmed).
4. Plain words for non-technical visitors; technical detail lives lower and in the guide.

## Accessibility & Inclusion
Respect prefers-reduced-motion and prefers-color-scheme; WCAG AA contrast.
