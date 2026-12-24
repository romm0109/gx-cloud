import { Link } from 'react-router';
import type { PageAction } from '../layout/PageActions';
import { Icon } from './Icon';

/** One page action as a button (or a link when `to` is set), with icon and short label. */
export function ActionButton({
  action,
  className,
  onDone,
}: {
  action: PageAction;
  className: string;
  onDone?: () => void;
}) {
  const kind = action.kind ?? 'default';
  const cls = `${className} page-action page-action-${kind}`;
  const inactive = action.disabled || action.busy;
  const label = action.longLabel ?? action.label;
  const body = (
    <>
      <Icon name={action.busy ? 'run' : action.icon} size={20} strokeWidth={1.8} className={action.busy ? 'spin' : undefined} />
      <span className="page-action-label">{action.label}</span>
    </>
  );
  if (action.to && !inactive)
    return (
      <Link to={action.to} className={cls} aria-label={label} data-kind={kind} onClick={onDone}>
        {body}
      </Link>
    );
  return (
    <button
      type="button"
      className={cls}
      data-kind={kind}
      aria-label={label}
      disabled={action.disabled}
      aria-disabled={inactive || undefined}
      aria-busy={action.busy || undefined}
      onClick={() => {
        if (inactive) return;
        onDone?.();
        action.onSelect?.();
      }}
    >
      {body}
    </button>
  );
}
