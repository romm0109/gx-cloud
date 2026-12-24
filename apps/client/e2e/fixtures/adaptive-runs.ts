// Stub runs for the adaptive-layout page checks: a paused, a running, an open-question and an
// ended run, plus the questions API and the POSTs the tests watch. Shapes follow `RunDetail` and
// `QuestionView` in @graph-execution-cloud/contracts (not imported: the test runs in node).
import type { Page, Route } from '@playwright/test';
import { run as base } from './long-content';
import { stubApi } from './stub-api';

export const PAUSED_ID = 'run_paused01';
export const RUNNING_ID = 'run_running01';
export const QUESTION_RUN_ID = 'run_question01';
export const ENDED_ID = 'run_ended01';
export const QUESTION_ID = 'q_open01';

const iso = '2026-11-24T10:00:00.000Z';

const task = (seq: number, state: string, title: string) => ({
  id: `task_${seq}`,
  seq,
  engineTaskId: `t${seq}`,
  title,
  repo: 'e2e/app',
  state,
  blocked: false,
  waitingOnSeq: null,
  deps: seq > 1 ? [seq - 1] : [],
  activity: state === 'running' ? 'Writing the export endpoint' : null,
  summary: `Summary of ${title}`,
  linesAdded: 10,
  linesDeleted: 2,
  startedAt: iso,
  finishedAt: state === 'merged' ? iso : null,
  failureCause: null,
});

const tasks = [
  task(1, 'merged', 'Add the export model'),
  task(2, 'running', 'Write the export endpoint'),
  task(3, 'not_started', 'Add the export button'),
];

function makeRun(id: string, title: string, over: Record<string, unknown>) {
  return {
    ...base,
    id,
    title,
    url: `/runs/${id}`,
    repos: base.repos.map((r) => ({
      ...r,
      fullName: 'e2e/app',
      headBranch: `gx/${id}`,
      prNumber: null,
      prUrl: null,
    })),
    branch: `gx/${id}`,
    prs: [],
    slices: [],
    tasks,
    tasksDone: 1,
    tasksTotal: 3,
    endedAt: null,
    end: null,
    ...over,
  };
}

export const pausedRun = makeRun(PAUSED_ID, 'Paused export run', {
  status: 'partial',
  endedAt: iso,
});
export const runningRun = makeRun(RUNNING_ID, 'Running export run', { status: 'running' });
export const questionRun = makeRun(QUESTION_RUN_ID, 'Export run with a question', {
  status: 'running',
  needsInput: true,
  paused: true,
  firstOpenQuestionId: QUESTION_ID,
  openQuestionIds: [QUESTION_ID],
});
export const endedRun = makeRun(ENDED_ID, 'Ended export run', {
  status: 'cancelled',
  endedAt: iso,
});

export const question = {
  id: QUESTION_ID,
  runId: QUESTION_RUN_ID,
  runTitle: questionRun.title,
  kind: 'clarify',
  status: 'open',
  prompt: 'Which table should the export audit rows go to?',
  reason: 'The PRD does not say.',
  evidence: null,
  options: [
    { id: 'a', label: 'audit_log', detail: 'Reuse the audit table.', recommended: true },
    { id: 'b', label: 'exports', detail: 'A new table.', recommended: false },
  ],
  recommendationReason: 'It already exists.',
  taskSeq: 2,
  blocksTaskSeqs: [2],
  expiresAt: '2099-01-01T00:00:00.000Z',
  createdAt: iso,
  answer: null,
  parentQuestionId: null,
  followUpId: null,
  url: `/runs/${QUESTION_RUN_ID}/questions/${QUESTION_ID}`,
};

const allRuns = [pausedRun, runningRun, questionRun, endedRun];

export interface Recorded {
  /** `METHOD path` of each POST the page sent, in order. */
  posts: string[];
  answerBodies: unknown[];
}

/** Stubs the API with the four runs; POSTs are recorded. Call after `beforeEach`'s `stubApi`. */
export async function stubAdaptiveRuns(page: Page): Promise<Recorded> {
  const rec: Recorded = { posts: [], answerBodies: [] };
  let continued = false;
  const overrides: Record<string, unknown | ((r: Route) => unknown)> = {
    '/runs': { runs: allRuns },
    [`/runs/${PAUSED_ID}`]: () => ({
      run: continued ? { ...pausedRun, status: 'running', endedAt: null } : pausedRun,
    }),
    [`/runs/${PAUSED_ID}/continue`]: (r: Route) => {
      rec.posts.push(`${r.request().method()} /continue`);
      continued = true;
      return { runId: PAUSED_ID };
    },
    [`/runs/${RUNNING_ID}`]: { run: runningRun },
    [`/runs/${QUESTION_RUN_ID}`]: { run: questionRun },
    [`/runs/${ENDED_ID}`]: { run: endedRun },
    [`/questions/${QUESTION_ID}`]: {
      question,
      run: { id: QUESTION_RUN_ID, title: questionRun.title, status: 'running' },
      openQuestionIds: [QUESTION_ID],
    },
    [`/questions/${QUESTION_ID}/answer`]: (r: Route) => {
      rec.posts.push(`${r.request().method()} /answer`);
      rec.answerBodies.push(r.request().postDataJSON());
      return {
        question: {
          ...question,
          status: 'answered',
          answer: { optionId: null, text: 'x', via: 'web', at: iso },
        },
      };
    },
  };
  for (const id of [PAUSED_ID, RUNNING_ID, ENDED_ID, QUESTION_RUN_ID])
    overrides[`/runs/${id}/questions`] = {
      questions: id === QUESTION_RUN_ID ? [question] : [],
    };
  await stubApi(page, overrides);
  await page.route(/\/tasks\/[^/]+\/transcript$/, (r) =>
    r.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify({ lines: [{ kind: 'shell', text: '$ pnpm test' }], truncated: false }),
    }),
  );
  await page.route(/\/tasks\/[^/]+$/, (r) =>
    r.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify({
        task: {
          ...tasks[1],
          spec: 'Write the endpoint.',
          attempt: 1,
          diffFiles: [{ path: 'src/export.ts', added: 10, deleted: 2 }],
          hasTranscript: true,
        },
      }),
    }),
  );
  await page.route('**/stream', (r) =>
    r.fulfill({ status: 200, contentType: 'text/event-stream', body: '' }),
  );
  await page.route('**/demo/videos/**', (r) => r.fulfill({ status: 204 }));
  return rec;
}
