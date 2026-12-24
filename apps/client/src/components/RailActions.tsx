import { PageActionsOutlet, type PageAction } from '../layout/PageActions';
import { ActionButton } from './ActionButton';
import { ActionOverflow } from './ActionOverflow';

const MAX_VISIBLE = 4;

/** Splits into visible and overflow; the primary always stays visible and is drawn last. */
export function splitForRail(actions: PageAction[]): { visible: PageAction[]; more: PageAction[] } {
  let visible = actions.slice(0, MAX_VISIBLE);
  let more = actions.slice(MAX_VISIBLE);
  if (more.length) {
    const p = more.find((a) => a.kind === 'primary');
    if (p) {
      more = more.filter((a) => a !== p);
      more.unshift(visible[visible.length - 1]!);
      visible = [...visible.slice(0, -1), p];
    }
  }
  const primary = visible.filter((a) => a.kind === 'primary');
  return { visible: [...visible.filter((a) => a.kind !== 'primary'), ...primary], more };
}

export function RailActions() {
  return (
    <PageActionsOutlet>
      {(actions) => {
        const { visible, more } = splitForRail(actions);
        return (
          <>
            {more.length > 0 && <ActionOverflow actions={more} className="rail-action" />}
            {visible.map((a) => (
              <ActionButton key={a.id} action={a} className="rail-action" />
            ))}
          </>
        );
      }}
    </PageActionsOutlet>
  );
}
