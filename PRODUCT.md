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
Installed from the Chrome Web Store (https://chromewebstore.google.com/detail/mhagfkijiejnlldapgagkmlgchcpdkki) or loaded unpacked from a GitHub release. Works in Chrome, Edge, Brave, Opera and other Chromium browsers, version 120 or later; not Firefox or Safari. Modes: Auto, Normal, Parallel, Research. Supported providers are listed in website/src/components/Yours.astro and the guide.

## Capabilities and Constraints
- The site is static HTML built by Astro (website/, its own package and lockfile); privacy and changelog pages are rendered from PRIVACY.md and CHANGELOG.md.
- No external requests from the site: fonts and media are self-hosted.
- Light and dark follow the visitor's system setting (confirmed).

## Brand Commitments
Name WebGenie; app icon: layered browser windows and a gradient pointer (icon-128.png; simpler drawing at 16 and 32 px); the lamp picture (webgenie-logo.png) stays as the illustration on the panel's first screen; the site shows the app icon. Plain, honest voice: says what it does and where it stops. Visual reference the user pinned for the site: trymirage.app.

## Evidence on Hand
- Real recorded run: website/footage/hero.webm / hero.mp4 / hero-poster.jpg (extension + live model on books.toscrape.com). Must stay (confirmed).
- Four real runs with a real model on live public websites (OpenStreetMap, IKEA, BBC Good Food, Wikipedia), recorded 2027-01-01, waiting sped up and the real times shown: website/public/assets/demo-* (website/record-demos.mjs). The launch film website/public/assets/launch.mp4, "Just tell your browser what to do" (65 s), is in plain words with the side panel in view: shopping on IKEA, changing the task halfway, five tabs at once and Research mode are real runs, sped up, with the pointer and the typing redrawn larger; sorting tabs into groups and the wall of quick features (voice, forms, files, history, memory, prices, pause, passwords) are drawn. "The best browser agent" at its end is a slogan the owner chose, not a measured result: keep it out of factual copy and the store listing. Music: "Cat Walk" by Arulo (Mixkit Stock Music Free License: web, social and ads, no credit needed; not TV, radio, discs or games). The older live-model run above is kept but no longer shown.
- Real panel screenshots (light and dark): empty, working, question, answer, research, swarm; options page.
- No testimonials, user counts, ratings, press or benchmark figures may be shown: none are confirmed. Do not invent them.

## Product Principles
1. Show the real product working before claiming anything.
2. Say where it stops: the safety section stays (confirmed).
3. Your key, your browser: the no-server story stays (confirmed).
4. Plain words for non-technical visitors; technical detail lives lower and in the guide.

## Accessibility & Inclusion
Respect prefers-reduced-motion and prefers-color-scheme; WCAG AA contrast.
