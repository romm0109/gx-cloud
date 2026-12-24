// Static "mini-UI" visuals for the landing page: simplified pieces of the real screens
// built from the app's classes with fake data. Decorative: one role="img" with a label,
// everything inside hidden from assistive tech, nothing focusable.
import '../question/question.css';
import './MiniUi.css';

export function MiniPackage() {
  return (
    <div
      className="sc-card mini mini-package"
      role="img"
      aria-label="Example package.json: graph-execution, MIT license"
    >
      <div className="mini-code" aria-hidden="true">
        <div>{'{'}</div>
        <div className="mini-code-indent">
          <span className="mini-key">"name"</span>:{' '}
          <span className="mini-str">"graph-execution"</span>,
        </div>
        <div className="mini-code-indent">
          <span className="mini-key">"license"</span>:{' '}
          <span className="mini-str">"MIT"</span>
        </div>
        <div>{'}'}</div>
      </div>
    </div>
  );
}
