import { useEffect, useRef, type ReactNode, type RefObject } from 'react';
import { createPortal } from 'react-dom';
import { LAYOUT_CHANGE_EVENT } from '../layout/continuity';
import { useLayoutMode } from '../layout/useLayoutMode';
import './Sheet.css';

const FOCUSABLE =
  'a[href], button:not([disabled]), input:not([disabled]), select, textarea, [tabindex]:not([tabindex="-1"])';

/**
 * A bottom sheet in phone mode, a popover next to the rail in rail mode.
 * Closes on Escape, backdrop click and any layout-mode change; focus returns to the trigger.
 */
export function Sheet({
  open,
  onClose,
  label,
  children,
}: {
  open: boolean;
  onClose: () => void;
  label: string;
  /** Ignored for now: position comes from CSS; kept for callers that anchor differently. */
  anchorRef?: RefObject<HTMLElement | null>;
  children: ReactNode;
}) {
  const mode = useLayoutMode();
  const panel = useRef<HTMLDivElement>(null);
  const onCloseRef = useRef(onClose);
  onCloseRef.current = onClose;

  useEffect(() => {
    if (!open) return;
    const trigger = document.activeElement as HTMLElement | null;
    const first = panel.current?.querySelector<HTMLElement>(FOCUSABLE);
    (first ?? panel.current)?.focus();
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.stopPropagation();
        onCloseRef.current();
        return;
      }
      if (e.key !== 'Tab' || !panel.current) return;
      const items = [...panel.current.querySelectorAll<HTMLElement>(FOCUSABLE)];
      if (!items.length) return;
      const a = items[0]!;
      const z = items[items.length - 1]!;
      if (e.shiftKey && (document.activeElement === a || document.activeElement === panel.current)) {
        e.preventDefault();
        z.focus();
      } else if (!e.shiftKey && document.activeElement === z) {
        e.preventDefault();
        a.focus();
      }
    };
    const onLayout = () => onCloseRef.current();
    document.addEventListener('keydown', onKey);
    window.addEventListener(LAYOUT_CHANGE_EVENT, onLayout);
    return () => {
      document.removeEventListener('keydown', onKey);
      window.removeEventListener(LAYOUT_CHANGE_EVENT, onLayout);
      trigger?.focus?.();
    };
  }, [open]);

  // Mode changed while open (no matchMedia event, e.g. tests): close.
  const openedIn = useRef(mode);
  useEffect(() => {
    if (open && openedIn.current !== mode) onCloseRef.current();
    openedIn.current = mode;
  }, [mode, open]);

  if (!open) return null;
  return createPortal(
    <div className="sheet-root" data-mode={mode}>
      <div className="sheet-backdrop" data-testid="sheet-backdrop" onClick={onClose} />
      <div
        ref={panel}
        className={mode === 'phone' ? 'sheet sheet-bottom' : 'sheet sheet-pop'}
        role="dialog"
        aria-modal="true"
        aria-label={label}
        tabIndex={-1}
      >
        {mode === 'phone' && <div className="sheet-handle" aria-hidden="true" />}
        {children}
      </div>
    </div>,
    document.body,
  );
}
