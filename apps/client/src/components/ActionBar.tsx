import { useEffect, useState } from 'react';
import { PageActionsOutlet, type PageAction } from '../layout/PageActions';
import type { ControlsSide } from '../layout/controlsSide';
import { ActionButton } from './ActionButton';
import { ActionOverflow } from './ActionOverflow';

/** Distance from the layout viewport's bottom to the visual viewport's bottom (the keyboard height). */
function useKeyboardOffset(active: boolean): number {
  const [offset, setOffset] = useState(0);
  useEffect(() => {
    const vv = typeof window !== 'undefined' ? window.visualViewport : null;
    if (!active || !vv) {
      setOffset(0);
      return;
    }
    const update = () =>
      setOffset(Math.max(0, Math.round(window.innerHeight - vv.height - vv.offsetTop)));
    update();
    vv.addEventListener('resize', update);
    vv.addEventListener('scroll', update);
    return () => {
      vv.removeEventListener('resize', update);
      vv.removeEventListener('scroll', update);
    };
  }, [active]);
  return offset;
}

function Bar({
  actions,
  side,
  keyboardUp,
}: {
  actions: PageAction[];
  side: ControlsSide;
  keyboardUp: boolean;
}) {
  const offset = useKeyboardOffset(keyboardUp);
  const primary = actions.find((a) => a.kind === 'primary');
  let items: React.ReactNode[];
  if (actions.length <= 2) {
    const ordered = primary
      ? [...actions.filter((a) => a !== primary), primary]
      : actions;
    items = ordered.map((a) => <ActionButton key={a.id} action={a} className="bar-action" />);
  } else {
    const lead = primary ?? actions[0]!;
    const rest = actions.filter((a) => a !== lead);
    items = [
      <ActionOverflow key="more" actions={rest} className="bar-action" />,
      <ActionButton key={lead.id} action={lead} className="bar-action" />,
    ];
  }
  // Items are ordered with the primary last (right); the controls side flips that.
  if (side === 'left') items = [...items].reverse();
  return (
    <div
      className="shell-action-bar"
      role="toolbar"
      aria-label="Page actions"
      style={keyboardUp && offset ? { bottom: offset } : undefined}
    >
      {items}
    </div>
  );
}

export function ActionBar({ side, keyboardUp }: { side: ControlsSide; keyboardUp: boolean }) {
  return (
    <PageActionsOutlet>
      {(actions) => <Bar actions={actions} side={side} keyboardUp={keyboardUp} />}
    </PageActionsOutlet>
  );
}
