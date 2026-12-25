import { Link, useNavigate } from 'react-router';
import { launch } from '../effects/launch/launch';
import '../styles/showcase.css';
import './NotFound.css';

/** A page that isn't there: lost in space. The black hole is also a way back, for the curious. */
export function NotFoundPage() {
  const navigate = useNavigate();
  return (
    <div className="page page-narrow rail-narrow">
      <div className="nf sc-space">
        <button
          type="button"
          className="nf-hole"
          aria-label="Fall into the black hole, back to your runs"
          onClick={(e) => {
            const r = e.currentTarget.getBoundingClientRect();
            const leave = () => void navigate('/runs');
            if (!launch(r.left + r.width / 2, r.top + r.height / 2, leave))
              leave();
          }}
        />
        <strong className="nf-title">Page not found</strong>
        <span className="nf-text">
          The link may be old, or the run was deleted.
        </span>
        <Link className="btn nf-back" to="/runs">
          Back to runs
        </Link>
      </div>
    </div>
  );
}
