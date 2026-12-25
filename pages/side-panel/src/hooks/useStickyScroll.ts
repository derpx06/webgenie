import { useCallback, useEffect, useState } from 'react';

/** How far from the bottom still counts as "watching the newest". One step card of slack. */
const PIN_THRESHOLD_PX = 80;

/**
 * Keeps the newest content in view without fighting the person.
 *
 * While the view sits at the bottom it follows new content (anything in `deps` changing). The moment someone scrolls
 * back to read, following stops and stays stopped until they return to the bottom or press
 * the jump control — so a task that is still emitting steps cannot yank the page away.
 */
export const useStickyScroll = (...deps: unknown[]) => {
  // The element itself, not a ref: the scroller mounts long after the panel does (the first screen has none), and a
  // listener attached once at the start was attached to nothing, so scrolling back never stopped the following.
  const [scroller, scrollRef] = useState<HTMLDivElement | null>(null);
  const [isPinned, setIsPinned] = useState(true);

  const jumpToLatest = useCallback(() => {
    setIsPinned(true);
    scroller?.scrollTo({ top: scroller.scrollHeight, behavior: 'smooth' });
  }, [scroller]);

  useEffect(() => {
    if (!scroller) return undefined;
    setIsPinned(true);
    let last = scroller.scrollTop;
    const onScroll = () => {
      const atBottom = scroller.scrollHeight - scroller.scrollTop - scroller.clientHeight <= PIN_THRESHOLD_PX;
      // Only moving up unpins: content growing below, or a smooth jump still on its way down, does not.
      if (atBottom) setIsPinned(true);
      else if (scroller.scrollTop < last) setIsPinned(false);
      last = scroller.scrollTop;
    };
    scroller.addEventListener('scroll', onScroll, { passive: true });
    return () => scroller.removeEventListener('scroll', onScroll);
  }, [scroller]);

  // Follow new content only while pinned. The frame delay lets the new rows lay out first,
  // so the scroll lands on the real bottom instead of the previous one.
  useEffect(() => {
    if (!isPinned || !scroller) return undefined;
    const frame = requestAnimationFrame(() => scroller.scrollTo({ top: scroller.scrollHeight }));
    return () => cancelAnimationFrame(frame);
    // isPinned is deliberately not a dependency: re-pinning scrolls through jumpToLatest.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [scroller, ...deps]);

  return { scrollRef, isPinned, jumpToLatest };
};
