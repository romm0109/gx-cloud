// A run page with content that tends to overflow a 375 px screen: a 120-character branch name,
// a 200-character API URL in the Demo card and a 40-line CLI block, plus long PR/repo/task names.
// Shapes follow `RunDetail` in @graph-execution-cloud/contracts (not imported: the test runs in node).

export const RUN_ID = 'run_longcontent01';

const unbroken = (prefix: string, length: number): string =>
  (prefix + 'x'.repeat(length)).slice(0, length);

export const LONG_BRANCH = unbroken('gx/feature/', 120).replace(
  /x{10}/g,
  'xxxxx-xxxx',
);
export const LONG_API_URL = `https://api.example.com/${unbroken('v1/very-long-path-segment-', 200 - 24)}`;
export const LONG_REPO = `some-organisation-with-a-long-name/${unbroken('repository-with-an-unreasonably-long-name-', 90)}`;
export const LONG_TITLE = unbroken(
  'Implement-the-unbelievably-long-pull-request-title-',
  160,
);

export const CLI_BLOCK = Array.from(
  { length: 40 },
  (_, i) => `line ${i + 1}: ${'output-with-no-spaces-'.repeat(8)}end`,
).join('\n');

const iso = '2026-11-24T10:00:00.000Z';

export const me = {
  id: 'user_e2e',
  email: 'e2e@example.com',
  emailVerified: true,
  approval: 'approved',
  timezone: 'UTC',
  createdAt: iso,
};

const task = (seq: number, state: string) => ({
  id: `task_${seq}`,
  seq,
  engineTaskId: `t${seq}`,
  title: `${LONG_TITLE} ${seq}`,
  repo: LONG_REPO,
  state,
  blocked: false,
  waitingOnSeq: null,
  deps: seq > 1 ? [seq - 1] : [],
  activity: null,
  summary: LONG_TITLE,
  linesAdded: 10,
  linesDeleted: 2,
  startedAt: iso,
  finishedAt: iso,
  failureCause: state === 'not_done' ? unbroken('cause-', 300) : null,
});

const demo = {
  status: 'recorded',
  reason: null,
  detail: null,
  manifestKey: 'demo/manifest.json',
  plan: unbroken('plan-', 240),
  videos: [{ title: LONG_TITLE, videoKey: 'demo/1.mp4' }],
  gifKey: null,
  api: [
    {
      title: LONG_TITLE,
      request: {
        method: 'GET',
        url: LONG_API_URL,
        headers: { Authorization: `Bearer ${unbroken('token', 180)}` },
        body: null,
      },
      response: {
        status: 200,
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ value: unbroken('v', 300) }),
      },
    },
  ],
  cli: [
    {
      title: 'Run the CLI',
      command: `tool ${unbroken('--flag-', 150)}`,
      output: CLI_BLOCK,
    },
  ],
  mocked: [unbroken('Stripe-', 200)],
  problems: [unbroken('problem-', 200)],
  budgetMs: 600_000,
  demoFileSkipped: null,
};

export const run = {
  id: RUN_ID,
  title: LONG_TITLE,
  status: 'done',
  provider: 'claude',
  endReason: null,
  endDetail: null,
  repos: [
    {
      fullName: LONG_REPO,
      baseBranch: 'main',
      headBranch: LONG_BRANCH,
      prNumber: 7,
      prUrl: `https://github.com/${LONG_REPO}/pull/7`,
      prState: 'ready',
      position: 0,
      engineGraph: null,
      reviewers: [],
      reviewResults: null,
      repoSettingsPath: '/settings/repos/acme/api',
      notDoneReason: null,
    },
  ],
  tasksDone: 2,
  tasksTotal: 2,
  needsInput: false,
  firstOpenQuestionId: null,
  paused: false,
  compute: {
    usedMs: 600_000,
    counting: false,
  },
  createdAt: iso,
  endedAt: iso,
  url: `/runs/${RUN_ID}`,
  refunded: false,
  prdPath: 'docs/prd/long.md',
  autonomy: 'ask',
  taskApproval: false,
  slicePrs: true,
  prSize: 'smaller',
  accessMode: 'api_key',
  branch: LONG_BRANCH,
  signInUrl: null,
  signInExpiresAt: null,
  signIn: null,
  tasks: [task(1, 'merged'), task(2, 'merged')],
  decisions: [],
  openQuestionIds: [],
  prs: [
    {
      repo: LONG_REPO,
      number: 7,
      url: `https://github.com/${LONG_REPO}/pull/7`,
      state: 'ready',
    },
  ],
  end: {
    status: 'done',
    reason: null,
    detail: null,
    refunded: false,
    notDone: [],
    dropped: [],
  },
  activity: [{ at: iso, message: unbroken('Opened-pull-request-', 200) }],
  demo,
  testPlan: null,
  slices: [
    {
      seq: 1,
      title: LONG_TITLE,
      summary: unbroken('summary-', 250),
      parentSeq: null,
      state: 'failed',
      prs: [
        {
          repo: LONG_REPO,
          number: 8,
          url: `https://github.com/${LONG_REPO}/pull/8`,
          state: 'draft',
          publishState: 'published',
          publishError: null,
        },
      ],
      reason: unbroken('reason-', 250),
      failureReason: unbroken('failure-', 250),
      attempts: 1,
      tasks: [1, 2],
      demo: null,
      engineGraphs: [],
    },
  ],
  retry: {
    available: false,
    reason: unbroken('reason-', 200),
    computeLeftMs: 0,
    bonusMs: 0,
    slices: [],
    tasks: [],
  },
  attempts: [
    {
      n: 1,
      trigger: 'start',
      sliceSeqs: null,
      note: unbroken('note-', 250),
      bonusMs: 0,
      startedAt: iso,
      endedAt: iso,
      computeMs: 600_000,
      endedStatus: 'done',
      endReason: null,
      endDetail: unbroken('detail-', 250),
    },
  ],
  publishing: { blocked: false, holdUntil: null, retrying: false },
};

export const taskDetail = {
  ...task(2, 'merged'),
  spec: unbroken('spec-', 400),
  attempt: 1,
  diffFiles: [
    { path: unbroken('src/deeply/nested/', 200), added: 10, deleted: 2 },
  ],
  hasTranscript: true,
};

export const transcript = {
  lines: [{ kind: 'shell', text: unbroken('$ command-', 300) }],
  truncated: false,
};
