import {
  createContext,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
  type ReactNode,
} from 'react';
import type { IconName } from '../components/Icon';

export interface PageAction {
  id: string;
  /** Short label, at most 12 characters. */
  label: string;
  longLabel?: string;
  icon: IconName;
  kind?: 'primary' | 'default' | 'danger';
  onSelect?: () => void;
  to?: string;
  disabled?: boolean;
  busy?: boolean;
}

interface Store {
  actions: PageAction[];
  set: (actions: PageAction[]) => void;
}

const PageActionsContext = createContext<Store | null>(null);

export function PageActionsProvider({ children }: { children: ReactNode }) {
  const [actions, set] = useState<PageAction[]>([]);
  const value = useMemo(() => ({ actions, set }), [actions]);
  return <PageActionsContext.Provider value={value}>{children}</PageActionsContext.Provider>;
}

const keyOf = (actions: PageAction[]) =>
  JSON.stringify(
    actions.map((a) => [a.id, a.label, a.kind ?? 'default', !!a.disabled, !!a.busy, a.to ?? null]),
  );

/** Keeps only the last primary as primary; warns in dev about misuse. */
function normalize(actions: PageAction[]): PageAction[] {
  if (import.meta.env?.DEV) {
    for (const a of actions)
      if (a.label.length > 12)
        console.warn(`PageAction "${a.id}": label "${a.label}" is longer than 12 characters`);
    if (actions.filter((a) => a.kind === 'primary').length > 1)
      console.warn('PageActions: more than one primary action; only the last stays primary');
  }
  let lastPrimary = -1;
  actions.forEach((a, i) => {
    if (a.kind === 'primary') lastPrimary = i;
  });
  return actions.map((a, i) =>
    a.kind === 'primary' && i !== lastPrimary ? { ...a, kind: 'default' } : a,
  );
}

/** Registers this page's actions; replaces its previous list on change and removes it on unmount. */
export function usePageActions(actions: PageAction[]): void {
  const store = useContext(PageActionsContext);
  const latest = useRef(actions);
  latest.current = actions;
  const key = keyOf(actions);
  const set = store?.set;

  useEffect(() => {
    if (!set) return;
    const wrapped = normalize(latest.current).map((a) => ({
      ...a,
      onSelect: () => latest.current.find((x) => x.id === a.id)?.onSelect?.(),
    }));
    set(wrapped);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [key, set]);

  useEffect(() => () => set?.([]), [set]);
}

export function usePageActionsList(): PageAction[] {
  return useContext(PageActionsContext)?.actions ?? [];
}

export function useHasPageActions(): boolean {
  return usePageActionsList().length > 0;
}

/** Reads the registered list and hands it to `children`; renders nothing when empty. */
export function PageActionsOutlet({
  children,
}: {
  children: (actions: PageAction[]) => ReactNode;
}) {
  const actions = usePageActionsList();
  return actions.length ? <>{children(actions)}</> : null;
}
