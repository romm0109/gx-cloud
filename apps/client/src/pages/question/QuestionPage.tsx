// Question form, mobile-first (brief §6.5; screens/Question.dc.html, QuestionStates.dc.html).
// Preview states with ?state=sent|followup|answered|expired.
import {
  useCallback,
  useEffect,
  useMemo,
  useState,
  type ReactNode,
} from 'react';
import { Link, useParams, useSearchParams } from 'react-router';
import {
  toClientQuestion,
  useAnswerQuestion,
  useQuestion,
} from '../../api/questions';
import { toClientRun, useRun } from '../../api/runs';
import { useHoursBalance } from '../../api/usage';
import { Icon } from '../../components/Icon';
import { EmptyState, EvidenceBlock, Rich } from '../../components/ui';
import { getRun } from '../../data/mock';
import {
  findQuestion,
  followUps,
  openQuestionsForRun,
} from '../../data/questions-extra';
import { formatMinutes } from '../../data/status';
import type { Question, Run } from '../../data/types';
import {
  APPROVAL_NEEDS_TEXT,
  ExpiryBox,
  KIND_LABEL,
  OTHER,
  OptionCards,
  SubmitButton,
  onSubmitWith,
  tasksPhrase,
  useAnswer,
  useMinutesLeft,
  type Answer,
} from './QuestionForm';
import { usePageActions } from '../../layout/PageActions';
import './question.css';

type Phase = 'asking' | 'followup' | 'sent';
type Preview = 'sent' | 'followup' | 'answered' | 'expired' | null;

/** What the question page needs of the run. */
type RunInfo = Pick<Run, 'id' | 'title' | 'tasks'>;
type Submit = (q: Question, a: Answer) => Promise<void>;

const cap = (s: string) => s.charAt(0).toUpperCase() + s.slice(1);

/** After an answer, the page checks this often, for this long, whether a follow-up was asked. */
export const FOLLOW_UP_POLL_MS = 3_000;
export const FOLLOW_UP_WAIT_MS = 60_000;
/** After the countdown reaches zero, how often the page asks whether the question expired. */
export const EXPIRED_REFETCH_MS = 5_000;

export function QuestionPage() {
  const { runId, questionId } = useParams();
  const [params] = useSearchParams();
  const preview = (
    ['sent', 'followup', 'answered', 'expired'].includes(
      params.get('state') ?? '',
    )
      ? params.get('state')
      : null
  ) as Preview;

  const sample = findQuestion(questionId);
  if (preview || sample)
    return <SampleQuestion runId={runId} base={sample} preview={preview} />;
  return <LoadedQuestion runId={runId} questionId={questionId} />;
}

function NotFound({ runId }: { runId?: string }) {
  return (
    <div className="q-wrap">
      <Bar runId={runId} />
      <div className="q-body">
        <EmptyState
          icon="alert"
          title="Question not found"
          action={<Link to="/runs">Back to runs</Link>}
        >
          This question doesn't exist or belongs to another account.
        </EmptyState>
      </div>
    </div>
  );
}

const sampleSubmit: Submit = async () => {};

/** Sample data: a `?state=` preview or one of the sample question ids. */
function SampleQuestion({
  runId,
  base,
  preview,
}: {
  runId?: string;
  base?: Question;
  preview: Preview;
}) {
  const run = getRun(base?.runId ?? runId);
  if (!base || !run) return <NotFound runId={runId} />;
  const followUp = followUps[base.id];
  // Key by question + preview so state resets when moving to the next question.
  return (
    <QuestionView
      key={`${base.id}:${preview ?? ''}`}
      base={base}
      run={run}
      preview={preview}
      openIds={openQuestionsForRun(run.id).map((x) => x.id)}
      followUp={followUp}
      submit={sampleSubmit}
    />
  );
}

/** A real question from `GET /api/v1/questions/:questionId`. */
function LoadedQuestion({
  runId,
  questionId,
}: {
  runId?: string;
  questionId?: string;
}) {
  const [pollUntil, setPollUntil] = useState<number | null>(null);
  const [now, setNow] = useState(() => Date.now());
  const polling = pollUntil !== null && now < pollUntil;
  const { data, isLoading, error, refetch } = useQuestion(questionId, {
    refetchInterval: polling ? FOLLOW_UP_POLL_MS : false,
  });
  const followUpId = data?.question.followUpId ?? undefined;
  const followUpQuery = useQuestion(followUpId);
  const answer = useAnswerQuestion();
  const hours = useHoursBalance();
  const noHours = hours.data ? hours.data.leftMs <= 0 : false;
  const runQuery = useRun(data?.run.id);
  const fullRun = useMemo(
    () => (runQuery.data ? toClientRun(runQuery.data.run) : undefined),
    [runQuery.data],
  );
  const tasks = useMemo(() => fullRun?.tasks ?? [], [fullRun]);

  // Stop polling once the wait is over.
  useEffect(() => {
    if (pollUntil === null) return;
    const t = window.setTimeout(
      () => setNow(Date.now()),
      Math.max(0, pollUntil - Date.now()) + 10,
    );
    return () => window.clearTimeout(t);
  }, [pollUntil]);

  const base = useMemo(
    () => (data ? toClientQuestion(data.question) : null),
    [data],
  );
  const followUp = useMemo(() => {
    const fu = followUpQuery.data?.question;
    return fu && fu.status === 'open'
      ? { question: toClientQuestion(fu) }
      : undefined;
  }, [followUpQuery.data]);
  // The open questions when the page opened, so "Next question" still counts the answered one.
  const [openIds, setOpenIds] = useState<string[] | null>(null);
  useEffect(() => {
    if (data && openIds === null) setOpenIds(data.openQuestionIds);
  }, [data, openIds]);

  const onExpired = useCallback(() => {
    void refetch();
  }, [refetch]);

  const submit: Submit = async (q, a) => {
    await answer.mutateAsync({
      questionId: q.apiId ?? q.id,
      ...(a.optionId === OTHER ? { text: a.label } : { optionId: a.optionId }),
    });
  };

  if (isLoading) {
    return (
      <div className="q-wrap">
        <Bar runId={runId} />
        <div className="q-body" role="status">
          Loading question…
        </div>
      </div>
    );
  }
  if (error?.status === 404) return <NotFound runId={runId} />;
  if (error || !data || !base) {
    return (
      <div className="q-wrap">
        <Bar runId={runId} />
        <div className="q-body" role="alert">
          {error?.message ?? "Couldn't load the question."}
        </div>
      </div>
    );
  }
  const run: RunInfo = { id: data.run.id, title: data.run.title, tasks };
  return (
    <QuestionView
      key={base.id}
      base={base}
      run={run}
      preview={null}
      openIds={openIds ?? data.openQuestionIds}
      followUp={followUp}
      autoFollowUp
      noHours={noHours}
      submit={submit}
      onExpired={onExpired}
      onAnswered={(q) => {
        if (q.id !== base.id) return;
        const until = Date.now() + FOLLOW_UP_WAIT_MS;
        setNow(Date.now());
        setPollUntil(until);
      }}
    />
  );
}

function QuestionView({
  base,
  run,
  preview,
  openIds,
  followUp,
  autoFollowUp = false,
  noHours = false,
  submit,
  onAnswered,
  onExpired,
}: {
  base: Question;
  run: RunInfo;
  preview: Preview;
  /** The run's open question ids, oldest first. */
  openIds: string[];
  followUp?: { question: Question; about?: string };
  /** Show the follow-up as soon as it appears after the answer was sent (real questions). */
  autoFollowUp?: boolean;
  /** The account has no working hours left: answering ends the run. */
  noHours?: boolean;
  submit: Submit;
  onAnswered?: (q: Question) => void;
  /** Called when the countdown reaches zero, and every few seconds after, until the API says `expired`. */
  onExpired?: () => void;
}) {
  const recommended =
    base.options.find((o) => o.recommended) ?? base.options[0];
  const q: Question =
    preview === 'answered' && base.status !== 'answered'
      ? {
          ...base,
          status: 'answered',
          answer: { optionId: recommended?.id, by: 'you', at: 'Today 10:14' },
        }
      : preview === 'expired' && base.status !== 'expired'
        ? { ...base, status: 'expired', expiredAt: '12:22' }
        : base;

  const index = openIds.indexOf(q.id);
  const others = openIds.filter((id) => id !== q.id);
  const nextId = index >= 0 ? openIds[index + 1] : others[0];
  const nextNumber = nextId ? openIds.indexOf(nextId) + 1 : 0;

  const [phase, setPhase] = useState<Phase>(
    preview === 'sent'
      ? 'sent'
      : preview === 'followup' && followUp
        ? 'followup'
        : 'asking',
  );
  const [chosen, setChosen] = useState<Answer | null>(
    preview === 'sent' && recommended
      ? { optionId: recommended.id, label: recommended.label }
      : null,
  );
  const [shownFollowUp, setShownFollowUp] = useState<string | null>(null);
  const left = useMinutesLeft(
    q.status === 'open' ? q.expiresInMin : 0,
    q.status === 'open' ? q.expiresAt : undefined,
  );
  const timedOut = q.status === 'open' && phase === 'asking' && left <= 0;

  // The window ran out on this page: ask the server, which expires the question.
  useEffect(() => {
    if (!timedOut || !onExpired) return;
    onExpired();
    const t = window.setInterval(onExpired, EXPIRED_REFETCH_MS);
    return () => window.clearInterval(t);
  }, [timedOut, onExpired]);

  // A follow-up asked after the answer: show it once.
  useEffect(() => {
    if (
      autoFollowUp &&
      phase === 'sent' &&
      followUp &&
      shownFollowUp !== followUp.question.id
    ) {
      setShownFollowUp(followUp.question.id);
      setPhase('followup');
    }
  }, [autoFollowUp, phase, followUp, shownFollowUp]);

  // Move focus to the top of each new state so screen readers hear it.
  useEffect(() => {
    if (phase !== 'asking') document.getElementById('q-heading')?.focus();
  }, [phase]);

  if (phase === 'sent') {
    const blocks = q.blocks;
    return (
      <div className="q-wrap">
        <Bar runId={run.id} />
        <section className="q-sent fade-in" aria-live="polite">
          <span className="q-sent-mark" aria-hidden="true">
            <Icon name="check" size={28} strokeWidth={2.4} />
          </span>
          <h1
            id="q-heading"
            tabIndex={-1}
            className="q-title"
            style={{ outline: 'none' }}
          >
            {q.kind !== 'approval'
              ? 'Answer sent. The run continues.'
              : chosen?.optionId === 'approve'
                ? 'Tasks approved. The run starts now.'
                : 'Feedback sent. The planner is making a new list.'}
          </h1>
          <p className="fg2">
            {chosen && q.kind !== 'approval' && (
              <>
                You chose{' '}
                <strong style={{ color: 'var(--fg)' }}>
                  <Rich text={chosen.label} />
                </strong>
                .{' '}
              </>
            )}
            {blocks.length > 0 && (
              <>{cap(tasksPhrase(blocks))} back in the queue.</>
            )}
          </p>
          <div
            className="stack"
            style={{ width: '100%', marginTop: 8, gap: 10 }}
          >
            {nextId ? (
              <>
                <Link
                  to={`/runs/${run.id}/questions/${nextId}`}
                  className="q-btn q-btn-need"
                >
                  Next question ({nextNumber} of {openIds.length})
                </Link>
                <Link to={`/runs/${run.id}`} className="q-btn q-btn-line">
                  Back to run
                </Link>
              </>
            ) : (
              <Link to={`/runs/${run.id}`} className="q-btn q-btn-primary">
                Open the run
              </Link>
            )}
          </div>
        </section>
      </div>
    );
  }

  if (phase === 'followup' && followUp) {
    return (
      <FollowUpForm
        q={followUp.question}
        about={followUp.about ?? chosen?.label ?? ''}
        run={run}
        noHours={noHours}
        submit={submit}
        onSent={(a) => {
          setChosen(a);
          setPhase('sent');
          onAnswered?.(followUp.question);
        }}
      />
    );
  }

  if (q.status === 'answered') return <Answered q={q} run={run} />;
  if (q.status === 'withdrawn') return <Withdrawn q={q} run={run} />;
  if (q.status === 'expired' || timedOut)
    return (
      <Expired q={timedOut ? { ...q, expiredAt: 'just now' } : q} run={run} />
    );

  const onSent = (a: Answer) => {
    setChosen(a);
    setPhase('sent');
    onAnswered?.(q);
  };
  if (q.kind === 'approval')
    return (
      <ApprovalForm
        q={q}
        run={run}
        left={left}
        noHours={noHours}
        submit={submit}
        onSent={onSent}
      />
    );

  return (
    <AskForm
      q={q}
      run={run}
      left={left}
      progress={
        openIds.length > 1 && index >= 0
          ? { index, total: openIds.length }
          : undefined
      }
      noHours={noHours}
      submit={submit}
      onSent={onSent}
    />
  );
}

/** Sends the answer; keeps the server's message to show above the submit button. */
function useSend(q: Question, submit: Submit, onSent: (a: Answer) => void) {
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const send = async (a: Answer) => {
    setBusy(true);
    setError(null);
    try {
      await submit(q, a);
      onSent(a);
    } catch (e) {
      setError(
        e instanceof Error ? e.message : "Couldn't send the answer. Try again.",
      );
    } finally {
      setBusy(false);
    }
  };
  return { error, busy, send };
}

export const NO_HOURS_TEXT =
  'No working hours left. Answering will end this run as Partly done; finished work is still published.';

/** Above an answerable form when the account's working hours are used up. */
function NoHoursNotice() {
  return (
    <div
      role="status"
      className="q-note q-note-warn"
      style={{ margin: '16px 16px 0' }}
    >
      <Icon
        name="alert"
        size={18}
        strokeWidth={2.2}
        style={{ color: 'var(--warn)', marginTop: 2, flexShrink: 0 }}
      />
      <div>{NO_HOURS_TEXT}</div>
    </div>
  );
}

function SendError({ message }: { message: string | null }) {
  if (!message) return null;
  return (
    <p role="alert" className="q-note q-note-warn" style={{ margin: 0 }}>
      {message}
    </p>
  );
}

function Bar({ runId, right }: { runId?: string; right?: ReactNode }) {
  return (
    <header className="q-bar">
      <Link
        to={runId ? `/runs/${runId}` : '/runs'}
        className="q-back"
        aria-label="Back to run"
      >
        <Icon
          name="chevronRight"
          size={20}
          style={{ transform: 'rotate(180deg)' }}
        />
      </Link>
      <span className="grow" style={{ fontWeight: 600 }}>
        Question
      </span>
      {right && (
        <span className="fg3" style={{ fontSize: 13 }}>
          {right}
        </span>
      )}
    </header>
  );
}

function TaskContext({
  q,
  run,
  compact,
}: {
  q: Question;
  run: RunInfo;
  compact?: boolean;
}) {
  const task = run.tasks.find((t) => t.id === q.taskId);
  const hasTask = q.taskId > 0;
  if (compact) {
    return (
      <div className="fg3" style={{ fontSize: 13 }}>
        {run.title}
        {hasTask && (
          <>
            {' '}
            · <span className="mono">#{q.taskId}</span>
          </>
        )}
      </div>
    );
  }
  const kind = KIND_LABEL[q.kind];
  return (
    <div className="stack" style={{ gap: 6 }}>
      <div className="row wrap fg3" style={{ gap: 8, fontSize: 13 }}>
        {kind && <span className="q-task-chip">{kind}</span>}
        <span>{run.title}</span>
      </div>
      {hasTask && (
        <div className="row wrap" style={{ gap: 6, fontSize: 13 }}>
          <span className="mono q-task-chip">#{q.taskId}</span>
          {task && <span className="fg2">{task.title}</span>}
        </div>
      )}
      {q.blocks.length > 0 && (
        <div className="fg2" style={{ fontSize: 13 }}>
          Blocks {q.blocks.length === 1 ? 'task' : 'tasks'}{' '}
          {q.blocks.join(', ')}
        </div>
      )}
    </div>
  );
}

function AskForm({
  q,
  run,
  left,
  progress,
  noHours,
  submit,
  onSent,
}: {
  q: Question;
  run: RunInfo;
  left: number;
  progress?: { index: number; total: number };
  noHours: boolean;
  submit: Submit;
  onSent: (a: Answer) => void;
}) {
  const a = useAnswer(q);
  const s = useSend(q, submit, onSent);
  useSendAnswerAction(!a.valid || s.busy, s.busy);
  return (
    <div className="q-wrap">
      <Bar
        runId={run.id}
        right={
          progress && `Question ${progress.index + 1} of ${progress.total}`
        }
      />
      {progress && (
        <div className="q-progress" aria-hidden="true">
          {Array.from({ length: progress.total }, (_, i) => (
            <span key={i} className={i <= progress.index ? 'on' : undefined} />
          ))}
        </div>
      )}
      {noHours && <NoHoursNotice />}
      <form
        id="q-form"
        className="q-body split-fold"
        aria-labelledby="q-heading"
        onSubmit={onSubmitWith(
          a.valid && !s.busy,
          () => void s.send(a.answer()),
        )}
      >
        <div className="fold-content q-col">
          <TaskContext q={q} run={run} />
          <h1
            id="q-heading"
            tabIndex={-1}
            className="q-title"
            style={{ outline: 'none' }}
          >
            {q.prompt}
          </h1>
          <p className="fg2 q-reason">
            <Rich text={q.reason} />
          </p>
          {q.quotes?.map((quote, i) => (
            <blockquote key={`quote-${i}`} className="q-quote">
              <span className="q-quote-label">From the spec</span>
              <Rich text={quote} />
            </blockquote>
          ))}
          {q.notes?.map((note, i) => (
            <blockquote key={`note-${i}`} className="q-quote">
              <span className="q-quote-label">What the agent reported</span>
              <Rich text={note} />
            </blockquote>
          ))}
          {q.evidence?.map((e, i) => (
            <EvidenceBlock key={`code-${i}`} evidence={e} compact />
          ))}
        </div>
        <div className="fold-controls q-col">
          <OptionCards
            q={q}
            pick={a.pick}
            onPick={a.setPick}
            text={a.text}
            onText={a.setText}
          />
          <ExpiryBox minutes={left} blocks={q.blocks} />
          <SendError message={s.error} />
          <SubmitButton disabled={!a.valid || s.busy} />
        </div>
      </form>
    </div>
  );
}

/** Registers **Send answer** as the page's primary action; it submits the question form. */
function useSendAnswerAction(disabled: boolean, busy: boolean) {
  usePageActions([
    {
      id: 'question-send',
      label: 'Send',
      longLabel: 'Send answer',
      icon: 'send',
      kind: 'primary',
      disabled,
      busy,
      onSelect: () =>
        (
          document.getElementById('q-form') as HTMLFormElement | null
        )?.requestSubmit(),
    },
  ]);
}

/** A task approval: the planned tasks, Approve, and feedback for a new list. */
function ApprovalForm({
  q,
  run,
  left,
  noHours,
  submit,
  onSent,
}: {
  q: Question;
  run: RunInfo;
  left: number;
  noHours: boolean;
  submit: Submit;
  onSent: (a: Answer) => void;
}) {
  const [text, setText] = useState('');
  const [missing, setMissing] = useState(false);
  const s = useSend(q, submit, onSent);
  const feedbackId = 'q-approval-feedback';
  const approve = () => void s.send({ optionId: 'approve', label: 'Approve' });
  const sendFeedback = () => {
    if (!text.trim()) return setMissing(true);
    void s.send({ optionId: OTHER, label: text.trim() });
  };
  return (
    <div className="q-wrap">
      <Bar runId={run.id} />
      {noHours && <NoHoursNotice />}
      <form
        className="q-body"
        aria-labelledby="q-heading"
        onSubmit={onSubmitWith(!s.busy, approve)}
      >
        <TaskContext q={q} run={run} />
        <h1
          id="q-heading"
          tabIndex={-1}
          className="q-title"
          style={{ outline: 'none' }}
        >
          {q.prompt}
        </h1>
        <p className="fg2 q-reason">
          <Rich text={q.reason} />
        </p>
        <ol className="q-ro" aria-label="Planned tasks">
          {run.tasks.map((t) => (
            <li key={t.id}>
              <span className="mono fg3" style={{ minWidth: 20 }}>
                {t.id}
              </span>
              <span>
                {t.title}
                {t.deps.length > 0 && (
                  <span className="fg3"> · after {t.deps.join(', ')}</span>
                )}
              </span>
            </li>
          ))}
        </ol>
        <label
          htmlFor={feedbackId}
          style={{ fontSize: 13, fontWeight: 500 }}
          className="fg2"
        >
          Feedback for the planner
        </label>
        <textarea
          id={feedbackId}
          className="q-other"
          rows={3}
          value={text}
          onChange={(e) => {
            setText(e.target.value);
            setMissing(false);
          }}
          placeholder="e.g. Split the checkout task into API and page"
        />
        <ExpiryBox minutes={left} blocks={[]} />
        <SendError message={missing ? APPROVAL_NEEDS_TEXT : s.error} />
        <button type="submit" className="q-btn q-btn-primary" disabled={s.busy}>
          Approve
        </button>
        <button
          type="button"
          className="q-btn q-btn-line"
          disabled={s.busy}
          onClick={sendFeedback}
        >
          Send feedback
        </button>
      </form>
    </div>
  );
}

function FollowUpForm({
  q,
  about,
  run,
  noHours = false,
  submit,
  onSent,
}: {
  q: Question;
  about: string;
  run: RunInfo;
  noHours?: boolean;
  submit: Submit;
  onSent: (a: Answer) => void;
}) {
  const a = useAnswer(q);
  const s = useSend(q, submit, onSent);
  const left = useMinutesLeft(q.expiresInMin, q.expiresAt);
  useSendAnswerAction(!a.valid || s.busy, s.busy);
  return (
    <div className="q-wrap">
      <Bar runId={run.id} right="Follow-up" />
      {noHours && <NoHoursNotice />}
      <form
        id="q-form"
        className="q-body fade-in"
        aria-labelledby="q-heading"
        onSubmit={onSubmitWith(
          a.valid && !s.busy,
          () => void s.send(a.answer()),
        )}
      >
        <div className="q-note q-note-info">
          <Icon
            name="info"
            size={18}
            strokeWidth={2.2}
            style={{ color: 'var(--accent)', marginTop: 2 }}
          />
          <div>
            <strong>We need one more detail</strong>
            <div className="fg2">
              About your answer: “<Rich text={about} />
              ”.
            </div>
          </div>
        </div>
        <TaskContext q={q} run={run} compact />
        <h1
          id="q-heading"
          tabIndex={-1}
          className="q-title q-title-sm"
          style={{ outline: 'none' }}
        >
          {q.prompt}
        </h1>
        <OptionCards
          q={q}
          pick={a.pick}
          onPick={a.setPick}
          text={a.text}
          onText={a.setText}
        />
        <p
          role="timer"
          aria-live="polite"
          className="fg2"
          style={{ fontSize: 13 }}
        >
          Expires in{' '}
          <span
            className="mono"
            style={{ color: 'var(--need-ink)', fontWeight: 600 }}
          >
            {formatMinutes(left)}
          </span>
        </p>
        <SendError message={s.error} />
        <SubmitButton disabled={!a.valid || s.busy} />
      </form>
    </div>
  );
}

function Answered({ q, run }: { q: Question; run: RunInfo }) {
  const ans = q.answer;
  const by =
    ans?.by === 'you' || ans?.by === 'You' ? 'you' : (ans?.by ?? 'you');
  return (
    <div className="q-wrap">
      <Bar runId={run.id} />
      <section className="q-body" aria-labelledby="q-heading">
        <div className="q-note q-note-ok">
          <Icon name="check" size={16} strokeWidth={2.6} />
          Answered by {by}
          {ans?.at && ` · ${ans.at}`}
        </div>
        <TaskContext q={q} run={run} compact />
        <h1 id="q-heading" className="q-title q-title-sm">
          {q.prompt}
        </h1>
        <ul className="q-ro" aria-label="Options">
          {ans?.text && (
            <li className="chosen">
              <ChosenMark />
              <span>
                <span style={{ fontWeight: 600 }}>{ans.text}</span>
                <span
                  className="fg3"
                  style={{ display: 'block', fontSize: 12.5 }}
                >
                  Your answer
                </span>
              </span>
            </li>
          )}
          {q.options.map((o) =>
            o.id === ans?.optionId ? (
              <li key={o.id} className="chosen">
                <ChosenMark />
                <span>
                  <span style={{ fontWeight: 600 }}>
                    <Rich text={o.label} />
                  </span>
                  <span
                    className="fg3"
                    style={{ display: 'block', fontSize: 12.5 }}
                  >
                    Your answer
                  </span>
                </span>
              </li>
            ) : (
              <li key={o.id}>
                <Rich text={o.label} />
              </li>
            ),
          )}
        </ul>
        <Link
          to={`/runs/${run.id}`}
          className="q-btn q-btn-line"
          style={{ marginTop: 8 }}
        >
          Open the run
        </Link>
      </section>
    </div>
  );
}

function ChosenMark() {
  return (
    <Icon
      name="check"
      size={18}
      strokeWidth={2.6}
      style={{ color: 'var(--ok)', marginTop: 2 }}
    />
  );
}

/** The tasks an expired escalation question dropped: the escalated task and the ones it blocked. */
function droppedTasks(q: Question): number[] {
  return [...new Set([...(q.taskId > 0 ? [q.taskId] : []), ...q.blocks])].sort(
    (a, b) => a - b,
  );
}

function Expired({ q, run }: { q: Question; run: RunInfo }) {
  // An escalation (or its follow-up) drops its tasks and the run goes on; any other question
  // expires before work started, so the run was cancelled and refunded.
  const escalation =
    q.kind === 'escalation' || (q.kind === 'follow_up' && q.taskId > 0);
  const dropped = escalation ? droppedTasks(q) : [];
  return (
    <div className="q-wrap">
      <Bar runId={run.id} />
      <section className="q-body" aria-labelledby="q-heading">
        <div className="q-note q-note-warn" role="status">
          <Icon
            name="clock"
            size={18}
            strokeWidth={2.2}
            style={{ color: 'var(--warn)', marginTop: 2 }}
          />
          <div>
            <strong style={{ color: 'var(--warn)' }}>
              This question expired at {q.expiredAt ?? 'its deadline'}
            </strong>
            {escalation ? (
              <div>
                {dropped.length > 0 && (
                  <>{cap(tasksPhrase(dropped, 'were'))} dropped. </>
                )}
                The rest of the run continued.
              </div>
            ) : (
              <div>
                The run was cancelled before any work started. It didn&rsquo;t
                use any of your working hours.
              </div>
            )}
          </div>
        </div>
        <TaskContext q={q} run={run} compact />
        <h1 id="q-heading" className="q-title q-title-sm fg2">
          {q.prompt}
        </h1>
        <ul className="q-ro expired" aria-label="Options (expired)">
          {q.options.map((o) => (
            <li key={o.id}>
              <Rich text={o.label} />
            </li>
          ))}
        </ul>
        {escalation ? (
          <p className="fg2" style={{ fontSize: 13.5 }}>
            The run ends{' '}
            <strong style={{ color: 'var(--fg)' }}>partly done</strong>.
            Continuing it costs 1 run and asks this question again first.
          </p>
        ) : null}
        <Link
          to={`/runs/${run.id}`}
          className="q-btn q-btn-primary"
          style={{ marginTop: 8 }}
        >
          {escalation ? 'Continue run' : 'Open the run'}
        </Link>
      </section>
    </div>
  );
}

function Withdrawn({ q, run }: { q: Question; run: RunInfo }) {
  return (
    <div className="q-wrap">
      <Bar runId={run.id} />
      <section className="q-body" aria-labelledby="q-heading">
        <div className="q-note q-note-info" role="status">
          <Icon
            name="info"
            size={18}
            strokeWidth={2.2}
            style={{ color: 'var(--accent)', marginTop: 2 }}
          />
          <div>
            <strong>This question was withdrawn because the run ended.</strong>
          </div>
        </div>
        <TaskContext q={q} run={run} compact />
        <h1 id="q-heading" className="q-title q-title-sm fg2">
          {q.prompt}
        </h1>
        <Link
          to={`/runs/${run.id}`}
          className="q-btn q-btn-line"
          style={{ marginTop: 8 }}
        >
          Open the run
        </Link>
      </section>
    </div>
  );
}
