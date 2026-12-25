---
name: WebGenie (website)
description: The marketing site's visual world. A aubergine night lit by the lamp, orchid rising from the product and rose at the edges; the same world as lilac mist in the light scheme.
colors:
  night-ground: "#140a1c"
  night-ground-2: "#1a0f24"
  night-surface: "#1d1128"
  night-surface-2: "#251634"
  night-line: "rgba(244, 222, 255, 0.085)"
  night-line-strong: "rgba(244, 222, 255, 0.16)"
  night-ink: "#f7effb"
  night-ink-2: "#cdbcd8"
  night-ink-3: "#a08cae"
  orchid: "#dca8ff"
  genie-rose: "#ff7fb8"
  night-link: "#e6bfff"
  night-danger: "#ff8370"
  orchid-pill: "#d9a6ff"
  pill-ink: "#1e0a2c"
  dusk-ground: "#f8f3fa"
  dusk-ground-2: "#f1e9f5"
  dusk-surface: "#ffffff"
  dusk-surface-2: "#fbf7fc"
  dusk-line: "rgba(60, 18, 78, 0.1)"
  dusk-line-strong: "rgba(60, 18, 78, 0.19)"
  dusk-ink: "#1e0f29"
  dusk-ink-2: "#4c3a58"
  dusk-ink-3: "#6a5876"
  dusk-orchid: "#8a2bc2"
  dusk-rose: "#b8326f"
  dusk-danger: "#c43d2b"
  dusk-pill: "#c18af0"
  dusk-pill-hover: "#cf9ff7"
  glow-rose: "rgba(255, 92, 168, 0.22)"
  glow-orchid: "rgba(176, 92, 255, 0.32)"
typography:
  display:
    fontFamily: "Geist, -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, sans-serif"
    fontSize: "clamp(46px, 7.4vw, 96px)"
    fontWeight: 560
    lineHeight: 0.98
    letterSpacing: "-0.04em"
  headline:
    fontFamily: "Geist, -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, sans-serif"
    fontSize: "clamp(36px, 4.6vw, 60px)"
    fontWeight: 560
    lineHeight: 1.02
    letterSpacing: "-0.035em"
  title:
    fontFamily: "Geist, -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, sans-serif"
    fontSize: "26px"
    fontWeight: 560
    letterSpacing: "-0.025em"
  title-sm:
    fontFamily: "Geist, -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, sans-serif"
    fontSize: "19px"
    fontWeight: 600
    letterSpacing: "-0.015em"
  lede:
    fontFamily: "Geist, -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, sans-serif"
    fontSize: "clamp(17px, 1.6vw, 20px)"
    fontWeight: 400
    lineHeight: 1.5
  body:
    fontFamily: "Geist, -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, sans-serif"
    fontSize: "16px"
    fontWeight: 400
    lineHeight: 1.6
  label:
    fontFamily: "Geist, -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, sans-serif"
    fontSize: "14px"
    fontWeight: 400
  mono:
    fontFamily: "ui-monospace, SFMono-Regular, Menlo, monospace"
    fontSize: "0.86em"
rounded:
  code: "6px"
  sm: "8px"
  shot: "16px"
  ask: "18px"
  frame: "22px"
  tile: "26px"
  panel: "28px"
  pill: "999px"
spacing:
  gutter: "24px"
  grid-gap: "18px"
  head-gap: "64px"
  section: "140px"
  section-mobile: "96px"
  wrap: "1200px"
components:
  button-primary:
    backgroundColor: "{colors.orchid-pill}"
    textColor: "{colors.night-ground}"
    rounded: "{rounded.pill}"
    padding: "0 20px"
    height: "44px"
  button-primary-lg:
    backgroundColor: "{colors.orchid-pill}"
    textColor: "{colors.night-ground}"
    rounded: "{rounded.pill}"
    padding: "0 26px"
    height: "54px"
  button-primary-dusk:
    backgroundColor: "{colors.dusk-pill}"
    textColor: "{colors.pill-ink}"
    rounded: "{rounded.pill}"
    padding: "0 20px"
    height: "44px"
  button-primary-dusk-hover:
    backgroundColor: "{colors.dusk-pill-hover}"
  button-ghost:
    textColor: "{colors.night-ink}"
    rounded: "{rounded.pill}"
    padding: "0 20px"
    height: "44px"
  tile:
    backgroundColor: "{colors.night-surface}"
    rounded: "{rounded.tile}"
    padding: "34px"
  ask-chip:
    backgroundColor: "{colors.night-surface}"
    textColor: "{colors.night-ink}"
    rounded: "{rounded.ask}"
    padding: "16px 22px 16px 18px"
  pick-chip:
    textColor: "{colors.night-ink-3}"
    rounded: "{rounded.pill}"
    padding: "6px 14px"
  pick-chip-on:
    textColor: "{colors.orchid}"
    rounded: "{rounded.pill}"
    padding: "6px 14px"
  nav-link:
    textColor: "{colors.night-ink-2}"
    rounded: "{rounded.pill}"
    padding: "8px 14px"
---

# Design System: WebGenie (website)

Scope: the marketing site in `website/` (home, guide, privacy, changelog). The extension's own UI in `pages/` is a separate system and is not covered here. Tokens live as custom properties in `website/style.css`; the light scheme is `:root`, the dark scheme overrides it under `prefers-color-scheme: dark`. Both are first-class and follow the system setting; there is no toggle.

## Overview

**Creative North Star: "The Lamp at Night"**

A night-time extension site where the product is the light source. The ground is a deep aubergine night; two lights pool behind the hero and the closing section as blurred fields, orchid rising from beneath the product like lamplight and rose at the upper edges, and the real recorded run of the extension sits in the glow as the brightest framed object on the page. Everything else stays quiet: one typeface, hairline borders, surfaces lifted from the ground one step at a time.

The light scheme is the same world at dusk, not a different design: pale lilac mist ground, ink text, the same two lights at lower strength, the rose motes switched off. Density is low and the rhythm is generous (140px between sections), so each section reads as one idea with one piece of real evidence (footage, a panel screenshot, a real prompt).

**Key Characteristics:**
- Aubergine ground with two lights only: orchid and rose.
- Geist for everything, display set heavy-medium (560) with tight negative tracking.
- One orchid accent phrase per headline at most, set as solid colour.
- A orchid pill with dark ink text as the single primary action, in both schemes.
- Hairline-bordered cards with large radii; depth from tonal lift and long soft shadows.
- Real product imagery as the proof; light and dark screenshots swap with the scheme.

## Colors

A night palette of aubergine neutrals lit by exactly two lights, orchid and warm rose.

### Primary
- **Orchid** (night `orchid`, dusk `dusk-orchid`): the accent voice. The emphasised phrase in the hero headline (via `em`), step numbers, the selected mode chip, the in-progress spinner, the typing caret on prompt chips, the open-state of disclosure markers. Darkened in the dusk scheme to keep text contrast.
- **Genie Rose** (night `genie-rose`, dusk `dusk-rose`): the warm second light. Focus rings, text selection, the start of the browser-to-provider wire. Links use the lighter `night-link` in the dark scheme.

### Neutral
- **Night Ground** (`night-ground`, dusk `dusk-ground`): page background.
- **Night Ground 2** (`night-ground-2`, dusk `dusk-ground-2`): reserved second ground step.
- **Night Surface** (`night-surface`, dusk `dusk-surface`): cards, tiles, the run frame, prompt chips.
- **Night Surface 2** (`night-surface-2`, dusk `dusk-surface-2`): the run frame's title bar, code and kbd fills, chip icon wells.
- **Hairlines** (`night-line` / `night-line-strong`, dusk equivalents): every border and divider. The strong step is for frames, outlined chips and FAQ rules.
- **Ink ramp** (`night-ink`, `night-ink-2`, `night-ink-3`, dusk equivalents): headings, body copy, then captions, fine print and inactive labels.
- **Danger** (`night-danger`, dusk `dusk-danger`): only the "never does" marks in Where it stops and the strike-through on the nonexistent WebGenie server.

### Lights (atmosphere)
- **Glow Rose / Glow Orchid** (`glow-rose`, `glow-orchid`; dusk values `rgba(240, 90, 160, 0.2)` and `rgba(170, 90, 240, 0.26)`): used only inside blurred radial gradients (the sky behind hero and close, the halo behind the run frame, the lamp's drop shadow). Never as a fill on a component.

### Named Rules
**The Two Lights Rule.** The only chromatic colours are rose and orchid (plus danger for refusals and a small success green inside the Normal-mode trail). A third hue is a new world, not an addition.

**The Solid Accent Rule.** The orchid phrase is solid colour, never gradient text. Gradients belong to light (blurred fields, the two-stop wire), not to type.

## Typography

**Display Font:** Geist (self-hosted variable woff2, weights 100 to 900), falling back to the system sans stack.
**Body Font:** Geist.
**Label/Mono Font:** system monospace (`ui-monospace`), only for inline code and keys.

**Character:** One geometric sans carries the whole site; hierarchy comes from size, weight 560 to 600, and increasingly tight tracking as size grows.

### Hierarchy
- **Display** (560, clamp 46 to 96px, line-height 0.98, -0.04em): the hero headline only. The close headline uses the same voice at clamp 42 to 80px; document page h1 at clamp 40 to 64px.
- **Headline** (560, clamp 36 to 60px, 1.02, -0.035em): section heads, centred or left. Prose h2 in the guide runs at 30px with a hairline above.
- **Title** (560, 26px, -0.025em): mode tiles and split-section heads. **Title small** (600, 19 to 22px, -0.015 to -0.02em): step titles, ledger columns.
- **Lede** (400, clamp 17 to 20px, 1.5): one line of plain subcopy under the hero; section-head subcopy at 18px in ink-2.
- **Body** (400, 16px, 1.6): all running copy; prose capped at 70ch.
- **Label** (400 to 500, 13 to 14.5px): nav links, captions, fine print, footer headings, chips. Never uppercase, never letter-spaced out.

### Named Rules
**The One Face Rule.** Geist for everything readable. No serif display, no second sans.

**The Tighten-As-It-Grows Rule.** Tracking scales with size: 0 at body, about -0.01em at 18px, -0.02 to -0.025em at titles, -0.035 to -0.04em at headlines and display, -0.06em on the footer wordmark.

## Layout

A centred 1200px column (`wrap`) with 24px gutters. Sections breathe at 140px top and bottom (96px under 640px); a section head sits 64 to 72px above its content. The hero is centred and stacked: headline, lede, a two-button action row, fine print, then the framed run rising into the first viewport.

Content grids: four portrait steps (alternate steps dropped 48px for a staggered rhythm); a 12-column bento for the modes (7 + 5 over two rows, then 4 + 3); a three-column ledger panel; asymmetric 0.75 / 1.25 and 0.7 / 1.3 splits for copy against an image or the FAQ list. The guide uses a 220px sticky table of contents beside the prose.

Responsive: at 1040px the nav links hide, the steps become a horizontal scroll-snap strip, and the bento, ledger, splits and FAQ collapse to one column. At 960px the guide's contents become a wrapping row of pill links. At 640px the run video crops to 4:5 on the panel side, the route diagram turns vertical, and hero actions go full width (max 360px).

**The Real Proof Rule.** Every section's evidence is real product output: the recorded run, panel screenshots, actual prompts. Screenshots ship as a light and a dark pair inside `picture` and swap with the scheme.

## Elevation & Depth

Depth is tonal first: surfaces step up from the ground, and every container carries a hairline. Shadows are long, soft and low-opacity, used for the few objects that should feel lifted (the run frame, step screenshots, the ledger panel, the options screenshot). Atmosphere comes from blurred radial light, not from shadow.

### Shadow Vocabulary
- **Lift** (night `0 50px 120px -50px rgba(0,0,0,0.9), 0 10px 30px -14px rgba(0,0,0,0.6)`; dusk `0 40px 90px -50px rgba(40,24,110,0.45), 0 8px 24px -12px rgba(40,24,110,0.18)`): framed product imagery and the Where it stops panel.
- **Pill** (`0 10px 24px -14px rgba(0,0,0,0.55)`, hover `0 16px 30px -14px rgba(0,0,0,0.6)`): the primary button only.
- **Glass bar** (`0 12px 40px -24px rgba(0,0,0,0.5)` with `backdrop-filter: blur(16px) saturate(1.4)`): the header once the page scrolls under it.

### Named Rules
**The Light-Not-Shadow Rule.** Glow is atmosphere behind content (sky, run halo, lamp), always blurred and always behind; it is never a coloured shadow on a card or button.

## Shapes

Large, soft corners that grow with the container: 16px on screenshot crops, 18px on prompt chips, 22px on the run frame and route nodes, 24 to 26px on step frames and tiles, 28px on the ledger panel. Everything interactive and small is a full pill: buttons, nav links, chips, the header bar itself. Circles for step numbers, status marks and the icon link. Borders are 1px hairlines; dashed hairlines mark absence (the nonexistent server node, the ledger's note divider).

## Components

### Buttons
- **Shape:** full pill (999px).
- **Primary:** the brightest object on the page. Orchid pill (`orchid-pill`, dusk `dusk-pill`) with `pill-ink` text at weight 600 in both schemes; 44px (38px small in the header, 54px large in hero and close). May carry a small inset note pill ("free").
- **Ghost:** transparent-ish fill (surface at 40%), strong hairline, ink text; border darkens on hover.
- **Hover / Focus:** 1px lift on hover, 0.98 press on active (only with motion allowed); 2px rose focus ring at 3px offset.

### Chips
- **Prompt chip (ask):** surface card, 18px radius, a small lamp icon well on the left, and a blinking orchid caret on one chip per row, as if typed in the panel's text box.
- **Mode chip (pick):** outlined pill in ink-3; the selected one drops the border and takes a orchid 18% fill with orchid text.
- **Provider chip:** outlined surface pill in ink-2.

### Cards / Containers
- **Corner Style:** 22 to 28px by size (see Shapes).
- **Background:** surface on the ground; never glass.
- **Shadow Strategy:** flat with hairline by default; Lift only on framed product imagery and the ledger.
- **Border:** 1px hairline.
- **Internal Padding:** 34px tiles, 40 / 36px ledger columns, 28 / 30px route nodes; 28 / 24px under 640px.

### Navigation
Fixed header, transparent over the hero sky; once scrolled it becomes a rounded glass bar (glass ground at 72 to 78%, blur 16px). Three-column grid: brand left, centred pill links in ink-2 (hover and current page get a 7% ink wash), GitHub icon link and a small primary pill right. Below 1040px the links hide. The footer ends with the name set huge at 16% rose, masked to fade into the ground.

### Run Frame (signature)
The recorded run sits in a browser-like frame: 22px radius, strong hairline, Lift shadow, a 40px title bar with three neutral dots and the site address in a ground-coloured pill. An orchid-and-rose halo blurs behind it. Where scroll-driven animation is supported and motion is allowed, it rises from a 16-degree tilt at 0.92 scale to flat as it enters view.

### Prompt Drift (signature)
Two rows of real prompt chips drift horizontally in opposite directions (70s and 80s loops), edge-masked, paused on hover. With reduced motion they become a static, wrapped, centred set.

### Ledger (Where it stops)
One lifted panel split into three hairline-divided columns: never (danger cross marks), asks first (orchid question marks), yours (plain copy). Marks are 22px circles with a 15 to 16% tinted fill.

### Disclosures
FAQ and the close's source list use native `details`; the marker is a drawn plus that rotates 45 degrees into a orchid cross when open, and the body height animates where supported.

## Do's and Don'ts

### Do:
- **Do** keep the night ground and two lights; express the light scheme as the same world in lilac mist, switched by `prefers-color-scheme`.
- **Do** make the primary pill the brightest object in any viewport, and use one primary per action row.
- **Do** set one accent phrase per headline in solid orchid via `em`, at most.
- **Do** use real product footage and real panel screenshots, as light and dark pairs.
- **Do** gate every movement (button lift, run rise, drift, caret, spinner, disclosure height) behind `prefers-reduced-motion: no-preference`, with a static fallback.
- **Do** keep the site self-contained: self-hosted Geist, local assets, inline SVG icons.

### Don't:
- **Don't** use gradient text; gradients are for light fields and the two-stop wire only.
- **Don't** introduce a third accent hue, a serif display face or a second sans.
- **Don't** put glass or blur on cards; the only glass is the scrolled header bar.
- **Don't** turn glow into a coloured shadow on a component; light stays blurred and behind.
- **Don't** add uppercase, letter-spaced labels above headings; section heads open with the headline.
