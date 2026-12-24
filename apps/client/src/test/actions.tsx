import type { ReactElement } from 'react';
import { vi } from 'vitest';
import {
  PageActionsProvider,
  usePageActionsList,
} from '../layout/PageActions';

/** Lists the registered page actions as buttons named `action:<id>`. */
export function ActionsProbe() {
  const actions = usePageActionsList();
  return (
    <div>
      {actions.map((a) => (
        <button
          key={a.id}
          type="button"
          aria-label={`action:${a.id}`}
          data-kind={a.kind ?? 'default'}
          data-to={a.to}
          disabled={a.disabled}
          onClick={a.onSelect}
        >
          {a.longLabel ?? a.label}
        </button>
      ))}
    </div>
  );
}

export const withActions = (ui: ReactElement) => (
  <PageActionsProvider>
    {ui}
    <ActionsProbe />
  </PageActionsProvider>
);

/** Makes matchMedia report true only for the given queries (call `vi.unstubAllGlobals` after). */
export function stubMedia(on: string[]) {
  vi.stubGlobal('matchMedia', (q: string) => ({
    matches: on.includes(q),
    media: q,
    addEventListener: () => undefined,
    removeEventListener: () => undefined,
  }));
}
