import { Link } from 'react-router';
import { BetaBadge } from './BetaBadge';
import { Logo } from './Icon';
import '../styles/showcase.css';

/** The `gx Cloud` brand mark linking home, for the always-dark showcase pages. */
export function BrandLink({ className }: { className?: string }) {
  return (
    <Link
      to="/"
      className={className ? `sc-brand ${className}` : 'sc-brand'}
      aria-label="gx Cloud (beta)"
    >
      <Logo />
      <span>gx Cloud</span>
      <BetaBadge />
    </Link>
  );
}
