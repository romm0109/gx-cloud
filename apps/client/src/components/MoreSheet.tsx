import { Link } from 'react-router';
import { Sheet } from './Sheet';
import { useControlsSide, type ControlsSide } from '../layout/controlsSide';
import { useTheme, type ThemePref } from '../theme';

const THEMES: ThemePref[] = ['system', 'light', 'dark'];
const SIDES: ControlsSide[] = ['right', 'left'];
const cap = (s: string) => s[0]!.toUpperCase() + s.slice(1);

export function MoreSheet({
  open,
  onClose,
  email,
  onLogOut,
  loggingOut,
}: {
  open: boolean;
  onClose: () => void;
  email: string;
  onLogOut: () => void;
  loggingOut?: boolean;
}) {
  const { pref, setPref } = useTheme();
  const [side, setSide] = useControlsSide();
  return (
    <Sheet open={open} onClose={onClose} label="More">
      <section className="sheet-section" aria-label="Theme">
        <h3>Theme</h3>
        <div className="segmented">
          {THEMES.map((t) => (
            <button key={t} type="button" aria-pressed={pref === t} onClick={() => setPref(t)}>
              {cap(t)}
            </button>
          ))}
        </div>
      </section>
      <section className="sheet-section" aria-label="Controls on">
        <h3>Controls on</h3>
        <div className="segmented">
          {SIDES.map((s) => (
            <button key={s} type="button" aria-pressed={side === s} onClick={() => setSide(s)}>
              {cap(s)}
            </button>
          ))}
        </div>
      </section>
      <section className="sheet-section" aria-label="Account">
        <h3>Account</h3>
        <Link to="/settings#account" className="sheet-item" onClick={onClose}>
          {email || 'Account'}
        </Link>
      </section>
      <button
        type="button"
        className="sheet-item"
        onClick={onLogOut}
        disabled={loggingOut}
      >
        Log out
      </button>
    </Sheet>
  );
}
