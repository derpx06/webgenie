/**
 * Content script: the agent's on-page presence.
 *
 * Only the top document draws anything — an action inside an iframe still shows at the right viewport
 * point, because the background sends coordinates in the top-level viewport's pixels.
 *
 * The numbered highlight boxes are a separate developer option drawn by the background; nothing here
 * touches them.
 */
import { Presence } from './overlay/presence';
import { isQuestion } from './overlay/core';
import type { ActionKind, Rect, WorkflowStage } from './overlay/core';

let presence: Presence | null = null;
let teardownTimer: ReturnType<typeof setTimeout> | null = null;
let silenceTimer: ReturnType<typeof setTimeout> | null = null;
/** Longer than a model call may take; a task that goes on after it brings the overlay back with its next message. */
const SILENCE_MS = 5 * 60_000;
/** A question may wait for the person far longer than any step takes. */
const QUESTION_MS = 60 * 60_000;

function overlay(silenceMs = SILENCE_MS): Presence | null {
  // A task that starts again inside the fade-out keeps the overlay it already has.
  if (teardownTimer) clearTimeout(teardownTimer);
  teardownTimer = null;
  // The background says when a task ends, unless it is stopped or restarted first; a border must not outlive its task.
  if (silenceTimer) clearTimeout(silenceTimer);
  silenceTimer = setTimeout(fadeOut, silenceMs);
  if (presence?.attached) return presence;
  presence?.destroy();
  presence = null;
  const parent = document.documentElement || document.body;
  if (!parent) return null;
  presence = new Presence(parent);
  return presence;
}

function teardown(): void {
  if (teardownTimer) clearTimeout(teardownTimer);
  teardownTimer = null;
  if (silenceTimer) clearTimeout(silenceTimer);
  silenceTimer = null;
  presence?.destroy();
  presence = null;
}

/** Lets the border and capsule fade out, then takes the host and everything it runs off the page. */
function fadeOut(): void {
  if (!presence) return;
  presence.setStatus({ active: false });
  if (teardownTimer) clearTimeout(teardownTimer);
  teardownTimer = setTimeout(teardown, 900);
}

const KINDS = new Set<ActionKind>(['click', 'type', 'scroll', 'read', 'wait', 'ask', 'done', 'error']);

/** Only a complete, finite box is drawn; a partial one from an older background build is ignored. */
function readRect(value: unknown): Rect | undefined {
  const rect = value as Partial<Rect> | undefined;
  if (!rect) return undefined;
  const { x, y, w, h } = rect;
  if (![x, y, w, h].every(n => typeof n === 'number' && Number.isFinite(n))) return undefined;
  if (w! <= 0 || h! <= 0) return undefined;
  return { x: x!, y: y!, w: w!, h: h!, r: typeof rect.r === 'number' && rect.r > 0 ? rect.r : 0 };
}

const onMessage: Parameters<typeof chrome.runtime.onMessage.addListener>[0] = message => {
  if (message?.type === 'AGENT_STATUS') {
    const active = Boolean(message.active);
    if (!active) return fadeOut();
    overlay(isQuestion(message.status) ? QUESTION_MS : SILENCE_MS)?.setStatus({
      active: true,
      stage: message.workflowStage as WorkflowStage | undefined,
      status: typeof message.status === 'string' ? message.status : undefined,
      step: typeof message.step === 'number' ? message.step : undefined,
      stepLimit: typeof message.stepLimit === 'number' ? message.stepLimit : undefined,
      showBorder: message.showBorder,
      showCapsule: message.showCapsule,
      theme: message.theme,
    });
    return;
  }

  if (message?.type === 'AGENT_POINTER') {
    const rect = readRect(message.rect);
    const at = message.point as { x?: unknown; y?: unknown } | undefined;
    const point = typeof at?.x === 'number' && typeof at.y === 'number' && Number.isFinite(at.x) && Number.isFinite(at.y) ? { x: at.x, y: at.y } : undefined;
    // Only corrects an action already drawn, so it never brings the overlay up by itself.
    if (rect) presence?.aimAt(rect, point);
    return;
  }

  if (message?.type === 'AGENT_ACTION' && KINDS.has(message.kind)) {
    overlay(message.kind === 'ask' ? QUESTION_MS : SILENCE_MS)?.act({
      kind: message.kind as ActionKind,
      rect: readRect(message.rect),
      goal: typeof message.goal === 'string' ? message.goal : undefined,
    });
  }
};

// Frames get this script too but draw nothing, so they do not listen: a page full of ads has dozens of them.
if (window === window.top) {
  chrome.runtime.onMessage.addListener(onMessage);
  // A page being left takes its overlay with it, so no timer or animation outlives the document.
  window.addEventListener('pagehide', teardown);
}
