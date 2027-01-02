---
name: WebGenie (website)
description: Quiet near-white and neutral near-black; gold is the accent, with violet only in the light scheme. A serif that speaks and a sans that explains.
colors:
  night: "#0f0f0e"
  gold: "#f2c069"
  ink: "#1c1330"
  on-night: "#f5f3ee"
  on-night-2: "#b2aea6"
  light-ground: "#faf9fc"
  light-card: "#ffffff"
  light-band: "#f4f1f9"
  light-text: "#221a33"
  light-text-2: "#5b5270"
  light-accent: "#6b3cc0"
  dark-ground: "#121211"
  dark-card: "#1a1a18"
  dark-band: "#171716"
  dark-text: "#f2f0ea"
  dark-text-2: "#b2aea6"
  dark-accent: "#e8c88e"
typography:
  display:
    fontFamily: "'Young Serif', Georgia, serif"
    fontSize: "clamp(40px, 5.3vw, 74px)"
    fontWeight: 400
    lineHeight: 1.06
    letterSpacing: "-0.024em"
  headline:
    fontFamily: "'Young Serif', Georgia, serif"
    fontSize: "clamp(33px, 4vw, 54px)"
    fontWeight: 400
    lineHeight: 1.1
    letterSpacing: "-0.02em"
  body:
    fontFamily: "Geist, -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, sans-serif"
    fontSize: "17px"
    fontWeight: 400
    lineHeight: 1.6
rounded:
  button: "99px"
  window: "16px"
  card: "28px"
spacing:
  gutter: "32px"
  gutter-mobile: "20px"
  wrap: "1160px"
components:
  button-primary:
    backgroundColor: "{colors.gold}"
    textColor: "#2b1a06"
    rounded: "{rounded.button}"
    height: "44px"
  button-primary-lg:
    backgroundColor: "{colors.gold}"
    textColor: "#2b1a06"
    rounded: "{rounded.button}"
    height: "52px"
---

# Design System: WebGenie (website)

Scope: the marketing site in `website/` (home, guide, privacy, changelog). The extension's own UI in `pages/` shares the serif through `chrome-extension/public/tokens.css`. Its default theme, Lamplight, is warm gold on near-black or warm paper; the Genie theme (id `violet`) wears the lamp's violet and saffron; its layout is its own. Tokens are custom properties in `website/src/styles/site.css`; light is `:root`, dark overrides it under `prefers-color-scheme: dark`. There is no toggle.

## Overview

Calm and easy on the eyes. The app icon stands above the words, centred, and the smoke behind the pointer is the site's one authored piece of motion. Surfaces are near-neutral with fine lines and soft shadows; colour comes from a faint warm glow, gold for the action, and the product's own pictures. The hero, the close, the header bar and the footer are night in both schemes; everything between follows the visitor's setting.

## Colors

- **Night**: the hero, the close, the header bar and the footer.
- **Gold**: the action and the second half of the headline. Nothing larger than a button is filled with it.
- **Violet**: links, small marks and the glow behind the panel pictures, in the light scheme only. Night and the dark scheme are neutral: no violet grounds or glows.
- **Ground, card, band**: everything between; the band sets "Where it stops" apart.

Text on gold is always dark brown. Body text keeps at least 4.5:1.

## Typography

Young Serif at its one weight for headlines, step names and the request box. Geist for everything else. Both self-hosted. Nothing sits above a heading as a small label.

## Components

- **Smoke** (`src/scripts/smoke.js`): a small WebGL 2 fluid simulation. A slight trail follows the pointer, and a click makes a small puff. It is faint and slow, and it never goes over the browser window. Runs only while on screen, softens and then stops on a weak machine, and is off with reduced motion.
- **Browser window**: four recordings of the real extension doing real tasks with a real model on live public websites, made by `website/record-demos.mjs`, behind the window's own tabs. The address bar and a phone's view follow `public/assets/demos.json`. The window shows how much the waiting is sped up and the caption gives the real times; both must stay. They advance on their own until paused, and start paused with reduced motion. A phone shows a slice that moves to where WebGenie is acting.
- **Film**: the 65-second launch film, "Just tell your browser what to do" (`public/assets/launch.mp4`) opens over the page from the hero, with its sound. Without the script the link opens the file.
- **Request box**: real example requests typed out; a click on one stops the rotation.
- **Walk**: four steps scroll past while the picture stays. Below 961px, and without the script, each picture sits under its step.
- **Fields**: Research and Parallel side by side with their panels, Normal as one line under them.
- **Route**: your browser, a wire, your AI service, with "WebGenie server" struck through.
- **Questions**: native `details`.

## Do and don't

- Do show the real panel, the real settings and real recordings.
- Do keep the honest caption under the demos, and the beta badge while it is beta.
- Don't add ratings, user counts, scores or testimonials.
- Don't use gradient text, glass, small labels above headings or grids of identical cards.
- Don't request anything from another site.
