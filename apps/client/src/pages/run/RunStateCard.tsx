// Special-state cards from screens/RunStates.dc.html. Header, pill and phase strip stay the same.
import { PROVIDER_LABELS } from '@graph-execution-cloud/contracts';
import { useEffect, useId, useState } from 'react';
import { Link } from 'react-router';
import type { ApiError } from '../../api/client';
import { useAnswerQuestion } from '../../api/questions';
import { githubConnectUrl } from '../../api/github';
import { useResumeRun, useSubmitSignInCode } from '../../api/runs';
import { useHoursBalance } from '../../api/usage';
import { moreHoursMailto } from '../../lib/contact';
import { APPROVAL_NEEDS_TEXT } from '../question/QuestionForm';
import { Icon } from '../../components/Icon';
import {
  CopyField,
  Pill,
  PrLink,
  prKey,
  SliceTag,
  PrStatus,
  Rich,
  RunCompute,
  StatusPill,
} from '../../components/ui';
import { ConfirmFrame } from '../../components/ConfirmFrame';
import {
  formatMinutes,
  formatResetTime,
  isOutOfHours,
  isPaused,
  isWaitingForAi,
  joinIds,
  NEEDS_INPUT,
  PAUSED,
  prCount,
  queueWaitText,
  runStatusLook,
  WAITING_FOR_AI,
} from '../../data/status';
import type { PullRequest, Question, Run } from '../../data/types';

function Card({
  title,
  pills,
  children,
}: {
  title: string;
  pills: React.ReactNode;
  children: React.ReactNode;
}) {
  const id = `state-${title.replace(/\W+/g, '-').toLowerCase()}`;
  return (
    <section aria-labelledby={id} className="state-card">
      <header>
        <h2 id={id}>{title}</h2>
        {pills}
      </header>
      <div className="state-body">{children}</div>
    </section>
  );
}

function PrList({ prs }: { prs: PullRequest[] }) {
  return (
    <ul className="mini-list">
      {prs.map((pr) => (
        <li key={prKey(pr)}>
          <span className="mono grow" style={{ fontSize: 13 }}>
            <SliceTag pr={pr} prs={prs} />
            {pr.repo} <PrLink pr={pr} />
          </span>
          <PrStatus status={pr.status} />
        </li>
      ))}
    </ul>
  );
}

/** Seconds left until `expiresAt`, or from a sample's `start` ('mm:ss'). */
function initialSeconds(
  expiresAt: string | null | undefined,
  start: string,
): number {
  if (expiresAt)
    return Math.max(
      0,
      Math.floor((new Date(expiresAt).getTime() - Date.now()) / 1000),
    );
  const [m, s] = start.split(':').map(Number);
  return m * 60 + s;
}

function SignInCountdown({
  expiresAt,
  start = '30:00',
}: {
  expiresAt?: string | null;
  start?: string;
}) {
  const [secs, setSecs] = useState(() => initialSeconds(expiresAt, start));
  useEffect(() => {
    setSecs(initialSeconds(expiresAt, start));
    const t = window.setInterval(
      () =>
        setSecs((s) =>
          expiresAt ? initialSeconds(expiresAt, start) : Math.max(0, s - 1),
        ),
      1000,
    );
    return () => window.clearInterval(t);
  }, [expiresAt, start]);
  const mm = String(Math.floor(secs / 60)).padStart(2, '0');
  const ss = String(secs % 60).padStart(2, '0');
  // Announce once a minute, not every second.
  return (
    <span
      className="row"
      style={{
        display: 'inline-flex',
        gap: 6,
        fontSize: 13,
        color: 'var(--need-ink)',
      }}
    >
      <Icon name="clock" size={14} strokeWidth={2.2} />
      <span className="mono" style={{ fontWeight: 600 }} aria-hidden="true">
        {mm}:{ss}
      </span>
      <span className="sr-only" aria-live="polite">
        {Math.ceil(secs / 60)} minutes
      </span>{' '}
      left of 30 min
    </span>
  );
}

/** The sign-in link: a real run's, or a placeholder on sample runs. */
function SignInLink({ run }: { run: Run }) {
  const style = { height: 40 };
  if (run.signIn) {
    if (!run.signIn.url) {
      return (
        <span role="status" className="fg2" style={{ fontSize: 13 }}>
          Preparing your sign-in link…
        </span>
      );
    }
    return (
      <a
        className="btn btn-primary"
        style={style}
        href={run.signIn.url}
        target="_blank"
        rel="noreferrer"
      >
        Open sign-in link <Icon name="external" size={15} />
      </a>
    );
  }
  return (
    <a
      className="btn btn-primary"
      style={style}
      href="#"
      onClick={(e) => e.preventDefault()}
    >
      Open sign-in link <Icon name="external" size={15} />
    </a>
  );
}

/** What to tell the user for each way submitting the code can fail. */
function signInCodeError(err: ApiError): string {
  switch (err.code) {
    case 'sign_in_code_rejected':
      return 'Claude didn’t accept that code. Open the new sign-in link and paste the new code.';
    case 'sign_in_not_delivered':
      return 'The run didn’t receive the code. Try again in a moment.';
    case 'run_not_signing_in':
      return 'This run isn’t waiting for a sign-in any more.';
    default:
      return err.message;
  }
}

/** The box for the code the Claude sign-in page shows. The code is cleared once it's sent. */
function SignInCodeForm({
  runId,
  hasLink,
}: {
  runId: string;
  hasLink: boolean;
}) {
  const submit = useSubmitSignInCode(runId);
  const [code, setCode] = useState('');
  const [error, setError] = useState('');
  const inputId = useId();
  const errId = useId();

  const send = (e: React.FormEvent) => {
    e.preventDefault();
    if (submit.isPending) return;
    const value = code.trim();
    if (!value) {
      setError('Paste the code from the sign-in page.');
      return;
    }
    setError('');
    setCode('');
    submit.mutate(value, {
      onError: (err) => setError(signInCodeError(err)),
      // Don't keep the code in the mutation's state.
      onSettled: () => submit.reset(),
    });
  };

  return (
    <form
      onSubmit={send}
      noValidate
      style={{ display: 'flex', flexDirection: 'column', gap: 6 }}
    >
      <label htmlFor={inputId} className="label">
        Sign-in code
      </label>
      <div className="row wrap" style={{ gap: 8 }}>
        <input
          id={inputId}
          type="text"
          autoComplete="off"
          spellCheck={false}
          className="input mono"
          placeholder="Paste the code from the sign-in page"
          style={{ flex: '1 1 260px', fontSize: 12.5 }}
          value={code}
          disabled={!hasLink || submit.isPending}
          onChange={(e) => {
            setCode(e.target.value);
            if (error) setError('');
          }}
          aria-invalid={error ? true : undefined}
          aria-describedby={error ? errId : undefined}
        />
        <button
          type="submit"
          className="btn btn-primary"
          disabled={!hasLink || submit.isPending}
        >
          {submit.isPending ? 'Signing in…' : 'Submit code'}
        </button>
      </div>
      {error ? (
        <span id={errId} role="alert" className="field-error">
          {error}
        </span>
      ) : (
        <span className="hint">
          The code is used once to sign in and never stored.
        </span>
      )}
    </form>
  );
}

/**
 * A Codex run's device sign-in: the link and the one-time code the user enters on its page.
 * Nothing comes back to us, so there's no code box: the run continues once they've signed in.
 * The newest link and code come from the live run.
 */
function CodexSignInCard({ run }: { run: Run }) {
  const userCode = run.signIn?.userCode ?? null;
  const ready = Boolean(run.signIn?.url && userCode);
  return (
    <Card
      title="Waiting for sign-in"
      pills={<StatusPill look={runStatusLook('signing_in')} small />}
    >
      <h3>Sign in to Codex to start this run</h3>
      {run.signIn?.recovery && (
        <p className="alert alert-warn" style={{ margin: 0 }}>
          The run's workspace had to restart, so please sign in again.
        </p>
      )}
      {run.signIn && !ready ? (
        <span role="status" className="fg2" style={{ fontSize: 13 }}>
          Preparing your sign-in link…
        </span>
      ) : (
        <>
          <p className="fg2">
            Sign in with your ChatGPT account and enter this code. The run
            continues by itself.
          </p>
          {userCode && <CopyField value={userCode} label="Sign-in code" />}
        </>
      )}
      <div className="row wrap" style={{ gap: 12 }}>
        {(!run.signIn || ready) && <SignInLink run={run} />}
        {run.signIn ? (
          <SignInCountdown expiresAt={run.signIn.expiresAt} />
        ) : (
          <SignInCountdown start={run.signInExpiresIn ?? '30:00'} />
        )}
      </div>
      <p className="fg3" style={{ fontSize: 12.5 }}>
        If time runs out, the run is cancelled and refunded.
      </p>
    </Card>
  );
}

export function RunStateCard({
  run,
  question,
  questionHref,
  approval,
  preview = false,
}: {
  run: Run;
  question?: Question;
  questionHref?: string;
  /** The run's open approval question, when it has one. */
  approval?: Question;
  /** A `?preview=` page: no sign-in code box. */
  preview?: boolean;
}) {
  const done = run.tasks.filter((t) => t.state === 'merged').map((t) => t.id);
  const missing = run.tasks
    .filter((t) => t.state !== 'merged')
    .map((t) => t.id);
  const repoNames = run.repos.map((r) => r.name);

  if (isWaitingForAi(run)) return <WaitingForAiCard run={run} />;

  // Paused isn't a stored status: a running run whose compute stopped while it waits.
  switch (
    isPaused(run) &&
    run.status !== 'waiting_for_you' &&
    run.status !== 'recovering'
      ? 'paused'
      : run.status
  ) {
    case 'queued':
      return (
        <Card
          title="Queued"
          pills={<StatusPill look={runStatusLook('queued')} small />}
        >
          <p className="fg2" role="status">
            {queueWaitText(run.queuePosition)}
          </p>
          <p className="fg2">
            The run starts by itself when a sandbox frees up. Compute isn't
            counting while it waits.
          </p>
        </Card>
      );

    case 'signing_in':
      if (run.provider === 'codex') return <CodexSignInCard run={run} />;
      return (
        <Card
          title="Waiting for sign-in"
          pills={<StatusPill look={runStatusLook('signing_in')} small />}
        >
          <h3>
            Sign in to your {PROVIDER_LABELS[run.provider ?? 'claude']}{' '}
            subscription to start this run
          </h3>
          {run.signIn?.recovery && (
            <p className="alert alert-warn" style={{ margin: 0 }}>
              The run's workspace had to restart, so please sign in again.
            </p>
          )}
          <p className="fg2">
            The sign-in page gives you a code. Paste it below, or into your
            coding agent, and the run starts.
          </p>
          <div className="row wrap" style={{ gap: 12 }}>
            <SignInLink run={run} />
            {run.signIn ? (
              <SignInCountdown expiresAt={run.signIn.expiresAt} />
            ) : (
              <SignInCountdown start={run.signInExpiresIn ?? '30:00'} />
            )}
          </div>
          {run.signIn && !preview && (
            <SignInCodeForm runId={run.id} hasLink={Boolean(run.signIn.url)} />
          )}
          <p className="fg3" style={{ fontSize: 12.5 }}>
            If time runs out, the run is cancelled and refunded.
          </p>
        </Card>
      );

    case 'waiting_for_you':
      return approval ? (
        <ApprovalCard key={approval.id} run={run} question={approval} />
      ) : (
        <AnswerCard run={run} question={question} questionHref={questionHref} />
      );

    case 'paused':
      return (
        <AnswerCard run={run} question={question} questionHref={questionHref} />
      );

    case 'partial':
      if (run.end) {
        const notDone = run.end.notDone;
        const dropped = run.end.dropped.map((d) => d.seq);
        const missingIds = [...notDone, ...dropped].sort((a, b) => a - b);
        const title =
          run.end.reason === 'compute_limit'
            ? 'Partly done · out of hours for today'
            : run.end.reason === 'user_cancelled'
              ? 'Partly done · cancelled'
              : 'Partly done';
        return (
          <Card
            title={title}
            pills={<StatusPill look={runStatusLook('partial')} small />}
          >
            {run.end.reason === 'compute_limit' && (
              <RunCompute
                usedMin={run.compute.usedMin}
                counting={run.compute.counting}
              />
            )}
            {run.end.detail && <h3>{run.end.detail}</h3>}
            <DoneMissing done={done} missing={missingIds} />
            {dropped.length > 0 && (
              <ul className="fg2" style={{ margin: 0, paddingLeft: 18 }}>
                {run.end.dropped.map((d) => (
                  <li key={d.seq}>
                    #{d.seq} was dropped
                    {d.questionId ? (
                      <>
                        {' '}
                        because{' '}
                        <Link to={`/runs/${run.id}/questions/${d.questionId}`}>
                          a question
                        </Link>{' '}
                        expired
                      </>
                    ) : null}
                    .
                  </li>
                ))}
              </ul>
            )}
            {notDone.length > 0 && (
              <p className="fg2" style={{ margin: 0 }}>
                Not done: {joinIds(notDone)}.
              </p>
            )}
            {run.prs.length > 0 && <PrList prs={run.prs} />}
          </Card>
        );
      }
      if (run.partial?.reason === 'compute') {
        const nd = run.tasks.find((t) => t.state === 'not_done');
        return (
          <Card
            title="Partly done · out of hours for today"
            pills={<StatusPill look={runStatusLook('partial')} small />}
          >
            <RunCompute
              usedMin={run.compute.usedMin}
              counting={run.compute.counting}
            />
            <p className="fg2">
              Today's working hours ran out.{' '}
              {nd && (
                <>
                  #{nd.id} {nd.title} was{' '}
                  <strong style={{ color: 'var(--fg)' }}>not done</strong>; its
                  partial work is in the draft PR.
                </>
              )}
            </p>
            <PrList prs={run.prs} />
          </Card>
        );
      }
      return (
        <Card
          title="Partly done"
          pills={<StatusPill look={runStatusLook('partial')} small />}
        >
          <div
            style={{
              display: 'grid',
              gridTemplateColumns: 'repeat(auto-fit, minmax(180px, 1fr))',
              gap: 12,
            }}
          >
            <div
              style={{
                padding: 12,
                borderRadius: 8,
                background: 'var(--ok-bg)',
              }}
            >
              <div
                style={{ fontSize: 12, fontWeight: 600, color: 'var(--ok)' }}
              >
                Done · {done.length} tasks
              </div>
              <div className="mono" style={{ fontSize: 13, marginTop: 4 }}>
                {done.map((d) => `#${d}`).join(', ') || 'none'}
              </div>
            </div>
            <div
              style={{
                padding: 12,
                borderRadius: 8,
                background: 'var(--warn-bg)',
              }}
            >
              <div
                style={{ fontSize: 12, fontWeight: 600, color: 'var(--warn)' }}
              >
                Missing · {missing.length} tasks
              </div>
              <div className="mono" style={{ fontSize: 13, marginTop: 4 }}>
                {missing.map((d) => `#${d}`).join(', ')}
              </div>
            </div>
          </div>
          <ul className="fg2" style={{ margin: 0, paddingLeft: 18 }}>
            <li>
              {run.id === 'run_7f3c2a91'
                ? '3 tasks dropped because a question expired: #4 asked where to store export history, and #5 and #7 depend on it.'
                : run.partial?.detail}
            </li>
          </ul>
          {run.prs.length > 0 && <PrList prs={run.prs} />}
        </Card>
      );

    case 'failed':
      return (
        <Card
          title="Failed"
          pills={
            <>
              <StatusPill look={runStatusLook('failed')} small />
              {run.refunded && (
                <Pill tone="neu" small>
                  Refunded
                </Pill>
              )}
            </>
          }
        >
          <h3>{run.end?.detail ?? run.failureReason ?? 'The run failed'}</h3>
          {!run.end && (
            <p className="fg2">
              <span className="mono">pnpm install</span> couldn't reach{' '}
              <span className="mono">npm.acme.internal</span>. The sandbox only
              reaches hosts you allow.
            </p>
          )}
          {run.refunded && (
            <div className="alert alert-ok">
              <Icon name="check" size={15} strokeWidth={2.4} />
              Refunded: you got back the working hours this run used.
            </div>
          )}
          <div className="row wrap" style={{ gap: 8 }}>
            {(!run.end || run.end.reason === 'setup_failed') && (
              <Link
                to={`/settings/repos/${repoNames.find((r) => r === 'acme/web') ?? repoNames[0]}`}
                className="btn"
                style={{ height: 40 }}
              >
                {run.end ? 'Check the repo setup' : 'Add allowed host'}
              </Link>
            )}
          </div>
        </Card>
      );

    case 'done': {
      const you = run.decisions.filter((d) => d.by === 'You').length;
      const arb = run.decisions.filter((d) => d.by === 'Arbiter').length;
      return (
        <Card
          title="Done"
          pills={<StatusPill look={runStatusLook('done')} small />}
        >
          <p className="fg2">
            {run.tasks.length} tasks · {you} decision{you === 1 ? '' : 's'} by
            you · {arb} by the Arbiter · {formatMinutes(run.compute.usedMin)}{' '}
            compute
          </p>
          <PrList prs={run.prs} />
        </Card>
      );
    }

    case 'recovering':
      return (
        <Card
          title="Recovering"
          pills={<StatusPill look={runStatusLook('recovering')} small />}
        >
          <p className="fg2">
            Something failed on our side. We're restarting from the last saved
            progress. Finished tasks are kept, and this doesn't count as a new
            run.
          </p>
          <p className="fg2">
            Compute isn't counting while we recover. The work continues on{' '}
            <span className="mono">{run.branch}</span>.
          </p>
        </Card>
      );

    case 'cancelled':
      if (isOutOfHours(run)) return <OutOfHoursCard run={run} />;
      return (
        <Card
          title="Cancelled"
          pills={
            <>
              <StatusPill look={runStatusLook('cancelled')} small />
              {run.end?.refunded && (
                <Pill tone="neu" small>
                  Refunded
                </Pill>
              )}
            </>
          }
        >
          {run.end ? (
            <>
              <p className="fg2">
                {run.end.detail ?? 'The run was cancelled.'}
              </p>
              {run.end.refunded && (
                <div className="alert alert-ok">
                  <Icon name="check" size={15} strokeWidth={2.4} />
                  Refunded: you got back the working hours this run used.
                </div>
              )}
              {run.resumableUntil &&
                new Date(run.resumableUntil).getTime() > Date.now() && (
                  <ResumeRun run={run} />
                )}
              {run.end.reason === 'github_revoked' && (
                <Link
                  to="/settings"
                  className="btn"
                  style={{ alignSelf: 'flex-start', height: 40 }}
                >
                  Reconnect GitHub
                </Link>
              )}
            </>
          ) : (
            <p className="fg2">
              You cancelled this run. Work merged before that stays on{' '}
              <span className="mono">{run.branch}</span>.
            </p>
          )}
        </Card>
      );

    default:
      return null;
  }
}

/**
 * A run that can't go on until the user answers a question of the planner, the Arbiter or a
 * review step. (The plan approval has its own card.)
 */
function AnswerCard({
  run,
  question,
  questionHref,
}: {
  run: Run;
  question?: Question;
  questionHref?: string;
}) {
  const done = run.tasks.filter((t) => t.state === 'merged').map((t) => t.id);
  const blocks = question?.blocks ?? [];
  const open = run.questionIds?.length ?? 0;
  // The run knows its open questions before their text is loaded.
  const href =
    questionHref ??
    (run.questionIds?.[0] && `/runs/${run.id}/questions/${run.questionIds[0]}`);
  return (
    <Card
      title="Waiting for your answer"
      pills={
        <>
          <StatusPill look={NEEDS_INPUT} small />
          {isPaused(run) && <StatusPill look={PAUSED} small />}
        </>
      }
    >
      {question && (
        <h3>
          <Rich text={question.prompt} />
        </h3>
      )}
      <p className="fg2">
        {open > 1
          ? `${open} questions wait for you. The run goes on when you answer them.`
          : 'The run goes on when you answer.'}
        {done.length > 0 &&
          ` ${done.length === 1 ? 'Task' : 'Tasks'} ${joinIds(done)} ${done.length === 1 ? 'is' : 'are'} done.`}
        {blocks.length > 0 &&
          ` ${blocks.length === 1 ? 'Task' : 'Tasks'} ${joinIds(blocks)} ${blocks.length === 1 ? 'waits' : 'wait'} for this question.`}
      </p>
      <div className="row wrap" style={{ gap: 12, fontSize: 13 }}>
        {!run.compute.counting && (
          <span className="row fg2" style={{ gap: 6 }}>
            <Icon name="pause" size={14} />
            Compute stopped at{' '}
            <strong className="mono" style={{ color: 'var(--fg)' }}>
              {formatMinutes(run.compute.usedMin)}
            </strong>
          </span>
        )}
        {question && (
          <span className="mono" style={{ color: 'var(--need-ink)' }}>
            expires in {question.expiresIn}
          </span>
        )}
      </div>
      {href && (
        <Link
          to={href}
          className="btn btn-need"
          style={{ alignSelf: 'flex-start', height: 40 }}
        >
          Answer the question
        </Link>
      )}
    </Card>
  );
}

/** A run that stopped because the hours ran out: why, how to get more, and Resume. */
function OutOfHoursCard({ run }: { run: Run }) {
  const resumable =
    Boolean(run.resumableUntil) &&
    new Date(run.resumableUntil!).getTime() > Date.now();
  return (
    <Card
      title="Out of working hours"
      pills={<StatusPill look={runStatusLook('cancelled')} small />}
    >
      <p className="fg2">
        {run.end?.detail ??
          'You ran out of working hours, so the run saved its work and stopped.'}
      </p>
      <a href={moreHoursMailto()}>Need more hours?</a>
      {resumable && <ResumeRun run={run} outOfHours />}
    </Card>
  );
}

/**
 * A start or resume refusal for the hours: `no_hours` offers the mailto, or Connect GitHub
 * when no trial was claimed; `low_hours` offers `onAccept` (Resume anyway). Missing GitHub access
 * or a missing API key links to where to fix it; others show the message.
 */
function RefusalError({
  error,
  pending,
  onAccept,
}: {
  error: ApiError;
  pending: boolean;
  onAccept: () => void;
}) {
  if (error.code === 'low_hours') {
    return (
      <div role="alert" className="alert alert-warn row wrap" style={{ gap: 12 }}>
        <Icon name="alert" size={16} />
        <span className="grow">{error.message}</span>
        <button
          type="button"
          className="btn btn-sm btn-primary"
          disabled={pending}
          onClick={onAccept}
        >
          Resume anyway
        </button>
      </div>
    );
  }
  if (error.code === 'no_hours') {
    return (
      <div role="alert" className="alert alert-err row wrap" style={{ gap: 12 }}>
        <span className="grow">{error.message}</span>
        {error.details?.trial === 'none' ? (
          <a className="btn btn-sm" href={githubConnectUrl('settings')}>
            Connect GitHub
          </a>
        ) : (
          <a href={moreHoursMailto()}>Need more hours?</a>
        )}
      </div>
    );
  }
  if (error.code === 'github_not_connected' || error.code === 'github_revoked') {
    return (
      <div role="alert" className="alert alert-err row wrap" style={{ gap: 12 }}>
        <span className="grow">{error.message}</span>
        <Link className="btn btn-sm" to="/settings#github">
          {error.code === 'github_revoked' ? 'Reconnect GitHub' : 'Connect GitHub'}
        </Link>
      </div>
    );
  }
  if (error.code === 'claude_access_missing' || error.code === 'codex_access_missing') {
    return (
      <div role="alert" className="alert alert-err row wrap" style={{ gap: 12 }}>
        <span className="grow">{error.message}</span>
        <Link className="btn btn-sm" to="/settings#ai-access">
          Add the API key
        </Link>
      </div>
    );
  }
  return <span className="alert alert-err">{error.message}</span>;
}

/** An active run waiting for the AI provider: until when, and that compute isn't counting. */
function WaitingForAiCard({ run }: { run: Run }) {
  // A reset that passed already (an earlier, short limit) is unknown.
  const resetsAt =
    run.aiResetsAt && new Date(run.aiResetsAt).getTime() > Date.now() ? run.aiResetsAt : null;
  return (
    <Card
      title={WAITING_FOR_AI.label}
      pills={<StatusPill look={WAITING_FOR_AI} small />}
    >
      <p className="fg2">
        {resetsAt
          ? `Your AI usage resets at ${formatResetTime(resetsAt)}. The run continues by itself.`
          : "The AI provider isn't answering. The run continues when it does."}
      </p>
      <p className="fg2">
        Compute isn't counting while the run waits. The work continues on{' '}
        <span className="mono">{run.branch}</span>.
      </p>
    </Card>
  );
}

/**
 * Resume run: while `resumableUntil` is ahead (7 days after a user cancel, or after an
 * `ai_unavailable` end). Free. Before the AI usage resets, it asks first: the run would wait again.
 */
function ResumeRun({ run, outOfHours }: { run: Run; outOfHours?: boolean }) {
  const resume = useResumeRun(run.id);
  const [ask, setAsk] = useState(false);
  // An out-of-hours run resumes only with hours left; the balance says so.
  const balance = useHoursBalance({ enabled: Boolean(outOfHours) });
  const noHours = Boolean(outOfHours) && (balance.data?.leftMs ?? 0) <= 0;
  const resetsAt =
    !outOfHours && run.aiResetsAt && new Date(run.aiResetsAt).getTime() > Date.now()
      ? run.aiResetsAt
      : null;
  return (
    <div style={{ display: 'grid', gap: 6, justifyItems: 'start' }}>
      <button
        type="button"
        className="btn"
        style={{ height: 40 }}
        disabled={resume.isPending || (Boolean(outOfHours) && (balance.isPending || noHours))}
        onClick={() => (resetsAt ? setAsk(true) : resume.mutate())}
      >
        {outOfHours ? 'Resume' : 'Resume run'}
      </button>
      {outOfHours && noHours && !balance.isPending && (
        <span className="fg3">Get more hours to resume</span>
      )}
      {ask && resetsAt && (
        <ConfirmFrame>
          <div
            role="alertdialog"
            aria-labelledby="resume-t"
            className="alert alert-warn row wrap"
            style={{ gap: 12 }}
          >
            <Icon name="alert" size={16} />
            <span id="resume-t" className="grow">
              Your usage resets at {formatResetTime(resetsAt)}. Resuming before
              that will wait again.
            </span>
            <button
              type="button"
              className="btn btn-sm btn-primary"
              disabled={resume.isPending}
              onClick={() => {
                setAsk(false);
                resume.mutate();
              }}
            >
              Resume anyway
            </button>
            <button
              type="button"
              className="btn btn-sm"
              onClick={() => setAsk(false)}
              autoFocus
            >
              Not now
            </button>
          </div>
        </ConfirmFrame>
      )}
      <span className="fg2">Pick up where it stopped. Free.</span>
      <span className="fg3">
        Available until{' '}
        {new Date(run.resumableUntil!).toLocaleDateString(undefined, {
          dateStyle: 'medium',
        })}
      </span>
      {resume.error && (
        <RefusalError
          error={resume.error}
          pending={resume.isPending}
          onAccept={() => resume.mutate({ acceptLowHours: true })}
        />
      )}
    </div>
  );
}

function DoneMissing({ done, missing }: { done: number[]; missing: number[] }) {
  const box = (bg: string): React.CSSProperties => ({
    padding: 12,
    borderRadius: 8,
    background: bg,
  });
  return (
    <div
      style={{
        display: 'grid',
        gridTemplateColumns: 'repeat(auto-fit, minmax(180px, 1fr))',
        gap: 12,
      }}
    >
      <div style={box('var(--ok-bg)')}>
        <div style={{ fontSize: 12, fontWeight: 600, color: 'var(--ok)' }}>
          Done · {done.length} tasks
        </div>
        <div className="mono" style={{ fontSize: 13, marginTop: 4 }}>
          {done.map((d) => `#${d}`).join(', ') || 'none'}
        </div>
      </div>
      <div style={box('var(--warn-bg)')}>
        <div style={{ fontSize: 12, fontWeight: 600, color: 'var(--warn)' }}>
          Missing · {missing.length} tasks
        </div>
        <div className="mono" style={{ fontSize: 13, marginTop: 4 }}>
          {missing.map((d) => `#${d}`).join(', ') || 'none'}
        </div>
      </div>
    </div>
  );
}

export { APPROVAL_NEEDS_TEXT };

/**
 * The task list waiting for approval. Approve and Send feedback answer the run's open approval
 * question through the API, and the sent state comes from the answer.
 */
export function ApprovalCard({
  run,
  question,
}: {
  run: Run;
  question: Question;
}) {
  const [feedback, setFeedback] = useState('');
  const prs = prCount(run);
  const [error, setError] = useState<string | null>(null);
  const answer = useAnswerQuestion();
  const answered = answer.data?.question.answer;
  const sent = answered
    ? answered.optionId === 'approve'
      ? 'approved'
      : 'feedback'
    : null;
  const oneRepo = run.repos.length === 1 ? run.repos[0]?.name : undefined;

  const send = async (approve: boolean) => {
    const text = feedback.trim();
    if (!approve && !text) {
      setError(APPROVAL_NEEDS_TEXT);
      return;
    }
    setError(null);
    try {
      await answer.mutateAsync({
        questionId: question.apiId ?? question.id,
        ...(approve ? { optionId: 'approve' } : { text }),
      });
    } catch (e) {
      setError(
        e instanceof Error ? e.message : "Couldn't send the answer. Try again.",
      );
    }
  };

  return (
    <Card
      title="Waiting for approval"
      pills={<StatusPill look={runStatusLook('waiting_for_you')} small />}
    >
      <p className="fg2">
        The plan has {run.tasks.length} task{run.tasks.length === 1 ? '' : 's'}{' '}
        across{' '}
        {run.repos.map((r, i) => (
          <span key={r.name}>
            {i > 0 && ' and '}
            <span className="mono">{r.name}</span>
          </span>
        ))}
        . Nothing runs until you approve.
      </p>
      {prs !== null && (
        <p className="fg2">
          {prs === 1
            ? 'This run opens one PR per repo.'
            : `This run opens ${prs} stacked PRs.`}
        </p>
      )}
      <ol className="mini-list">
        {run.tasks.map((t) => (
          <li key={t.id}>
            <span className="mono fg3" style={{ width: 20 }}>
              {t.id}
            </span>
            <span className="grow">
              {t.title}
              {t.deps.length > 0 && (
                <span className="fg3"> · after {t.deps.join(', ')}</span>
              )}
            </span>
            {oneRepo && (
              <span className="mono fg3" style={{ fontSize: 12 }}>
                {oneRepo}
              </span>
            )}
          </li>
        ))}
      </ol>
      {sent ? (
        <p role="status" className="alert alert-ok">
          <Icon name="check" size={15} strokeWidth={2.4} />
          {sent === 'approved'
            ? 'Plan approved. The run starts now.'
            : 'Feedback sent. The planner is revising the tasks.'}
        </p>
      ) : (
        <>
          <div className="field">
            <label htmlFor="fb" className="fg2" style={{ fontSize: 12.5 }}>
              Feedback for the planner (optional)
            </label>
            <textarea
              id="fb"
              rows={2}
              className="textarea"
              value={feedback}
              onChange={(e) => {
                setFeedback(e.target.value);
                if (error === APPROVAL_NEEDS_TEXT) setError(null);
              }}
              placeholder="e.g. Put the export button in the report toolbar, not the footer"
            />
          </div>
          {error && (
            <p role="alert" className="alert alert-warn" style={{ margin: 0 }}>
              {error}
            </p>
          )}
          <div className="row wrap" style={{ gap: 8 }}>
            <button
              type="button"
              className="btn btn-primary"
              style={{ height: 40 }}
              disabled={answer.isPending}
              onClick={() => void send(true)}
            >
              Approve plan
            </button>
            <button
              type="button"
              className="btn"
              style={{ height: 40 }}
              disabled={answer.isPending}
              onClick={() => void send(false)}
            >
              Send feedback
            </button>
          </div>
        </>
      )}
    </Card>
  );
}
