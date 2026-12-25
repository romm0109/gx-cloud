// §6.2 Onboarding (first login). Design: docs/design/dashboard/screens/Onboarding.dc.html
import {
  gitHostName,
  gitHostText,
  ANTHROPIC_KEY_RE,
  GITHUB_ERROR_MESSAGES,
  type GitHubErrorCode,
} from '@graph-execution-cloud/contracts';
import { useQueryClient } from '@tanstack/react-query';
import {
  useCallback,
  useEffect,
  useRef,
  useState,
  type ReactNode,
} from 'react';
import { Link, useLocation, useNavigate } from 'react-router';
import { useCreateApiKey } from '../api/api-keys';
import { useCredentials, useSaveAnthropicKey } from '../api/credentials';
import { ownModel } from '../api/server-info';
import { githubConnectUrl } from '../api/github';
import {
  getClaudeChoice,
  ONBOARDING_KEY,
  setClaudeChoice,
  useOnboarding,
  type ClaudeChoice,
} from '../api/onboarding';
import { Icon } from '../components/Icon';
import { CopyField, InlineError, Rich, Skeleton } from '../components/ui';
import {
  KEY_PLACEHOLDER,
  START_RUN_PROVIDER_NOTE,
} from '../data/agentSnippets';
import { RepoPicker } from './settings/RepoPicker';
import { AgentSetupSnippets } from './settings/Sections';
import '../styles/showcase.css';
import './Onboarding.css';

/** How long "Check connection" keeps polling before it gives a hint. */
const WATCH_MS = 2 * 60 * 1000;
const REPO_CHIPS = 5;
const GITHUB_ERROR_CODES = Object.keys(
  GITHUB_ERROR_MESSAGES,
) as GitHubErrorCode[];
/** Steps 1 and 2. Steps 3 and 4 are optional (PRD §7.5). */
const REQUIRED_STEPS = 2;

type Access = 'api' | 'sub' | null;

function WarnTriangle() {
  return (
    <svg
      width="16"
      height="16"
      viewBox="0 0 24 24"
      fill="none"
      stroke="var(--warn)"
      strokeWidth="2.2"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
      style={{ flex: 'none', marginTop: 2 }}
    >
      <path d="M12 3l10 18H2zM12 10v4M12 17.5v.5" />
    </svg>
  );
}

function StepMark({
  n,
  state,
}: {
  n: number;
  state: 'done' | 'current' | 'todo';
}) {
  if (state === 'done')
    return (
      <span className="ob-mark ob-mark-done" aria-hidden="true">
        <Icon name="check" size={15} strokeWidth={2.8} />
      </span>
    );
  return (
    <span className={`ob-mark ob-mark-${state}`} aria-hidden="true">
      {n}
    </span>
  );
}

function Step({
  n,
  title,
  state,
  status,
  children,
  inline,
}: {
  n: number;
  title: string;
  state: 'done' | 'current' | 'todo';
  status?: ReactNode;
  children: ReactNode;
  inline?: boolean;
}) {
  const hid = `ob-step-${n}`;
  return (
    <li
      className={`ob-step sc-card${state === 'current' ? ' is-current' : ''}`}
      aria-labelledby={hid}
      aria-current={state === 'current' ? 'step' : undefined}
    >
      <StepMark n={n} state={state} />
      <div className={inline ? 'ob-body ob-body-inline' : 'ob-body'}>
        <h2 id={hid} className="ob-title">
          <span className="sr-only">Step {n}: </span>
          {title} {status}
        </h2>
        {children}
      </div>
    </li>
  );
}

const Done = ({ text = 'Done' }: { text?: string }) => (
  <span style={{ fontWeight: 500, fontSize: 13, color: 'var(--ok)' }}>
    · {text}
  </span>
);

const Optional = () => (
  <span style={{ fontWeight: 400, fontSize: 13, color: 'var(--fg3)' }}>
    · Optional
  </span>
);

function OnboardingHeading() {
  return (
    <div className="ob-head">
      <p className="sc-kicker">SET UP GX CLOUD</p>
      <h1 className="sc-h2">Two steps to your first run.</h1>
      <p className="sc-lead">
        2 required steps, about two minutes. Then you start runs from your
        editor.
      </p>
    </div>
  );
}

export function OnboardingPage() {
  const qc = useQueryClient();
  const location = useLocation();
  const navigate = useNavigate();
  const [watching, setWatching] = useState(false);
  const [watchStartedAt, setWatchStartedAt] = useState(0);
  const [timedOut, setTimedOut] = useState(false);
  const onboarding = useOnboarding({ watchAgent: watching });
  const credentials = useCredentials();
  const createKey = useCreateApiKey();
  const saveKey = useSaveAnthropicKey();

  const [newKey, setNewKey] = useState<string | null>(null);
  const [choice, setChoice] = useState<ClaudeChoice | null>(() =>
    getClaudeChoice(),
  );
  const [access, setAccess] = useState<Access>(null);
  const [anthropicKey, setAnthropicKey] = useState('');
  const [anthropicErr, setAnthropicErr] = useState<string | null>(null);
  const [callbackError, setCallbackError] = useState('');
  const [picking, setPicking] = useState(false);
  const chooseRef = useRef<HTMLButtonElement>(null);

  const refresh = useCallback(
    () => qc.invalidateQueries({ queryKey: ONBOARDING_KEY }),
    [qc],
  );

  const closePicker = useCallback(() => {
    setPicking(false);
    void refresh();
    requestAnimationFrame(() => chooseRef.current?.focus());
  }, [refresh]);

  // The GitHub OAuth callback lands here with ?github_error=…: show it once, then clean the URL.
  useEffect(() => {
    const params = new URLSearchParams(location.search);
    const code = params.get('github_error');
    if (code === null) return;
    setCallbackError(
      GITHUB_ERROR_CODES.includes(code as GitHubErrorCode)
        ? gitHostText(GITHUB_ERROR_MESSAGES[code as GitHubErrorCode])
        : GITHUB_ERROR_MESSAGES.github_unavailable,
    );
    void navigate({ search: '', hash: location.hash }, { replace: true });
  }, [location.search, location.hash, navigate]);

  const data = onboarding.data;
  const agentConnected = data?.agentConnected ?? false;

  // Stop polling once the agent connected, or after 2 minutes. Checked on each poll.
  const { dataUpdatedAt, errorUpdatedAt } = onboarding;
  useEffect(() => {
    if (!watching) return;
    if (agentConnected) {
      setWatching(false);
    } else if (
      Math.max(dataUpdatedAt, errorUpdatedAt) - watchStartedAt >=
      WATCH_MS
    ) {
      setWatching(false);
      setTimedOut(true);
    }
  }, [watching, agentConnected, dataUpdatedAt, errorUpdatedAt, watchStartedAt]);

  const checkConnection = () => {
    setTimedOut(false);
    setWatchStartedAt(Date.now());
    setWatching(true);
    void onboarding.refetch();
  };

  const createApiKey = () => {
    createKey.mutate(
      { name: 'Onboarding key', expiresIn: 'never' },
      {
        onSuccess: (res) => {
          setNewKey(res.key);
          void refresh();
        },
      },
    );
  };

  const chooseClaude = (v: ClaudeChoice | null) => {
    setClaudeChoice(v);
    setChoice(v);
  };

  // The server has one model of its own: a key for it, and no subscription to choose.
  const model = ownModel();

  const saveAnthropicKey = () => {
    const value = anthropicKey.trim();
    if (model ? !value : !ANTHROPIC_KEY_RE.test(value)) {
      setAnthropicErr(
        model
          ? 'Enter the key.'
          : 'That doesn’t look like an Anthropic API key. It starts with sk-ant-.',
      );
      return;
    }
    setAnthropicErr(null);
    saveKey.mutate(
      { apiKey: value },
      {
        onSuccess: () => void refresh(),
        onError: (err) => setAnthropicErr(err.message),
        onSettled: () => setAnthropicKey(''),
      },
    );
  };

  if (!data) {
    return (
      <div className="ob-page">
        <OnboardingHeading />
        {onboarding.isError ? (
          <InlineError>{onboarding.error.message}</InlineError>
        ) : (
          <Skeleton lines={4} label="Loading setup" />
        )}
      </div>
    );
  }

  const gh = data.github;
  const keySaved = data.claudeAccess === 'api_key';
  const savedKey = credentials.data?.anthropic ?? null;
  const selectedAccess = model
    ? 'api'
    : (access ?? (keySaved ? 'api' : choice === 'subscription' ? 'sub' : null));
  const githubDone = gh.connected && !gh.revoked && gh.repoCount > 0;
  const hasKey = newKey !== null || data.apiKeys.count > 0;
  // An agent that connected by signing in needs no key (the server's `done` says the same).
  const keyDone = hasKey || agentConnected;
  const claudeDone = keySaved || choice !== null;
  const done = [githubDone, keyDone, agentConnected, claudeDone];
  const required = done.slice(0, REQUIRED_STEPS);
  const doneCount = required.filter(Boolean).length;
  // Onboarding is done once the required steps are; the optional ones never block.
  const allDone = doneCount === REQUIRED_STEPS;
  // The first open required step, then the first open optional one (-1 when nothing is open).
  const current = done.findIndex((d) => !d);
  const stateOf = (i: number) =>
    (done[i] ? 'done' : i === current ? 'current' : 'todo') as
      'done' | 'current' | 'todo';
  const firstRun = `Build docs/prd/export.md in ${gh.repos[0] ?? 'your-org/your-repo'} with gx Cloud.`;
  const connectUrl = githubConnectUrl('onboarding');

  return (
    <div className="ob-page">
      <div className="row wrap" style={{ alignItems: 'flex-end', gap: 12 }}>
        <div style={{ flex: '1 1 360px', minWidth: 0 }}>
          <OnboardingHeading />
        </div>
        <div className="row fg2" style={{ gap: 10, fontSize: 13 }}>
          <span aria-live="polite">
            {doneCount} of {REQUIRED_STEPS} done
          </span>
          <span
            role="progressbar"
            aria-label="Required steps done"
            aria-valuemin={0}
            aria-valuemax={REQUIRED_STEPS}
            aria-valuenow={doneCount}
            aria-valuetext={`${doneCount}/${REQUIRED_STEPS}`}
            style={{ display: 'flex', gap: 3 }}
          >
            {required.map((d, i) => (
              <span
                key={i}
                style={{
                  width: 24,
                  height: 4,
                  borderRadius: 2,
                  background: d
                    ? 'var(--ok)'
                    : i === current
                      ? 'var(--accent)'
                      : 'var(--border2)',
                }}
              />
            ))}
          </span>
        </div>
      </div>

      <ol className="ob-list">
        {/* 1. GitHub */}
        <Step
          n={1}
          title={gitHostText('Connect GitHub')}
          state={stateOf(0)}
          status={githubDone && <Done />}
          inline={githubDone}
        >
          {callbackError && <InlineError>{callbackError}</InlineError>}
          {!gh.connected ? (
            <>
              <p className="ob-desc">
                Sign in with {gitHostName()} and choose the repos gx Cloud may
                use. We only push to each run's own branch.
              </p>
              <a
                href={connectUrl}
                className="btn btn-primary"
                style={{ alignSelf: 'flex-start' }}
              >
                <Icon name="github" size={16} /> Connect {gitHostName()}
              </a>
            </>
          ) : gh.revoked ? (
            <InlineError action={<a href={connectUrl}>Reconnect</a>}>
              {gitHostName()} access was revoked.
            </InlineError>
          ) : gh.repoCount === 0 ? (
            <>
              <p className="ob-desc">
                Connected as <strong>{gh.login}</strong>. Now choose the repos
                gx Cloud may use.
              </p>
              <button
                ref={chooseRef}
                type="button"
                className="btn btn-primary"
                style={{ alignSelf: 'flex-start' }}
                onClick={() => setPicking(true)}
              >
                Choose repos
              </button>
            </>
          ) : (
            <>
              <span className="row wrap" style={{ gap: 6 }}>
                {gh.repos.slice(0, REPO_CHIPS).map((r) => (
                  <span key={r} className="chip mono">
                    {r}
                  </span>
                ))}
                {gh.repoCount > REPO_CHIPS && (
                  <span className="fg2">+{gh.repoCount - REPO_CHIPS} more</span>
                )}
              </span>
              <Link to="/settings#github" style={{ fontSize: 13 }}>
                Manage repos
              </Link>
            </>
          )}
        </Step>

        {/* 2. API key */}
        <Step
          n={2}
          title="Create an API key"
          state={stateOf(1)}
          status={keyDone && <Done text={hasKey ? 'Done' : 'Not needed'} />}
        >
          {newKey ? (
            <>
              <div className="ob-warn" role="note">
                <WarnTriangle />
                <span>
                  <strong>Copy this key now.</strong> You won't see it again.
                  Anyone with it can start runs as you.
                </span>
              </div>
              <CopyField value={newKey} label="API key" />
            </>
          ) : data.apiKeys.count > 0 ? (
            <p className="ob-desc">
              You have {data.apiKeys.count}{' '}
              {data.apiKeys.count === 1 ? 'key' : 'keys'}. Create another in{' '}
              <Link to="/settings#api-keys">Settings</Link> if you need the full
              key again.
            </p>
          ) : (
            <>
              <p className="ob-desc">
                {agentConnected
                  ? 'Your agent signed in to your account, so it needs no key. Create one for an agent that can’t sign in. We show it once.'
                  : 'Your coding agent uses this key to start runs for you. We show it once.'}
              </p>
              {createKey.error && (
                <InlineError>{createKey.error.message}</InlineError>
              )}
              <button
                type="button"
                className={stateOf(1) === 'current' ? 'btn btn-primary' : 'btn'}
                style={{ alignSelf: 'flex-start' }}
                onClick={createApiKey}
                disabled={createKey.isPending}
              >
                <Icon name="key" size={16} />{' '}
                {createKey.isPending ? 'Creating…' : 'Create API key'}
              </button>
            </>
          )}
        </Step>

        {/* 3. Agent (optional) */}
        <Step
          n={3}
          title="Connect your agent"
          state={stateOf(2)}
          status={agentConnected ? <Done /> : <Optional />}
        >
          <p className="ob-desc">
            Add our MCP server to your coding agent and install{' '}
            <span className="mono">/gx-prd</span>.{' '}
            {newKey ? (
              'The key from step 2 is already filled in.'
            ) : (
              <>
                The command shows {KEY_PLACEHOLDER} until a key is filled in.{' '}
                <Link to="/settings#agent">Settings</Link> can create one and
                fill it in later.
              </>
            )}
          </p>
          <div className="ob-snippet stack" style={{ gap: 12 }}>
            <AgentSetupSnippets apiKey={newKey} />
          </div>
          {agentConnected ? (
            <div
              aria-live="polite"
              className="row"
              style={{ fontSize: 13, color: 'var(--ok)', gap: 8 }}
            >
              <Icon name="check" size={14} strokeWidth={2.6} />
              Your agent is connected.
            </div>
          ) : (
            <>
              <div className="row wrap" style={{ gap: 8 }}>
                <div
                  aria-live="polite"
                  className="row fg2 grow"
                  style={{ fontSize: 13, gap: 8 }}
                >
                  <span
                    aria-hidden="true"
                    className={watching ? 'live-dot' : undefined}
                    style={
                      watching
                        ? undefined
                        : {
                            width: 8,
                            height: 8,
                            borderRadius: '50%',
                            border: '1.5px solid var(--fg3)',
                          }
                    }
                  />
                  {watching
                    ? 'Checking…'
                    : 'Not connected yet. This never blocks setup.'}
                </div>
                <button
                  type="button"
                  className="btn btn-sm"
                  onClick={checkConnection}
                  disabled={watching}
                >
                  Check connection
                </button>
              </div>
              {watching && (
                <p className="hint">
                  Ask your agent: "Check that gx Cloud is connected." It calls
                  our whoami tool.
                </p>
              )}
              {timedOut && (
                <p role="status" className="field-error">
                  We haven't heard from your agent yet. Check the snippet and
                  restart the agent.
                </p>
              )}
            </>
          )}
        </Step>

        {/* 4. Claude access (optional) */}
        <Step
          n={4}
          title={model ? 'Add your AI key' : 'Choose how runs use Claude'}
          state={stateOf(3)}
          status={
            keySaved ? (
              <Done />
            ) : choice === 'skipped' ? (
              <span
                style={{ fontWeight: 400, fontSize: 13, color: 'var(--fg3)' }}
              >
                · Skipped. Change it in Settings.
              </span>
            ) : choice ? (
              <Done />
            ) : (
              <Optional />
            )
          }
        >
          {savedKey?.status === 'invalid' && (
            <InlineError>
              {model
                ? 'Your saved key was rejected. Save a new one.'
                : 'Anthropic rejected your saved key. Save a new one, or use your subscription.'}
            </InlineError>
          )}
          {!model && (
            <fieldset className="ob-options">
              <legend className="sr-only">How runs use Claude</legend>
              <label
                className={`ob-option${selectedAccess === 'api' ? ' is-on' : ''}`}
              >
                <input
                  type="radio"
                  name="access"
                  checked={selectedAccess === 'api'}
                  onChange={() => {
                    setAccess('api');
                    if (!keySaved) chooseClaude(null);
                  }}
                />
                <span>
                  <span style={{ display: 'block', fontWeight: 600 }}>
                    Anthropic API key
                  </span>
                  <span className="fg2" style={{ fontSize: 13 }}>
                    Runs bill your API account. Nothing to do at run start.
                  </span>
                </span>
              </label>
              <label
                className={`ob-option${selectedAccess === 'sub' ? ' is-on' : ''}`}
              >
                <input
                  type="radio"
                  name="access"
                  checked={selectedAccess === 'sub'}
                  onChange={() => {
                    setAccess('sub');
                    chooseClaude('subscription');
                  }}
                />
                <span>
                  <span style={{ display: 'block', fontWeight: 600 }}>
                    Use my subscription
                  </span>
                  <span className="fg2" style={{ fontSize: 13 }}>
                    You sign in with your Claude subscription once at the start
                    of each run.
                  </span>
                </span>
              </label>
            </fieldset>
          )}
          {selectedAccess === 'api' && !keySaved && (
            <div className="field">
              <label htmlFor="ob-ant-key">
                {model ? `Key for ${model}` : 'Anthropic API key'}
              </label>
              <div className="row wrap" style={{ gap: 8 }}>
                <input
                  id="ob-ant-key"
                  className="input mono grow"
                  type="password"
                  autoComplete="off"
                  placeholder={model ? undefined : 'sk-ant-…'}
                  value={anthropicKey}
                  aria-invalid={anthropicErr ? true : undefined}
                  aria-describedby={anthropicErr ? 'ob-ant-err' : 'ob-ant-hint'}
                  onChange={(e) => setAnthropicKey(e.target.value)}
                  style={{ minWidth: 200 }}
                />
                <button
                  type="button"
                  className="btn btn-primary"
                  onClick={saveAnthropicKey}
                  disabled={saveKey.isPending}
                >
                  {saveKey.isPending ? 'Checking…' : 'Save key'}
                </button>
              </div>
              {anthropicErr ? (
                <p id="ob-ant-err" role="alert" className="field-error">
                  {anthropicErr}
                </p>
              ) : (
                <p id="ob-ant-hint" className="hint">
                  Stored encrypted. We never show it again.
                </p>
              )}
            </div>
          )}
          {keySaved && selectedAccess === 'api' && (
            <p
              className="row"
              style={{ fontSize: 13, color: 'var(--ok)', gap: 6 }}
            >
              <Icon name="check" size={14} strokeWidth={2.6} /> Key saved
              {savedKey ? (
                <span className="mono">({savedKey.hint})</span>
              ) : null}
              {model ? '.' : '. Runs bill your API account.'}
            </p>
          )}
          {!claudeDone && (
            <button
              type="button"
              className="ob-linkbtn"
              onClick={() => chooseClaude('skipped')}
            >
              Skip for now
            </button>
          )}
        </Step>
      </ol>

      <section
        aria-labelledby="ob-ready"
        className={`ob-ready${allDone ? ' is-done sc-cta' : ' sc-card'}`}
      >
        <div className="ob-kicker">
          {allDone ? 'Required steps done' : 'When the required steps are done'}
        </div>
        <h2 id="ob-ready" style={{ fontSize: 18, fontWeight: 600 }}>
          You're ready. Start your first run.
        </h2>
        <p className="fg2">In Claude Code, say:</p>
        <code className="mono ob-say">{firstRun}</code>
        <p className="fg3" style={{ fontSize: 13 }}>
          <Rich text={START_RUN_PROVIDER_NOTE} />
        </p>
        <p className="fg3" style={{ fontSize: 13 }}>
          We'll email you when a question needs you and when PRs are ready.
        </p>
        {allDone && (
          <Link
            to="/runs"
            className="sc-btn-invert"
            style={{ alignSelf: 'flex-start' }}
          >
            Go to Runs <Icon name="arrowRight" size={15} />
          </Link>
        )}
      </section>

      {picking && <RepoPicker onClose={closePicker} />}
    </div>
  );
}
