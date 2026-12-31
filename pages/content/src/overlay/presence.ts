/**
 * The on-page agent presence overlay.
 *
 * Everything the agent draws on a page lives in one shadow root under one fixed, click-through host:
 * a cursor that glides to the element the agent is about to touch, a press ripple, a halo in the
 * element's own shape, a typing caret, a goal chip, the status capsule and the ambient border.
 *
 * They are one piece of design, not seven: the tokens below — one type scale, one radius scale, one
 * glass, one shadow, three durations and two easings — are the only values any of them may use, so
 * the overlay reads as a single object sitting above whatever page it happens to be on.
 *
 * It is decoration only. The host takes no pointer events, moves no page element and is hidden from
 * the accessibility tree, so it can never change what the agent clicks or what it reads.
 */
import {
  aimPlan,
  aimPoint,
  caretTrack,
  chipPlacement,
  clampPoint,
  arcPath,
  exactPoint,
  glideMs,
  haloBox,
  isQuestion,
  motion,
  ringOffset,
  SOFT_EASING,
  stageColors,
  stageForAction,
  statusLine,
  TRAVEL_EASING,
  travelMotion,
  truncateGoal,
} from './core';
import type { ActionKind, Point, Rect, ThemeRgb, WorkflowStage } from './core';

/** The overlay's own words, in the browser's language (packages/i18n). Empty once the extension was updated under an open page. */
const say = (key: string, value?: string): string => globalThis.chrome?.i18n?.getMessage(key, value) ?? '';

export const HOST_ID = 'webgenie-agent-overlay';
/** The attribute the harness sets while it captures the page; the overlay vanishes with no transition. */
export const CAPTURE_ATTRIBUTE = 'data-webgenie-capture';

/** Below the very top of the stack, so a page's own modal or toast still sits above the decoration. */
const HOST_Z_INDEX = 2147483000;
const RING_RADIUS = 9;
const RING_CIRCUMFERENCE = 2 * Math.PI * RING_RADIUS;
/** How long the chip lingers after the cursor stops. */
const CHIP_REST_MS = 2400;
/** How long the capsule stays open after the last sign of life before it collapses to a dot. */
const CAPSULE_IDLE_MS = 120_000;
/** The longest glide to a target; a short hop takes less (`glideMs`). It reads as a hand moving and holds nothing up. */
const TRAVEL_MS = 420;
/** A correction on arrival: the background waits 100 ms for it before it presses. */
const CORRECT_MS = 120;
/** How long the field being typed in stays lit. */
const TYPE_MS = 900;
/** How long a clicked element stays lit: long enough to see what was clicked. */
const CLICK_HALO_MS = 900;
/** The motion smear is drawn at this length and stretched to the distance actually travelled. */
const SMEAR_LENGTH = 90;

/** The three durations everything in the overlay is allowed to take. */
const FAST = 200;
const MEDIUM = 320;
const SLOW = 560;

const CSS = `
:host-context([${CAPTURE_ATTRIBUTE}="1"]) { display: none !important; }

:host {
  /* One type scale, one radius scale, one glass, one shadow — the whole overlay draws from these. */
  --wg-font: 500 13px/1 -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, Helvetica, Arial, sans-serif;
  --wg-font-sm: 500 11.5px/1 -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, Helvetica, Arial, sans-serif;
  --wg-radius: 12px;
  --wg-ink: #eef1f6;
  --wg-glass: rgba(24, 20, 31, 0.9);
  --wg-blur: blur(22px) saturate(180%);
  /* A hairline, a top light and a lift — the same three on every surface. */
  --wg-surface:
    inset 0 0 0 1px rgba(255, 255, 255, 0.11),
    inset 0 1px 0 rgba(255, 255, 255, 0.11),
    0 8px 24px -6px rgba(16, 10, 22, 0.34),
    0 1px 3px rgba(16, 10, 22, 0.18);
}

* { box-sizing: border-box; }

/* ── Ambient border ─────────────────────────────────────────────────────── */
/* Light resting along the window's edges, never a frame drawn on it: two pools of colour, one of each theme hue,
   drift slowly round the page. The mask is still (a bright hairline at the very edge that falls away inside forty
   pixels); only the conic square behind it turns, and a turning transform costs the page nothing. */
.border {
  position: absolute;
  inset: 0;
  overflow: hidden;
  opacity: 0;
  transition: opacity 900ms ${SOFT_EASING};
  --wg-fall: #000 0, #000 1.5px, rgba(0, 0, 0, 0.44) 2.5px, rgba(0, 0, 0, 0.27) 8px, rgba(0, 0, 0, 0.12) 18px, rgba(0, 0, 0, 0.04) 30px, transparent 44px;
  -webkit-mask: linear-gradient(to right, var(--wg-fall)), linear-gradient(to left, var(--wg-fall)), linear-gradient(to bottom, var(--wg-fall)), linear-gradient(to top, var(--wg-fall));
  mask: linear-gradient(to right, var(--wg-fall)), linear-gradient(to left, var(--wg-fall)), linear-gradient(to bottom, var(--wg-fall)), linear-gradient(to top, var(--wg-fall));
}
.border.on { opacity: 1; }
.frame { position: absolute; inset: 0; }
.border.on .frame { animation: breathe calc(var(--wg-speed, 4s) * 1.3) ease-in-out infinite; }
@keyframes breathe { 0%, 100% { opacity: 0.8; } 50% { opacity: 1; } }
.frame::before, .rim::before {
  content: "";
  position: absolute;
  left: 50%;
  top: 50%;
  aspect-ratio: 1;
  background: conic-gradient(from 0deg,
    rgba(var(--wg-a), 0.26) 0%, rgba(var(--wg-a), 0.7) 12%, rgb(var(--wg-a)) 21%, rgba(var(--wg-a), 0.6) 32%,
    rgba(var(--wg-b), 0.26) 48%, rgba(var(--wg-b), 0.7) 62%, rgb(var(--wg-b)) 71%, rgba(var(--wg-b), 0.6) 82%, rgba(var(--wg-a), 0.26) 100%);
  animation: orbit calc(var(--wg-speed, 4s) * 3) linear infinite;
}
/* A turning square covers the window at every angle once its side is the window's diagonal: at most 141.5vmax. */
.frame::before { width: 142vmax; margin: -71vmax 0 0 -71vmax; }
/* Both keep turning while faded out otherwise, a layer larger than the window redrawn for nothing. */
.border:not(.on) .frame::before, .capsule:not(.on) .rim::before { animation-play-state: paused; }
@keyframes orbit { to { transform: rotate(360deg); } }
/* The same ring, closed around the status capsule. */
.rim {
  position: absolute;
  inset: 0;
  padding: 1.5px;
  border-radius: inherit;
  overflow: hidden;
  pointer-events: none;
  -webkit-mask: linear-gradient(#000 0 0) content-box, linear-gradient(#000 0 0);
  -webkit-mask-composite: xor;
  mask: linear-gradient(#000 0 0) content-box exclude, linear-gradient(#000 0 0);
}
.rim::before { width: 520px; margin: -260px 0 0 -260px; }

/* ── Target halo: the element's own shape, lit from behind ──────────────── */
.halo {
  position: absolute;
  opacity: 0;
  background: rgba(var(--wg-b), 0.09);
  box-shadow:
    0 0 0 1.5px rgba(var(--wg-a), 0.95),
    0 0 0 5px rgba(var(--wg-a), 0.2),
    0 6px 26px rgba(var(--wg-a), 0.34);
}

/* ── Press ripple ───────────────────────────────────────────────────────── */
.ripple {
  position: absolute;
  width: 96px;
  height: 96px;
  margin: -48px 0 0 -48px;
  border-radius: 50%;
  opacity: 0;
  border: 1.5px solid rgba(var(--wg-a), 0.95);
  background: radial-gradient(circle, rgba(var(--wg-b), 0) 30%, rgba(var(--wg-b), 0.26) 70%);
}

/* ── Typing caret ───────────────────────────────────────────────────────── */
.caret {
  position: absolute;
  width: 2px;
  border-radius: 1px;
  opacity: 0;
  background: rgb(var(--wg-b));
  box-shadow: 0 0 5px rgba(var(--wg-a), 0.95), 0 0 13px rgba(var(--wg-a), 0.5);
}
.caret.on { animation: blink 1.1s steps(1, end) infinite; }
@keyframes blink { 0%, 58% { opacity: 1; } 59%, 100% { opacity: 0.3; } }

/* ── Cursor ─────────────────────────────────────────────────────────────── */
/* Nested layers, each owning exactly one transform, so nothing has to compose a matrix by hand:
   .cursor travels, .float breathes, .tilt leans into the direction of travel, .body presses, and the
   smear behind them all points back down the path. Only transform and opacity ever change.
   Layer (0, 0) is the pointer's tip, so every one of them pivots about the tip. */
.cursor {
  position: absolute;
  top: 0;
  left: 0;
  opacity: 0;
  transition: opacity ${MEDIUM}ms ${SOFT_EASING};
  will-change: transform;
}
.cursor.on { opacity: 1; }
.float, .tilt, .body { display: block; transform-origin: 1px 1px; }
.cursor.idle .float { animation: breath 4.8s ease-in-out infinite; }
/* The hand is never perfectly still: a barely-there rise and swell, not a bob. */
@keyframes breath {
  0%, 100% { transform: translate3d(0, 0, 0) scale(1); }
  50% { transform: translate3d(0, -1.6px, 0) scale(1.035); }
}

/* The contact shadow: the pointer floats a little above the page, and lands when it presses. */
.shadow {
  position: absolute;
  left: -6px;
  top: 12px;
  width: 28px;
  height: 13px;
  border-radius: 50%;
  background: radial-gradient(ellipse at center, rgba(16, 10, 22, 0.17), rgba(16, 10, 22, 0) 70%);
  transform: translate3d(3px, 5px, 0);
  transition: transform ${FAST}ms ${SOFT_EASING}, opacity ${FAST}ms ${SOFT_EASING};
}
.cursor.press .shadow { transform: translate3d(1px, 1px, 0) scale(0.62); opacity: 0.85; }

/* A little light carried under the hand, falling off long before the eye can find its edge. */
.glow {
  position: absolute;
  left: -22px;
  top: -20px;
  width: 64px;
  height: 64px;
  border-radius: 50%;
  background: radial-gradient(circle, rgba(var(--wg-a), 0.3), rgba(var(--wg-a), 0.13) 34%, rgba(var(--wg-a), 0.03) 56%, rgba(var(--wg-a), 0) 70%);
  transition: opacity ${MEDIUM}ms ${SOFT_EASING}, transform ${MEDIUM}ms ${SOFT_EASING};
}
.cursor.press .glow { transform: scale(0.7); }

/* Motion trail: a tapering ribbon drawn pointing right from the tip, then rotated back along the path it came from. */
.smear {
  position: absolute;
  left: 0;
  top: -5px;
  width: ${SMEAR_LENGTH}px;
  height: 10px;
  opacity: 0;
  transform-origin: 0 50%;
  clip-path: polygon(0 0, 100% 46%, 100% 54%, 0 100%);
  background: linear-gradient(to right, rgba(var(--wg-a), 0.75), rgba(var(--wg-b), 0.35) 45%, rgba(var(--wg-b), 0));
  filter: blur(1.2px);
}

/* The pointer's tip lands on (0, 0) of its layer, which is the point the agent is acting on. */
.arrow {
  display: block;
  margin: -2px 0 0 -2px;
  /* The first shadow is the edge: without it the white rim disappears on a white page. */
  filter: drop-shadow(0 0 0.7px rgba(20, 14, 24, 0.7)) drop-shadow(0 2px 3px rgba(20, 14, 24, 0.28));
}

/* ── Goal chip ──────────────────────────────────────────────────────────── */
.chip {
  position: absolute;
  max-width: 268px;
  padding: 4px 12px;
  border-radius: var(--wg-radius);
  font: var(--wg-font);
  line-height: 1.5;
  letter-spacing: -0.05px;
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
  color: var(--wg-ink);
  background: var(--wg-glass);
  backdrop-filter: var(--wg-blur);
  -webkit-backdrop-filter: var(--wg-blur);
  box-shadow: var(--wg-surface), 0 0 24px rgba(var(--wg-a), 0.16);
  opacity: 0;
  transition: opacity ${MEDIUM}ms ${SOFT_EASING};
}
.chip.on { opacity: 1; }

/* ── Status capsule ─────────────────────────────────────────────────────── */
.capsule {
  position: absolute;
  bottom: 24px;
  left: 50%;
  display: flex;
  align-items: center;
  gap: 10px;
  height: 40px;
  max-width: min(440px, 64vw);
  padding: 0 18px 0 9px;
  border-radius: 20px;
  color: var(--wg-ink);
  font: var(--wg-font);
  letter-spacing: -0.05px;
  white-space: nowrap;
  overflow: hidden;
  background: linear-gradient(135deg, rgba(var(--wg-b), 0.08), rgba(var(--wg-a), 0.02) 60%), var(--wg-glass);
  backdrop-filter: var(--wg-blur);
  -webkit-backdrop-filter: var(--wg-blur);
  box-shadow: var(--wg-surface), 0 0 30px rgba(var(--wg-a), 0.18);
  opacity: 0;
  transform: translate3d(-50%, 130%, 0);
  transition:
    opacity ${MEDIUM}ms ${SOFT_EASING},
    transform ${SLOW}ms ${TRAVEL_EASING},
    max-width ${SLOW}ms ${SOFT_EASING},
    padding ${SLOW}ms ${SOFT_EASING},
    gap ${SLOW}ms ${SOFT_EASING};
}
.capsule.on { opacity: 1; transform: translate3d(-50%, 0, 0); }
/* Collapsed, it is exactly the ring in a circle the same height as the open capsule. */
.capsule.tiny { max-width: 40px; padding: 0 9px; gap: 0; }
.capsule .text {
  display: flex;
  align-items: baseline;
  gap: 8px;
  min-width: 0;
  opacity: 1;
  transition: opacity ${FAST}ms ${SOFT_EASING};
}
.capsule.tiny .text { opacity: 0; }
/* Room for the tails of g, p and y, which a line exactly as tall as the type cuts off. */
.capsule .label { overflow: hidden; text-overflow: ellipsis; line-height: 1.5; }
/* The step count is support, not headline: smaller, quieter, and gone when there is no limit. */
.capsule .count {
  flex: none;
  font: var(--wg-font-sm);
  font-variant-numeric: tabular-nums;
  color: rgba(238, 241, 246, 0.66);
}
.capsule .count:empty { display: none; }
.ring { display: block; flex: none; width: 22px; height: 22px; transform: rotate(-90deg); }
.ring .track { fill: none; stroke: rgba(255, 255, 255, 0.14); stroke-width: 2; }
.ring .fill {
  fill: none;
  stroke: rgb(var(--wg-b));
  stroke-width: 2;
  stroke-linecap: round;
  stroke-dasharray: ${RING_CIRCUMFERENCE.toFixed(2)};
  filter: drop-shadow(0 0 4px rgba(var(--wg-a), 0.85));
  transition: stroke-dashoffset ${SLOW}ms ${SOFT_EASING};
}
.ring .pip {
  fill: rgb(var(--wg-b));
  filter: drop-shadow(0 0 4px rgba(var(--wg-a), 0.85));
  animation: pip 2.4s ease-in-out infinite;
}
/* Finished: the dot becomes a tick and the ring closes. */
.ring .tick { fill: none; stroke: rgb(var(--wg-b)); stroke-width: 2; stroke-linecap: round; stroke-linejoin: round; stroke-dasharray: 12; stroke-dashoffset: 12; transform: rotate(90deg); transform-origin: 11px 11px; }
.capsule.finished .tick { stroke-dashoffset: 0; transition: stroke-dashoffset ${MEDIUM}ms ${SOFT_EASING}; }
.capsule.finished .pip { display: none; }
.capsule.finished .fill { stroke-dashoffset: 0; }
/* Waiting for the person: the one state that asks for something, so the one that stands out. */
.capsule.yours { background: linear-gradient(135deg, rgba(var(--wg-a), 0.34), rgba(var(--wg-a), 0.14) 70%), var(--wg-glass); }
.capsule.on.yours { max-width: min(680px, 86vw); }
.capsule .yours-tag { display: none; flex: none; line-height: 1.5; color: rgb(var(--wg-b)); font-weight: 600; }
.capsule.yours .yours-tag { display: inline; }
@keyframes pip { 0%, 100% { opacity: 0.5; } 50% { opacity: 1; } }

/* ── Less motion: everything still happens, nothing travels ─────────────── */
@media (prefers-reduced-motion: reduce) {
  .chip, .capsule { transition-property: opacity; }
  .border.on .frame, .cursor.idle .float, .caret.on, .ring .pip, .frame::before, .rim::before { animation: none; }
  .shadow, .glow { transition: none; }
  .smear { display: none; }
}
`;

/**
 * The pointer: a slim arrowhead held the way a hand holds it, in the overlay's own dark ink so it stays sharp on a pale
 * page, rimmed in white so it stays sharp on a dark one, with the theme's two colours lit inside it. The corners are
 * rounded by explicit fillets (a round stroke join wide enough to do it would fill the notch). The tip sits at
 * (1.6, 1.6), which `.arrow`'s negative margin pulls onto the point the agent is acting on.
 */
const ARROW_PATH =
  'M2.6 1.9 L17.3 7.6 Q18.9 8.2 17.4 8.9 L11.6 11.3 Q11.1 11.5 10.9 12 L8.5 17.6 Q7.8 19.1 7.3 17.5 L1.9 2.6 Q1.6 1.5 2.6 1.9 Z';
const ARROW = `
<svg class="arrow" width="28" height="28" viewBox="0 0 20 20" xmlns="http://www.w3.org/2000/svg">
  <defs>
    <linearGradient id="wgSkin" x1="0.05" y1="0.05" x2="0.75" y2="0.75">
      <stop offset="0.12" stop-color="#1b1622"/>
      <stop offset="0.42" style="stop-color: color-mix(in oklab, #1b1622 62%, rgb(var(--wg-b)))"/>
      <stop offset="0.8" style="stop-color: rgb(var(--wg-b))"/>
      <stop offset="1" style="stop-color: rgb(var(--wg-a))"/>
    </linearGradient>
  </defs>
  <path d="${ARROW_PATH}" fill="url(#wgSkin)" stroke="#ffffff" stroke-width="1.5" stroke-linejoin="round" paint-order="stroke"/>
</svg>`;

interface StatusUpdate {
  active: boolean;
  stage?: WorkflowStage;
  status?: string;
  step?: number;
  stepLimit?: number;
  showBorder?: boolean;
  showCapsule?: boolean;
  theme?: ThemeRgb;
}

interface ActionUpdate {
  kind: ActionKind;
  rect?: Rect;
  goal?: string;
}

/** What `play` substitutes when the viewer asked for less motion: the beat still happens, in place. */
const FADE_IN_PLACE: Keyframe[] = [{ opacity: 0 }, { opacity: 0.85 }, { opacity: 0 }];

export class Presence {
  private readonly host: HTMLElement;
  private readonly root: ShadowRoot;
  private readonly border: HTMLElement;
  private readonly halo: HTMLElement;
  private readonly ripple: HTMLElement;
  private readonly caret: HTMLElement;
  private readonly cursor: HTMLElement;
  private readonly tilt: HTMLElement;
  private readonly body: HTMLElement;
  private readonly smear: HTMLElement;
  private readonly chip: HTMLElement;
  private readonly capsule: HTMLElement;
  private readonly label: HTMLElement;
  private readonly count: HTMLElement;
  private readonly ringFill: SVGCircleElement;
  private readonly reduceQuery = matchMedia('(prefers-reduced-motion: reduce)');

  private chipTimer: ReturnType<typeof setTimeout> | null = null;
  private capsuleTimer: ReturnType<typeof setTimeout> | null = null;
  private restTimer: ReturnType<typeof setTimeout> | null = null;
  private typeTimer: ReturnType<typeof setTimeout> | null = null;
  private running: Animation[] = [];
  /** The glide in progress, if any. */
  private flight: Animation | null = null;
  /** Null until the first paint, so the very first stage always writes its colours. */
  private stage: WorkflowStage | null = null;
  private theme: ThemeRgb | undefined;
  private themeKey = '';
  /** Where the cursor is resting. Null before its first appearance, so it arrives instead of flying in. */
  private point: Point | null = null;
  /** The kind of the action in flight, so a corrected position lands the way that action would have. */
  private kind: ActionKind | null = null;

  constructor(parent: Element) {
    this.host = document.createElement('div');
    this.host.id = HOST_ID;
    // Decoration for the person watching: never part of the page the agent reads, and never a pointer target.
    this.host.setAttribute('aria-hidden', 'true');
    this.host.style.cssText = `position:fixed;inset:0;pointer-events:none;z-index:${HOST_Z_INDEX};border:0;margin:0;padding:0;background:none;`;

    this.root = this.host.attachShadow({ mode: 'open' });
    this.root.innerHTML = `
      <style>${CSS}</style>
      <div class="border"><i class="frame"></i></div>
      <div class="halo"></div>
      <div class="caret"></div>
      <div class="ripple"></div>
      <div class="cursor">
        <span class="smear"></span>
        <span class="float">
          <span class="shadow"></span>
          <span class="glow"></span>
          <span class="tilt"><span class="body">${ARROW}</span></span>
        </span>
      </div>
      <div class="chip"></div>
      <div class="capsule">
        <i class="rim"></i>
        <svg class="ring" viewBox="0 0 22 22" aria-hidden="true">
          <circle class="track" cx="11" cy="11" r="${RING_RADIUS}"></circle>
          <circle class="fill" cx="11" cy="11" r="${RING_RADIUS}" stroke-dashoffset="${RING_CIRCUMFERENCE}"></circle>
          <circle class="pip" cx="11" cy="11" r="2.6"></circle>
          <path class="tick" d="M7.4 11.3 L10 13.8 L14.8 8.6"></path>
        </svg>
        <span class="text"><span class="yours-tag"></span><span class="label"></span><span class="count"></span></span>
      </div>`;

    const pick = <T extends Element>(selector: string) => this.root.querySelector(selector) as T;
    pick('.yours-tag').textContent = say('overlay_answer');
    this.border = pick('.border');
    this.halo = pick('.halo');
    this.ripple = pick('.ripple');
    this.caret = pick('.caret');
    this.cursor = pick('.cursor');
    this.tilt = pick('.tilt');
    this.body = pick('.body');
    this.smear = pick('.smear');
    this.chip = pick('.chip');
    this.capsule = pick('.capsule');
    this.label = pick('.label');
    this.count = pick('.count');
    this.ringFill = pick<SVGCircleElement>('.ring .fill');

    this.paint('researching');
    parent.append(this.host);
  }

  /** False once the page has thrown the overlay away: some sites replace the whole document's content. */
  get attached(): boolean {
    return this.host.isConnected;
  }

  private get reduced(): boolean {
    return this.reduceQuery.matches;
  }

  private get viewport() {
    return { width: window.innerWidth, height: window.innerHeight };
  }

  /** One colour for the cursor, the halo, the caret, the capsule and the border. */
  private paint(stage: WorkflowStage): void {
    if (stage === this.stage) return;
    this.stage = stage;
    const colors = stageColors(stage, this.theme);
    this.host.style.setProperty('--wg-a', colors.primary);
    this.host.style.setProperty('--wg-b', colors.secondary);
    this.host.style.setProperty('--wg-speed', colors.speed);
    // The light round the window keeps its theme and pace through the work: turning green, red and back at every small
    // step it flickered the whole page. Only a wait, for the page or the person, is seen there.
    const ambient = stageColors(stage === 'waiting' ? 'waiting' : 'comparing', this.theme);
    this.border.style.setProperty('--wg-a', ambient.primary);
    this.border.style.setProperty('--wg-b', ambient.secondary);
    this.border.style.setProperty('--wg-speed', '4s');
  }

  /**
   * Plays a decoration, tracked so a task that ends mid-animation leaves nothing running.
   *
   * `reducedFrames` is what runs instead when the viewer asked for less motion: a fade in place for
   * anything that would otherwise travel, or `null` for the movement-only flourishes that should
   * simply not happen at all.
   */
  private play(
    element: Element,
    frames: Keyframe[],
    ms: number,
    easing = SOFT_EASING,
    reducedFrames: Keyframe[] | null = FADE_IN_PLACE,
  ): Animation | null {
    if (this.reduced && reducedFrames === null) return null;
    const animation = element.animate(this.reduced ? reducedFrames! : frames, {
      duration: motion(this.reduced, ms),
      easing,
      fill: 'none',
    });
    this.running.push(animation);
    animation.finished
      .catch(() => undefined)
      .finally(() => {
        this.running = this.running.filter(other => other !== animation);
      });
    return animation;
  }

  private cancelRunning(): void {
    for (const animation of this.running.splice(0)) animation.cancel();
  }

  // -------------------------------------------------------------------------
  // Status: border, capsule, progress ring
  // -------------------------------------------------------------------------

  setStatus(update: StatusUpdate): void {
    if (update.theme && update.theme.primary.join() + update.theme.secondary.join() !== this.themeKey) {
      this.theme = update.theme;
      this.themeKey = update.theme.primary.join() + update.theme.secondary.join();
      // Repaint the current stage in the new colours.
      const current = this.stage;
      this.stage = null;
      if (current) this.paint(current);
    }
    if (update.stage) this.paint(update.active ? update.stage : 'idle');
    this.border.classList.toggle('on', update.active && (update.showBorder ?? true));

    const showCapsule = update.active && (update.showCapsule ?? true);
    this.capsule.classList.toggle('on', showCapsule);
    // The last words stay while the capsule fades out, instead of turning into "Reading the page" as it ends.
    if (update.active) {
      const words = truncateGoal(statusLine(update.status) || this.stageWord(update.stage), 64);
      if (words !== this.label.textContent) {
        this.label.textContent = words;
        this.play(this.label, [{ opacity: 0, transform: 'translateY(5px)' }, { opacity: 1, transform: 'none' }], MEDIUM, SOFT_EASING, [{ opacity: 0 }, { opacity: 1 }]);
      }
      this.capsule.classList.toggle('finished', update.stage === 'completed');
      // Where to answer is the part a person looking at the page does not know.
      this.capsule.classList.toggle('yours', isQuestion(update.status));
      // Only the step it is on: "3/50" read as 47 steps still to come, when 50 is just the limit.
      const counted = update.stepLimit && update.stepLimit > 0 && update.step !== undefined && update.step >= 0;
      this.count.textContent = counted && update.step! > 0 && update.stage !== 'completed' && !isQuestion(update.status) ? say('overlay_step', String(update.step)) : '';
      this.ringFill.setAttribute(
        'stroke-dashoffset',
        String(ringOffset(update.step, update.stepLimit, RING_CIRCUMFERENCE)),
      );
    } else {
      this.cursor.classList.remove('on', 'idle', 'press');
      this.chip.classList.remove('on');
      this.caret.classList.remove('on');
      this.caret.style.opacity = '0';
      // The next task's cursor fades in where it is needed instead of streaking in from the last target.
      this.point = null;
      this.cancelRunning();
    }
    this.wake(showCapsule);
  }

  /**
   * The capsule always says what the agent is doing while a task runs: a bare dot with no word told the person nothing
   * (a live run sat on a circle for a whole planning pause). It shrinks to a dot only after a long silence.
   */
  private wake(showCapsule: boolean): void {
    if (this.capsuleTimer) clearTimeout(this.capsuleTimer);
    this.capsuleTimer = null;
    this.capsule.classList.remove('tiny');
    // A question stays readable for as long as it waits.
    if (!showCapsule || this.capsule.classList.contains('yours')) return;
    this.capsuleTimer = setTimeout(() => this.capsule.classList.add('tiny'), CAPSULE_IDLE_MS);
  }

  /** The word the capsule falls back to, so it is never a label-less dot. */
  private stageWord(stage: WorkflowStage | undefined): string {
    const words: Partial<Record<WorkflowStage, string>> = {
      researching: 'doing_reading',
      typing: 'overlay_typing',
      clicking: 'doing_clicking',
      waiting: 'overlay_waitingPage',
      planning: 'overlay_planning',
      comparing: 'overlay_comparing',
      completed: 'overlay_done',
      error: 'overlay_error',
      idle: 'overlay_idle',
    };
    return say(words[stage ?? 'researching'] ?? 'overlay_working');
  }

  // -------------------------------------------------------------------------
  // Action: cursor, halo, ripple, caret, chip
  // -------------------------------------------------------------------------

  act({ kind, rect, goal }: ActionUpdate): void {
    const viewport = this.viewport;
    this.kind = kind;
    this.paint(stageForAction(kind));
    this.wake(this.capsule.classList.contains('on'));
    if (this.typeTimer) clearTimeout(this.typeTimer);
    this.typeTimer = null;
    // The caret belongs to the field being typed: any other action takes it off the page, or it blinks on in a field
    // the agent has already left (a click after typing left one behind).
    if (kind !== 'type') {
      this.caret.classList.remove('on');
      this.caret.style.opacity = '0';
    }

    this.cursor.classList.add('on');
    this.cursor.classList.remove('idle');

    // Typing starts at the head of the field, not its middle: the pointer has to be where the first
    // character goes before it can walk along with the rest of them.
    const track = kind === 'type' && rect ? caretTrack(rect, viewport) : null;
    // Nothing to point at: the hand rests where it last worked instead of flying to the middle of the page.
    const point = !rect && this.point && kind !== 'scroll' ? clampPoint(this.point, viewport) : aimPoint(kind, rect, viewport);
    this.glide(point);
    this.showChip(goal, point, rect);

    if (rect) this.showHalo(rect, track ? TRAVEL_MS + TYPE_MS : CLICK_HALO_MS);
    // A click is pressed when the gesture reaches the element (aimAt), at the point it really clicks. An action the
    // page refuses sends no pointer, so the cursor never presses something that was not clicked.
    if (track) this.type();

    // Back to a slow breath once the action has had its moment, so a thinking agent still looks alive.
    const rest = track ? TRAVEL_MS + TYPE_MS + 220 : 900;
    if (this.restTimer) clearTimeout(this.restTimer);
    this.restTimer = setTimeout(() => this.cursor.classList.add('idle'), rest);
  }

  /**
   * The element's real position, sent when the gesture reaches it. The action scrolls the element into view after
   * the page read the cursor was aimed from, so without this the cursor presses where the element used to be.
   * A short correction, not a new flight: the action is already under way.
   */
  aimAt(rect: Rect, at?: Point): void {
    if (!this.kind || !this.cursor.classList.contains('on')) return;
    const { point, track } = aimPlan(this.kind, rect, this.viewport);
    // The click goes to `at` when the page says where; the cursor is drawn there, not on the box's centre.
    const landing = at ? exactPoint(at, this.viewport) : point;
    this.glide(landing, CORRECT_MS);
    // A form is one action with many fields: its words travel along from field to field.
    if (this.chip.classList.contains('on')) this.placeChip(landing, rect);
    if (this.kind === 'click' && at) this.press(landing, 80);
    this.showHalo(rect, track ? TRAVEL_MS + TYPE_MS : CLICK_HALO_MS);
    // Typing is a walk along the field, already scheduled from where the field used to be: start it again here, or the
    // caret writes in the old place and drags the cursor back to it. When the click has a point, the walk waits until the
    // cursor has arrived there, so the press is seen where it happens.
    if (!track) return;
    if (this.typeTimer) clearTimeout(this.typeTimer);
    this.typeTimer = null;
    if (!at) return this.type();
    this.typeTimer = setTimeout(() => {
      this.typeTimer = null;
      this.type();
    }, FAST);
  }

  /** Where the cursor is on screen now: mid-flight that is not where it will rest, and a new glide has to leave from there. */
  private seen(): Point | null {
    if (!this.point || this.flight?.playState !== 'running') return this.point;
    const { m41, m42 } = new DOMMatrixReadOnly(getComputedStyle(this.cursor).transform);
    return { x: m41, y: m42 };
  }

  /**
   * Moves the cursor with the weight of a hand: the inline transform is always where it *rests*, and
   * the animation on top of it is the flight. Nothing uses `fill: forwards`, so the two can never
   * disagree about where the pointer ended up.
   *
   * `frames` is for a walk the caller has choreographed (typing). It carries its own pacing, and the
   * flourishes of a free glide — the lean and the smear — would only smudge a slow, deliberate crawl.
   */
  private glide(next: Point, fixedMs?: number, frames?: Keyframe[]): void {
    const from = this.seen();
    this.flight?.cancel();
    this.flight = null;
    this.point = next;
    this.cursor.style.transform = `translate3d(${next.x}px, ${next.y}px, 0)`;
    if (!from || this.reduced) return;

    const { distance, tilt, trail } = travelMotion(from, next);
    if (distance < 1.5) return;
    const ms = fixedMs ?? glideMs(distance, TRAVEL_MS);

    if (frames) {
      this.flight = this.play(this.cursor, frames, ms, 'linear', null);
      return;
    }

    // A shallow arc sampled from a curve, eased as a whole: a hand bends toward its target.
    this.flight = this.play(
      this.cursor,
      arcPath(from, next).map(at => ({ transform: `translate3d(${at.x}px, ${at.y}px, 0)` })),
      ms,
      TRAVEL_EASING,
      null,
    );

    // The lean: into the direction of travel on the way out, unwound by the time it settles.
    this.play(
      this.tilt,
      [
        { transform: 'rotate(0deg) scale(1)' },
        { transform: `rotate(${tilt}deg) scale(1.06)`, offset: 0.3 },
        { transform: `rotate(${tilt * 0.3}deg) scale(1.02)`, offset: 0.7 },
        { transform: 'rotate(0deg) scale(1)' },
      ],
      ms,
      TRAVEL_EASING,
      null,
    );

    // The smear: drawn pointing right, rotated back along the path, stretched to the distance covered.
    const stretch = Math.min(1.9, Math.max(0.25, distance / SMEAR_LENGTH)).toFixed(2);
    const faded = (Number(stretch) * 0.7).toFixed(2);
    this.play(
      this.smear,
      [
        { opacity: 0, transform: `rotate(${trail}deg) scaleX(0.2)` },
        { opacity: 0.8, transform: `rotate(${trail}deg) scaleX(${stretch})`, offset: 0.35 },
        { opacity: 0.32, transform: `rotate(${trail}deg) scaleX(${faded})`, offset: 0.62 },
        { opacity: 0, transform: `rotate(${trail}deg) scaleX(0.15)` },
      ],
      ms * 0.85,
      'cubic-bezier(0.2, 0.8, 0.3, 1)',
      null,
    );
  }

  private showChip(goal: string | undefined, point: Point, rect: Rect | undefined): void {
    const text = truncateGoal(goal);
    if (this.chipTimer) clearTimeout(this.chipTimer);
    this.chipTimer = null;
    if (!text) {
      this.chip.classList.remove('on');
      return;
    }
    this.chip.textContent = text;
    this.placeChip(point, rect);
    this.chip.classList.add('on');
    // It appears where the pointer is heading once the pointer is nearly there; sliding along, it covered the pointer.
    this.play(this.chip, [{ opacity: 0 }, { opacity: 0, offset: 0.4 }, { opacity: 1 }], SLOW, SOFT_EASING, [{ opacity: 0 }, { opacity: 1 }]);
    this.chipTimer = setTimeout(() => this.chip.classList.remove('on'), CHIP_REST_MS);
  }

  private placeChip(point: Point, rect: Rect | undefined): void {
    // The chip is measured after it has its text; its own box is the only thing read, so nothing in the page reflows.
    const size = { width: this.chip.offsetWidth, height: this.chip.offsetHeight };
    const place = chipPlacement(point, size, this.viewport, 18, rect);
    this.chip.style.transform = `translate3d(${place.x}px, ${place.y}px, 0)`;
  }

  private showHalo(rect: Rect, ms: number): void {
    const box = haloBox(rect, this.viewport);
    if (box.width <= 0 || box.height <= 0) return;
    this.halo.style.left = `${box.x}px`;
    this.halo.style.top = `${box.y}px`;
    this.halo.style.width = `${box.width}px`;
    this.halo.style.height = `${box.height}px`;
    this.halo.style.borderRadius = `${box.radius}px`;
    this.play(
      this.halo,
      [
        { opacity: 0, transform: 'scale(1.06)' },
        { opacity: 1, transform: 'scale(1)', offset: 0.3 },
        { opacity: 0.85, transform: 'scale(1)', offset: 0.72 },
        { opacity: 0, transform: 'scale(1)' },
      ],
      ms,
    );
  }

  private press(point: Point, after = TRAVEL_MS - 70): void {
    // The dip waits out the travel so the cursor presses where it lands, not on the way.
    const delay = this.reduced ? 0 : after;
    setTimeout(() => {
      if (!this.host.isConnected) return;
      this.cursor.classList.add('press');
      setTimeout(() => this.cursor.classList.remove('press'), FAST);
      // A press is a fast fall and a slower recovery that comes back a shade proud of where it started.
      this.play(
        this.body,
        [
          { transform: 'scale(1)', easing: 'cubic-bezier(0.4, 0, 1, 1)' },
          { transform: 'scale(0.8)', offset: 0.22, easing: 'cubic-bezier(0, 0, 0.2, 1)' },
          { transform: 'scale(1.05)', offset: 0.62 },
          { transform: 'scale(1)' },
        ],
        380,
        'linear',
        null,
      );
      // Positioned with left/top, not a transform: the ripple's own keyframes own its transform.
      const at = this.point ?? point;
      this.ripple.style.left = `${at.x}px`;
      this.ripple.style.top = `${at.y}px`;
      this.play(
        this.ripple,
        [
          { opacity: 0.9, transform: 'scale(0.04)' },
          { opacity: 0.65, transform: 'scale(0.4)', offset: 0.3 },
          { opacity: 0, transform: 'scale(1)' },
        ],
        700,
        'cubic-bezier(0.16, 0.9, 0.3, 1)',
      );
    }, delay);
  }

  /**
   * Typing: the page receives real, paced keystrokes (see `typingDelayMs` in the background), so the field fills as it
   * is typed and carries its own caret. The overlay adds nothing that imitates it: the pointer rests at the head of
   * the field, where the halo already is, and stays there while the text appears.
   */
  private type(): void {
    this.caret.classList.remove('on');
    this.caret.style.opacity = '0';
  }

  destroy(): void {
    for (const timer of [this.chipTimer, this.capsuleTimer, this.restTimer, this.typeTimer]) {
      if (timer) clearTimeout(timer);
    }
    this.chipTimer = this.capsuleTimer = this.restTimer = this.typeTimer = null;
    this.cancelRunning();
    this.host.remove();
  }
}
