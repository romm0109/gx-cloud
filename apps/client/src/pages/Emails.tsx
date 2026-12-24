// /dev/emails: previews of the two email templates (brief §6.9; screens/Emails.dc.html).
// Emails don't follow the app theme, so colors are fixed light values.
import type { CSSProperties, ReactNode } from 'react';
import { Link } from 'react-router';
import { Logo } from '../components/Icon';
import './Emails.css';

const C = {
  fg: '#15171C',
  fg2: '#454B57',
  fg3: '#5F6673',
  border: '#E3E6EB',
  border2: '#CDD2D9',
  accent: '#3049C9',
  need: '#C2410C',
  ok: '#166534',
  okBg: '#E5F5EA',
};
const mono: CSSProperties = {
  fontFamily: "'Montserrat Variable', system-ui, sans-serif",
};
const bigBtn: CSSProperties = {
  display: 'block',
  textAlign: 'center',
  padding: 16,
  borderRadius: 10,
  color: '#FFFFFF',
  textDecoration: 'none',
  fontSize: 17,
  fontWeight: 600,
};

function Email({
  label,
  subject,
  preview,
  children,
}: {
  label: string;
  subject: string;
  preview: string;
  children: ReactNode;
}) {
  return (
    <article aria-label={`Email: ${label}`} className="em-article">
      <div
        style={{
          fontSize: 12,
          color: C.fg2,
          display: 'flex',
          flexDirection: 'column',
          gap: 2,
        }}
      >
        <span>
          <strong style={{ color: C.fg }}>Subject:</strong> {subject}
        </span>
        <span>
          <strong style={{ color: C.fg }}>Preview:</strong> {preview}
        </span>
      </div>
      <div className="em-card">
        <div
          className="em-brand"
          style={{ borderBottom: `1px solid ${C.border}`, color: C.fg }}
        >
          <Logo size={20} />
          graph-execution Cloud
        </div>
        <div className="em-body">{children}</div>
        <div
          className="em-foot"
          style={{ borderTop: `1px solid ${C.border}`, color: C.fg3 }}
        >
          You get this because you started this run.{' '}
          <Link to="/settings#notifications" className="em-a">
            Notification settings
          </Link>
        </div>
      </div>
    </article>
  );
}

export function EmailsPage() {
  return (
    <div className="em-page">
      <h1 className="em-title">Email templates</h1>
      <div className="em-grid">
        <Email
          label="Input needed"
          subject="Input needed: Add CSV export to reports"
          preview="Where should export history be stored? Expires at 12:22."
        >
          <span
            style={{
              alignSelf: 'flex-start',
              padding: '3px 10px',
              borderRadius: 999,
              background: C.need,
              color: '#FFFFFF',
              fontSize: 12,
              fontWeight: 700,
            }}
          >
            Needs your input
          </span>
          <div style={{ fontSize: 13, color: C.fg3 }}>
            Add CSV export to reports · task <span style={mono}>#4</span>
          </div>
          <h2 className="em-h">Where should export history be stored?</h2>
          <p style={{ margin: 0, color: C.fg2 }}>
            The spec says to use the payments table, but payments holds billing
            records with a NOT NULL{' '}
            <span style={{ ...mono, fontSize: 13 }}>amount_cents</span>.
          </p>
          <div
            style={{
              padding: '14px 16px',
              borderRadius: 10,
              border: `1px solid ${C.border2}`,
              background: '#F7F8FA',
            }}
          >
            <div style={{ fontSize: 12, fontWeight: 700, color: C.ok }}>
              Recommended
            </div>
            <div style={{ fontWeight: 600, marginTop: 2 }}>
              Create a new report_exports table
            </div>
            <div style={{ fontSize: 13.5, color: C.fg2 }}>
              Keeps billing data untouched and needs one migration.
            </div>
          </div>
          <Link
            to="/runs/run_7f3c2a91/questions/q_4a"
            className="em-btn"
            style={{ ...bigBtn, background: C.need }}
          >
            Answer
          </Link>
          <p style={{ margin: 0, fontSize: 13.5, color: C.fg2 }}>
            Expires at <strong style={{ color: C.fg }}>12:22</strong> (in 2 h 41
            min). If you don't answer, tasks 4, 5 and 7 are dropped and the rest
            continues.
          </p>
        </Email>

        <Email
          label="PR ready"
          subject="PR ready: Add CSV export to reports"
          preview="2 pull requests are ready for review."
        >
          <span
            style={{
              alignSelf: 'flex-start',
              padding: '3px 10px',
              borderRadius: 999,
              background: C.okBg,
              color: C.ok,
              fontSize: 12,
              fontWeight: 700,
            }}
          >
            Done
          </span>
          <h2 className="em-h">Add CSV export to reports</h2>
          <p style={{ margin: 0, color: C.fg2 }}>
            7 tasks · 1 decision by you · 2 by the Arbiter
          </p>
          <table
            role="presentation"
            className="em-table"
            style={{
              width: '100%',
              borderCollapse: 'separate',
              borderSpacing: 0,
              border: `1px solid ${C.border}`,
              borderRadius: 10,
              fontSize: 14,
            }}
          >
            <tbody>
              <tr>
                <td
                  style={{
                    ...mono,
                    padding: '14px 16px',
                    borderBottom: `1px solid ${C.border}`,
                  }}
                >
                  acme/api
                </td>
                <td
                  style={{
                    padding: '14px 16px',
                    borderBottom: `1px solid ${C.border}`,
                    textAlign: 'right',
                  }}
                >
                  <a
                    href="#"
                    className="em-a"
                    style={{ fontWeight: 600 }}
                    onClick={(e) => e.preventDefault()}
                  >
                    #482 Add CSV export endpoint
                  </a>
                </td>
              </tr>
              <tr>
                <td style={{ ...mono, padding: '14px 16px' }}>acme/web</td>
                <td style={{ padding: '14px 16px', textAlign: 'right' }}>
                  <a
                    href="#"
                    className="em-a"
                    style={{ fontWeight: 600 }}
                    onClick={(e) => e.preventDefault()}
                  >
                    #1193 Export button and history
                  </a>
                </td>
              </tr>
            </tbody>
          </table>
          <Link
            to="/runs/run_7f3c2a91"
            className="em-btn"
            style={{ ...bigBtn, background: C.accent }}
          >
            Review the run
          </Link>
          <p style={{ margin: 0, fontSize: 13.5, color: C.fg2 }}>
            Both PRs are on branch{' '}
            <span style={{ ...mono, fontSize: 13 }}>gx/7f3c2a91</span>, ready
            for review.
          </p>
        </Email>
      </div>
    </div>
  );
}
