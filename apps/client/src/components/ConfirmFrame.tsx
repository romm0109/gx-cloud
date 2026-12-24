import type { ReactNode } from 'react';
import { useLayoutMode } from '../layout/useLayoutMode';

/**
 * Desktop: the confirmation stays inline. Phone and rail: it opens as a dialog, a bottom sheet
 * on phones and a box inside the controls half in rail mode (CSS on `.modal`, PRD 8.9).
 */
export function ConfirmFrame({ children }: { children: ReactNode }) {
  const mode = useLayoutMode();
  if (mode === 'desktop') return <>{children}</>;
  return (
    <div className="modal-backdrop">
      <div
        className="modal"
        data-sheet={mode === 'phone' ? 'true' : undefined}
        style={{ padding: 16 }}
      >
        {children}
      </div>
    </div>
  );
}
