// The Demo card (run demo PRD, "Run page"): what the demo agent recorded on a fully done run —
// a player per flow, the API and CLI examples, what was mocked and what didn't work — or why
// there's no demo. Anchored at `#demo`, which the PR's GIF links to.
import {
  DEMO_REASON_TEXT,
  type DemoApiExample,
  type DemoView,
} from '@graph-execution-cloud/contracts';
import { useEffect, useState } from 'react';
import { useLocation, useNavigate } from 'react-router';
import { apiUrl } from '../../api/client';
import { Icon } from '../../components/Icon';
import { Modal } from '../../components/Modal';
import { Pill } from '../../components/ui';

/**
 * Where a demo video plays from: a redirect to the MP4. The `<video>` has no `crossorigin`
 * attribute, so the browser loads it in no-cors mode with the session cookie (the dashboard and
 * the API share a site) and follows the redirect to storage without needing CORS there.
 */
export const demoVideoUrl = (runId: string, n: number): string =>
  apiUrl(`/api/v1/runs/${encodeURIComponent(runId)}/demo/videos/${n}`);

/** `No video: …` when the video was left out because it showed a test secret. */
export const SECRET_IN_VIDEO_TEXT = `No video: ${DEMO_REASON_TEXT.secret_in_video}`;

function Headers({ headers }: { headers: Record<string, string> }) {
  const lines = Object.entries(headers).map(([k, v]) => `${k}: ${v}`);
  return lines.length ? (
    <pre className="demo-pre">{lines.join('\n')}</pre>
  ) : null;
}

function ApiExample({ ex }: { ex: DemoApiExample }) {
  const { request: req, response: res } = ex;
  return (
    <details className="demo-details">
      <summary>
        <span className="mono">
          <strong>{req.method}</strong> {req.url}
        </span>{' '}
        <span
          className={`mono demo-status ${res.status >= 400 ? 'demo-status-err' : 'demo-status-ok'}`}
        >
          {res.status}
        </span>
        <span className="fg3"> · {ex.title}</span>
      </summary>
      <div className="demo-details-body">
        <h5>Request</h5>
        <Headers headers={req.headers} />
        {req.body !== null && req.body !== '' && (
          <pre className="demo-pre">{req.body}</pre>
        )}
        <h5>Response</h5>
        <Headers headers={res.headers} />
        {res.body !== null && res.body !== '' && (
          <pre className="demo-pre">{res.body}</pre>
        )}
      </div>
    </details>
  );
}

/** Where a slice demo's video plays from (sliced runs: each slice has its own demo). */
export const sliceDemoVideoUrl = (runId: string, seq: number, n: number): string =>
  apiUrl(
    `/api/v1/runs/${encodeURIComponent(runId)}/slices/${seq}/demo/videos/${n}`,
  );

export function DemoCard({
  runId,
  demo,
  anchorId = 'demo',
  videoUrl = (n) => demoVideoUrl(runId, n),
  headless = false,
}: {
  runId: string;
  demo: DemoView;
  /** The card's id, `demo` for the run's demo (`demo-s<seq>` for a slice's). */
  anchorId?: string;
  /** The player's URL of flow `n` (the run demo's by default). */
  videoUrl?: (n: number) => string;
  /** Leaves out the card's own header (in the demo modal, whose title says it). */
  headless?: boolean;
}) {
  const recorded = demo.status === 'recorded';
  const recording = demo.status === 'recording';
  return (
    <section
      id={anchorId}
      aria-labelledby={headless ? undefined : `${anchorId}Title`}
      aria-label={headless ? 'Demo' : undefined}
      className={headless ? 'demo-card demo-modal-body' : 'state-card demo-card'}
    >
      {!headless && (
        <header>
          <h2 id={`${anchorId}Title`}>Demo</h2>
          <DemoPill demo={demo} />
        </header>
      )}
      <div className="state-body">
        {recording ? (
          <Recording demo={demo} />
        ) : recorded ? (
          <Recorded demo={demo} videoUrl={videoUrl} />
        ) : (
          <Skipped demo={demo} />
        )}
        {demo.demoFileSkipped && (
          <p className="fg3 demo-detail">
            .gx/demo.md wasn't added: {demo.demoFileSkipped}.
          </p>
        )}
      </div>
    </section>
  );
}

function DemoPill({ demo }: { demo: DemoView }) {
  if (demo.status === 'recording')
    return (
      <Pill tone="prog" icon="run" small>
        Recording
      </Pill>
    );
  if (demo.status === 'recorded')
    return (
      <Pill tone="ok" icon="check" small>
        Recorded
      </Pill>
    );
  return (
    <Pill tone="neu" small>
      Skipped
    </Pill>
  );
}

/** The button's words: what the demo is, in two words. */
export function demoButtonLabel(demo: DemoView): string {
  if (demo.status === 'recording') return 'Recording demo…';
  if (demo.status === 'recorded') return 'See demo';
  return 'No demo';
}

/**
 * A button that opens the demo in a modal, in place of the whole card on the page. It carries the
 * demo's anchor (`#demo`, `#demo-s<seq>`), and a link to that anchor (the PR's GIF) opens it.
 */
export function DemoButton({
  runId,
  demo,
  anchorId = 'demo',
  videoUrl,
  title = 'Demo',
}: {
  runId: string;
  demo: DemoView;
  anchorId?: string;
  videoUrl?: (n: number) => string;
  /** The modal's title (`Slice 2 demo` for a slice's). */
  title?: string;
}) {
  const [open, setOpen] = useState(false);
  const { hash, pathname, search } = useLocation();
  const navigate = useNavigate();
  const linked = hash === `#${anchorId}`;
  useEffect(() => {
    if (linked) setOpen(true);
  }, [linked]);
  const recording = demo.status === 'recording';
  return (
    <>
      <button
        type="button"
        id={anchorId}
        className={`btn demo-open${demo.status === 'recorded' ? ' demo-open-ready' : ''}`}
        onClick={() => setOpen(true)}
      >
        <Icon
          name={recording ? 'run' : 'play'}
          size={14}
          strokeWidth={2.2}
          className={recording ? 'spin' : undefined}
        />
        {demoButtonLabel(demo)}
      </button>
      {open && (
        <Modal
          wide
          title={
            <span className="row" style={{ gap: 10 }}>
              {title} <DemoPill demo={demo} />
            </span>
          }
          onClose={() => {
            setOpen(false);
            // Closing drops the `#demo` that opened it, so it doesn't open again.
            if (linked) navigate({ pathname, search }, { replace: true });
          }}
        >
          <DemoCard
            runId={runId}
            demo={demo}
            anchorId={`${anchorId}-body`}
            headless
            {...(videoUrl ? { videoUrl } : {})}
          />
        </Modal>
      )}
    </>
  );
}

/** The PRs are open and the demo records (PRD pr-before-demo); the activity feed shows its progress. */
function Recording({ demo }: { demo: DemoView }) {
  const min = demo.budgetMs
    ? Math.max(1, Math.round(demo.budgetMs / 60_000))
    : null;
  return (
    <>
      <h3>Recording the demo…</h3>
      <p className="fg2">
        The pull requests are open. Their Demo section is updated when the demo
        is ready.
      </p>
      {min !== null && (
        <p className="fg3">
          Up to {min} {min === 1 ? 'minute' : 'minutes'}.
        </p>
      )}
    </>
  );
}

function Skipped({ demo }: { demo: DemoView }) {
  return (
    <>
      <h3>No demo</h3>
      {demo.reason && (
        <p className="fg2">No demo: {DEMO_REASON_TEXT[demo.reason]}.</p>
      )}
      {demo.detail && <p className="fg3 demo-detail">{demo.detail}</p>}
    </>
  );
}

function Recorded({
  demo,
  videoUrl,
}: {
  demo: DemoView;
  videoUrl: (n: number) => string;
}) {
  const noVideo = demo.reason === 'secret_in_video';
  return (
    <>
      {demo.plan && <p className="fg2">{demo.plan}</p>}

      {noVideo ? (
        <p className="fg2 demo-novideo">{SECRET_IN_VIDEO_TEXT}</p>
      ) : (
        demo.videos.length > 0 && (
          <div className="demo-videos">
            {demo.videos.map((v, n) => (
              <figure key={n} className="demo-video">
                <video
                  controls
                  preload="metadata"
                  src={videoUrl(n)}
                  aria-label={v.title}
                />
                <figcaption>{v.title}</figcaption>
              </figure>
            ))}
          </div>
        )
      )}

      {demo.api.length > 0 && (
        <div className="demo-group">
          <h4>API</h4>
          {demo.api.map((ex, i) => (
            <ApiExample key={i} ex={ex} />
          ))}
        </div>
      )}

      {demo.cli.length > 0 && (
        <div className="demo-group">
          <h4>CLI</h4>
          {demo.cli.map((ex, i) => (
            <div key={i} className="demo-cli">
              <div className="fg3">{ex.title}</div>
              <pre className="demo-pre">
                <span className="fg3">$ </span>
                {ex.command}
                {'\n'}
                {ex.output}
              </pre>
            </div>
          ))}
        </div>
      )}

      {demo.mocked.length > 0 && (
        <p className="fg2">Mocked: {demo.mocked.join('; ')}</p>
      )}

      {demo.problems.length > 0 && (
        <div className="demo-group">
          <h4>Didn't work as described</h4>
          <ul className="demo-problems">
            {demo.problems.map((p, i) => (
              <li key={i}>{p}</li>
            ))}
          </ul>
        </div>
      )}
    </>
  );
}
