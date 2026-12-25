import { createLogger } from '@src/background/log';
import type { IBrowserAdapter } from '../../adapters/IBrowserAdapter';
import { ChromeBrowserAdapter } from '../../adapters/ChromeBrowserAdapter';

const logger = createLogger('DOMService');
const defaultAdapter = new ChromeBrowserAdapter();

export async function removeHighlights(
  tabId: number,
  browserAdapter: IBrowserAdapter = defaultAdapter
): Promise<boolean> {
  try {
    await browserAdapter.executeScript({
      target: { tabId, allFrames: true },
      func: () => {
        // Remove the highlight container and all its contents
        const container = document.getElementById('playwright-highlight-container');
        if (container) {
          container.remove();
        }

        // Remove highlight attributes from elements
        const highlightedElements = document.querySelectorAll('[browser-user-highlight-id^="playwright-highlight-"]');
        for (const el of Array.from(highlightedElements)) {
          el.removeAttribute('browser-user-highlight-id');
        }
      },
    });
    return true;
  } catch (error) {
    const msg = error instanceof Error ? error.message : String(error);
    // A page the extension may not script (an error page, a blocked frame): trying again on every step only costs time.
    if (/Cannot access contents of the page|cannot be scripted|Frame with ID/i.test(msg)) {
      logger.debug('Highlights unreachable on this page:', msg);
      return false;
    }
    if (
      msg.includes('showing error page') ||
      msg.includes('Cannot find context') ||
      msg.includes('Frame was detached')
    ) {
      logger.debug('Failed to remove highlights (frame transition):', msg);
    } else {
      logger.error('Failed to remove highlights:', error);
    }
    return true;
  }
}

export interface HighlightRect {
  index: number;
  x: number;
  y: number;
  w: number;
  h: number;
}

/**
 * Draw visual outline highlight box and labeled overlay based on absolute page coordinates.
 * Operates with zero layout recalculation overhead since coordinates are absolute.
 */
export async function drawHighlightOverlaysViaCoordinates(
  tabId: number,
  rects: HighlightRect[],
  browserAdapter: IBrowserAdapter = defaultAdapter
): Promise<void> {
  try {
    await browserAdapter.executeScript({
      target: { tabId, allFrames: false },
      func: (rectsToDraw) => {
        // Remove existing container if any
        const oldContainer = document.getElementById('playwright-highlight-container');
        if (oldContainer) oldContainer.remove();

        const container = document.createElement('div');
        container.id = 'playwright-highlight-container';
        Object.assign(container.style, {
          position: 'absolute',
          left: '0px',
          top: '0px',
          width: '100%',
          height: '100%',
          zIndex: '2147483647',
          pointerEvents: 'none',
          backgroundColor: 'transparent'
        });

        // One neutral ink and no fill: a coloured box or label over a small element reads as that element's colour in a
        // screenshot (V2 took the swatch under a green label for the green one). Labels sit just above their box.
        const ink = '#111111';

        const fragment = document.createDocumentFragment();

        for (const rect of rectsToDraw) {
          const overlay = document.createElement('div');
          Object.assign(overlay.style, {
            position: 'absolute',
            border: `2px solid ${ink}`,
            outline: '1px solid #ffffff',
            backgroundColor: 'transparent',
            pointerEvents: 'none',
            boxSizing: 'border-box',
            left: `${rect.x - rect.w / 2}px`,
            top: `${rect.y - rect.h / 2}px`,
            width: `${rect.w}px`,
            height: `${rect.h}px`,
          });
          fragment.appendChild(overlay);

          const fontSize = Math.min(12, Math.max(8, rect.h / 2));
          const label = document.createElement('div');
          label.className = 'playwright-highlight-label';
          label.textContent = String(rect.index);
          Object.assign(label.style, {
            position: 'absolute',
            background: ink,
            color: '#ffffff',
            outline: '1px solid #ffffff',
            padding: '0 3px',
            borderRadius: '3px',
            fontSize: `${fontSize}px`,
            lineHeight: `${fontSize + 2}px`,
            // Inside the box's own top-left corner: a label above the box sat on the label of the element above it and
            // on the page's own text (a live run stacked three of them over a form's field names).
            left: `${Math.max(0, rect.x - rect.w / 2) + 1}px`,
            top: `${Math.max(0, rect.y - rect.h / 2) + 1}px`,
            zIndex: '2147483647',
            pointerEvents: 'none',
          });
          fragment.appendChild(label);
        }

        container.appendChild(fragment);
        document.body.appendChild(container);
      },
      args: [rects],
    });
  } catch (error) {
    logger.error('Failed to draw highlight overlays:', error);
  }
}

export async function clearHighlightOverlays(
  tabId: number,
  browserAdapter: IBrowserAdapter = defaultAdapter
): Promise<void> {
  try {
    await browserAdapter.executeScript({
      target: { tabId, allFrames: false },
      func: () => {
        const oldContainer = document.getElementById('playwright-highlight-container');
        if (oldContainer) oldContainer.remove();
      },
    });
  } catch (error) {
    logger.error('Failed to clear highlight overlays:', error);
  }
}

/**
 * Moves the page, when `move` says so, and answers [scroll position, visible height, whole height]. Many app-like sites hold
 * the window still and scroll one large panel instead: there "scroll down" did nothing, and the page read as fully shown
 * with thousands of lines below. That panel is the page then. Runs in the page and must stay self-contained.
 */
export function scrollPage(move?: { pages?: number; percent?: number }): [number, number, number] {
  const root = document.documentElement;
  const height = window.visualViewport?.height || window.innerHeight;
  let panel: HTMLElement | null = null;
  if (root.scrollHeight <= height + 40) {
    const size = (el: HTMLElement | null) => (el ? el.clientWidth * el.clientHeight : 0);
    for (const x of [0.5, 0.25, 0.75]) {
      const at: [number, number] = [window.innerWidth * x, window.innerHeight / 2];
      let el = document.elementFromPoint(...at);
      for (let inner = el?.shadowRoot?.elementFromPoint(...at); inner && inner !== el; inner = inner.shadowRoot?.elementFromPoint(...at)) el = inner;
      for (; el; el = el.assignedSlot ?? el.parentElement ?? ((el.getRootNode() as ShadowRoot).host as Element | undefined) ?? null) {
        if (!(el instanceof HTMLElement) || el === root || size(el) <= size(panel)) continue;
        // A menu beside the content is not the page.
        if (el.clientHeight < height / 2 || el.clientWidth < window.innerWidth / 3 || el.scrollHeight <= el.clientHeight + 40) continue;
        if (/auto|scroll/.test(getComputedStyle(el).overflowY)) panel = el;
      }
    }
  }
  const target = panel ?? window;
  const visible = panel ? panel.clientHeight : height;
  // documentElement, not body: body can be shorter than the page (positioned or floated content).
  const whole = () => (panel ?? root).scrollHeight;
  if (move?.pages) target.scrollBy({ top: move.pages * visible, behavior: 'instant' });
  if (move?.percent !== undefined) target.scrollTo({ top: (whole() - visible) * (move.percent / 100), behavior: 'instant' });
  return [panel ? panel.scrollTop : window.scrollY, visible, whole()];
}

export async function getScrollInfo(
  tabId: number,
  browserAdapter: IBrowserAdapter = defaultAdapter
): Promise<[number, number, number]> {
  const results = await browserAdapter.executeScript({
    target: { tabId: tabId },
    func: scrollPage,
  });

  const result = results[0]?.result;
  if (!result) {
    throw new Error('Failed to get scroll information');
  }
  return result;
}
