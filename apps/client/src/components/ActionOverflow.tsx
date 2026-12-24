import { useState } from 'react';
import type { PageAction } from '../layout/PageActions';
import { ActionButton } from './ActionButton';
import { Icon } from './Icon';
import { Sheet } from './Sheet';

/** A `···` "More actions" button whose sheet lists the actions that did not fit. */
export function ActionOverflow({
  actions,
  className,
}: {
  actions: PageAction[];
  className: string;
}) {
  const [open, setOpen] = useState(false);
  return (
    <>
      <button
        type="button"
        className={`${className} page-action page-action-default`}
        aria-label="More actions"
        aria-haspopup="dialog"
        aria-expanded={open}
        onClick={() => setOpen(true)}
      >
        <Icon name="more" size={20} strokeWidth={1.8} />
        <span className="page-action-label">More</span>
      </button>
      <Sheet open={open} onClose={() => setOpen(false)} label="More actions">
        <section className="sheet-section" aria-label="More actions">
          {actions.map((a) => (
            <ActionButton
              key={a.id}
              action={a}
              className="sheet-item page-action-row"
              onDone={() => setOpen(false)}
            />
          ))}
        </section>
      </Sheet>
    </>
  );
}
