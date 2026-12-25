import { useEffect, useLayoutEffect, useRef, type ReactNode, type RefObject } from 'react';

// React 18's types do not know the popover attribute yet; the DOM does.
const POPOVER = { popover: 'auto' } as Record<string, string>;

interface MenuProps {
  anchorRef: RefObject<HTMLElement>;
  open: boolean;
  onClose: () => void;
  /** Opens below the anchor (header menus) or above it (composer menus). */
  placement?: 'below' | 'above';
  align?: 'start' | 'end';
  width?: number;
  label: string;
  children: ReactNode;
}

/**
 * A menu in the top layer (native popover): Escape and clicking outside close it, arrow keys move between items,
 * and focus returns to the button that opened it.
 */
export default function Menu({ anchorRef, open, onClose, placement = 'below', align = 'start', width = 300, label, children }: MenuProps) {
  const ref = useRef<HTMLDivElement>(null);

  useLayoutEffect(() => {
    const el = ref.current;
    const anchor = anchorRef.current;
    if (!el || !anchor) return;
    if (!open) {
      if (el.matches(':popover-open')) el.hidePopover();
      return;
    }
    const r = anchor.getBoundingClientRect();
    const w = Math.min(width, window.innerWidth - 16);
    const left = align === 'start' ? r.left : r.right - w;
    el.style.width = `${w}px`;
    el.style.left = `${Math.max(8, Math.min(left, window.innerWidth - w - 8))}px`;
    if (placement === 'below') {
      el.style.top = `${r.bottom + 6}px`;
      el.style.bottom = 'auto';
    } else {
      el.style.bottom = `${window.innerHeight - r.top + 8}px`;
      el.style.top = 'auto';
    }
    el.style.position = 'fixed';
    if (!el.matches(':popover-open')) el.showPopover();
    el.querySelector<HTMLElement>('[aria-checked="true"], [role^="menuitem"]')?.focus();
  }, [open, anchorRef, placement, align, width]);

  useEffect(() => {
    const el = ref.current;
    if (!el) return undefined;
    const onToggle = (e: Event) => {
      if ((e as ToggleEvent).newState === 'closed') {
        onClose();
        // Unless choosing an item has already moved focus on, as "Include an open tab" does to the message box.
        if (document.activeElement === document.body || el.contains(document.activeElement)) anchorRef.current?.focus();
      }
    };
    el.addEventListener('toggle', onToggle);
    return () => el.removeEventListener('toggle', onToggle);
  }, [onClose, anchorRef]);

  const onKeyDown = (e: React.KeyboardEvent) => {
    if (e.key !== 'ArrowDown' && e.key !== 'ArrowUp') return;
    e.preventDefault();
    const items = Array.from(ref.current?.querySelectorAll<HTMLElement>('[role^="menuitem"]') ?? []);
    const i = items.indexOf(document.activeElement as HTMLElement);
    items[(i + (e.key === 'ArrowDown' ? 1 : -1) + items.length) % items.length]?.focus();
  };

  return (
    // The container only forwards arrow keys to the items, which are buttons.
    // eslint-disable-next-line jsx-a11y/interactive-supports-focus
    <div ref={ref} {...POPOVER} role="menu" aria-label={label} className="wg-menu" onKeyDown={onKeyDown}>
      {children}
    </div>
  );
}
