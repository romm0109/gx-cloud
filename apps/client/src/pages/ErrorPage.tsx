import { Link } from 'react-router';
import '../styles/showcase.css';
import './NotFound.css';

/** Instead of a page that crashed (the router's `errorElement`). The router logs the error itself. */
export function ErrorPage() {
  return (
    <div className="page page-narrow rail-narrow">
      <div className="nf sc-space" role="alert">
        <strong className="nf-title">Something went wrong</strong>
        <span className="nf-text">
          This page stopped working. Your runs are not affected. Reload it, or
          go back to your runs.
        </span>
        <div className="row wrap nf-back">
          <button
            type="button"
            className="btn"
            onClick={() => window.location.reload()}
          >
            Reload page
          </button>
          <Link className="btn" to="/runs">
            Back to runs
          </Link>
        </div>
      </div>
    </div>
  );
}
