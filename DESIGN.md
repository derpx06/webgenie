---
name: WebGenie (website)
description: The lamp's own colours used as whole fields. Deep violet, lilac, saffron and night, with a serif that speaks and a sans that explains.
colors:
  violet: "#36106e"
  violet-2: "#4a1a92"
  night: "#190630"
  saffron: "#ffc64d"
  ink: "#210842"
  on-violet: "#ffffff"
  on-violet-2: "#dccbf6"
  light-ground: "#f1e8fd"
  light-card: "#ffffff"
  light-text-2: "#503a72"
  light-text-3: "#67528a"
  dark-ground: "#1f0a3c"
  dark-card: "#2b1150"
  dark-text: "#fbf7ff"
  dark-text-2: "#d3c1ee"
typography:
  display:
    fontFamily: "'Young Serif', Georgia, serif"
    fontSize: "clamp(46px, 6.7vw, 96px)"
    fontWeight: 400
    lineHeight: 0.98
    letterSpacing: "-0.03em"
  headline:
    fontFamily: "'Young Serif', Georgia, serif"
    fontSize: "clamp(38px, 5.4vw, 76px)"
    fontWeight: 400
    lineHeight: 1.02
    letterSpacing: "-0.025em"
  body:
    fontFamily: "Geist, -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, sans-serif"
    fontSize: "17px"
    fontWeight: 400
    lineHeight: 1.55
rounded:
  button: "14px"
  button-lg: "18px"
  window: "22px"
  field: "36px"
spacing:
  gutter: "32px"
  gutter-mobile: "20px"
  wrap: "1280px"
components:
  button-primary:
    backgroundColor: "{colors.saffron}"
    textColor: "{colors.ink}"
    rounded: "{rounded.button}"
    height: "46px"
  button-primary-lg:
    backgroundColor: "{colors.saffron}"
    textColor: "{colors.ink}"
    rounded: "{rounded.button-lg}"
    height: "60px"
---

# Design System: WebGenie (website)

Scope: the marketing site in `website/` (home, guide, privacy, changelog). The extension's own UI in `pages/` shares the serif through `chrome-extension/public/tokens.css`. Its default theme, Lamplight, is warm gold on near-black or warm paper; the Genie theme (id `violet`) wears this site's violet and saffron; its layout is its own. Tokens are custom properties in `website/src/styles/site.css`; light is `:root`, dark overrides it under `prefers-color-scheme: dark`. There is no toggle.

## Overview

The lamp is the brand, so it is large, and its smoke is the site's one authored piece of motion. The page is built from whole fields of colour, not cards on a neutral: violet opening, lilac middle, a night section for where WebGenie stops, violet again at the close. The hero, the night section and the footer look the same in both schemes; only the lilac middle turns dark.

## Colors

- **Violet**: the hero, the close, the header bar, the board behind the panel pictures.
- **Saffron**: the action, the second half of the headline, headings on night, and the Research field. It is also the action colour of the extension's Genie theme in the dark.
- **Night**: only "Where it stops" and the footer.
- **Lilac** (dark scheme: deep violet): everything between.

Text on saffron is always ink. Body text keeps at least 4.5:1.

## Typography

Young Serif at its one weight for headlines, step names, the request box and the list of providers. Geist for everything else. Both self-hosted. Nothing sits above a heading as a small label.

## Components

- **Smoke** (`src/scripts/smoke.js`): a small WebGL 2 fluid simulation. It pours from the lamp's spout; a slight trail follows the pointer, and a click makes a small puff. It is faint and slow, and it never goes over the browser window. Runs only while on screen, softens and then stops on a weak machine, and is one still picture with reduced motion.
- **Browser window**: six recordings of the real extension on live public websites, made by `website/record-demos.mjs`, behind the window's own tabs. The address bar and a phone's view follow `public/assets/demos.json`. The caption says the AI's replies were written in advance; it must stay while that is true. They advance on their own until paused, and start paused with reduced motion. A phone shows a slice that moves to where WebGenie is acting.
- **Request box**: real example requests typed out; a click on one stops the rotation.
- **Walk**: four steps scroll past while the picture stays. Below 961px, and without the script, each picture sits under its step.
- **Fields**: Research, Parallel and Normal, each a block of its own colour and size.
- **Route**: your browser, a wire, your AI service, with "WebGenie server" struck through.
- **Questions**: native `details`.

## Do and don't

- Do show the real panel, the real settings and real recordings.
- Do keep the honest caption under the demos, and the beta badge while it is beta.
- Don't add ratings, user counts, scores or testimonials.
- Don't use gradient text, glass, small labels above headings or grids of identical cards.
- Don't request anything from another site.
