// Sample data from docs/design/claude-design-brief.md §5. Anything not in the brief is placeholder
// (see docs/design/dashboard/README.md#placeholder-data).
import type { AppNotification, Question, Run, Task } from './types';

export const currentUser = {
  name: 'Morgan Reyes',
  initials: 'MR',
  email: 'morgan@acme.dev',
};

const csvTasks: Task[] = [
  {
    id: 1,
    title: 'Export service skeleton',
    state: 'merged',
    deps: [],
    provider: 'claude',
    elapsed: '6:41',
    activity: 'Merged into gx/7f3c2a91',
    summary:
      'Adds the export service module and its wiring in acme/api. Merged into the run branch.',
    transcriptEmpty:
      'Transcript kept for 30 days. Open the full log to replay this task.',
  },
  {
    id: 2,
    title: 'CSV serializer with column mapping',
    state: 'merged',
    deps: [1],
    provider: 'claude',
    elapsed: '9:03',
    activity: 'Merged · 1 decision by Arbiter',
    summary:
      'Serializes report rows to CSV using the column mapping from the spec. The Arbiter decided to quote only fields that need it (RFC 4180).',
    transcriptEmpty:
      'Transcript kept for 30 days. Open the full log to replay this task.',
  },
  {
    id: 3,
    title: 'GET /reports/:id/export endpoint',
    state: 'running',
    deps: [2],
    provider: 'claude',
    elapsed: '12:08',
    activity: 'running pnpm test --filter api',
    summary:
      'Adds GET /reports/:id/export. Streams the report as CSV using the serializer from #2, with the file named after the report. Returns 404 for unknown reports and 403 without read access.',
    diff: {
      added: 184,
      deleted: 12,
      files: [
        {
          path: 'apps/api/src/routes/reports/export.ts',
          added: 96,
          deleted: 0,
        },
        { path: 'apps/api/test/reports-export.test.ts', added: 62, deleted: 0 },
        { path: 'apps/api/src/services/export/csv.ts', added: 12, deleted: 6 },
        { path: 'apps/api/src/openapi.yaml', added: 8, deleted: 3 },
        { path: 'apps/api/src/routes/reports/index.ts', added: 4, deleted: 1 },
        { path: 'packages/shared/src/types/report.ts', added: 2, deleted: 2 },
      ],
    },
    transcript: [
      {
        seq: 0,
        source: 'Coder',
        kind: 'message',
        text: 'Adding the export route. Reusing `serializeReport()` from task #2.',
      },
      {
        seq: 1,
        source: 'Coder',
        kind: 'action',
        status: 'ok',
        text: 'Read `apps/api/src/routes/reports/index.ts`',
        output:
          "import { Router } from 'express';\nexport const reports = Router();",
      },
      {
        seq: 2,
        source: 'Coder',
        kind: 'thinking',
        text: 'The export needs the same access check as the read route.',
      },
      {
        seq: 3,
        source: 'Coder',
        kind: 'action',
        status: 'ok',
        text: 'Edit `apps/api/src/routes/reports/export.ts`',
        added: 12,
        deleted: 3,
      },
      {
        seq: 4,
        source: 'Coder',
        kind: 'action',
        status: 'error',
        text: 'Run `pnpm test --filter api`',
        output: 'FAIL reports-export.test.ts\n  expected 403, got 200',
      },
      {
        seq: 5,
        source: 'Coder',
        kind: 'action',
        status: 'running',
        text: 'Run `pnpm test --filter api`',
      },
      {
        seq: 6,
        source: 'Checks round 1',
        kind: 'checks',
        status: 'ok',
        text: 'Checks passed: 2 of 2',
      },
      {
        seq: 7,
        source: 'Checks round 1',
        kind: 'helper',
        status: 'ok',
        text: 'Helper: review the export route',
        children: [
          {
            seq: 8,
            source: 'Checks round 1',
            kind: 'action',
            status: 'ok',
            text: 'Read `export.ts`',
          },
          {
            seq: 9,
            source: 'Checks round 1',
            kind: 'message',
            text: 'The route looks right.',
          },
        ],
      },
      {
        seq: 10,
        source: 'Coder',
        kind: 'result',
        status: 'ok',
        text: 'Done: the export route is added.',
      },
      {
        seq: 11,
        source: 'Coder',
        kind: 'note',
        text: 'Transcript shortened to the last steps.',
      },
    ],
  },
  {
    id: 4,
    title: 'Store export history in payments table',
    state: 'escalated',
    deps: [1],
    provider: 'claude',
    elapsed: '3:27',
    activity: 'Stopped: the plan does not fit the schema',
    summary:
      'The spec says to store export history in the payments table, but payments holds billing records and has a NOT NULL amount_cents column. Writing exports there would break billing reports.',
    transcriptEmpty: 'The agent stopped before making changes.',
  },
  {
    id: 5,
    title: 'Export history API',
    state: 'not_started',
    blocked: true,
    deps: [4],
    provider: 'claude',
    waitingOn: 4,
    activity: 'Waiting on #4 (needs decision)',
    summary:
      'Starts once #4 is decided. If the question expires, this task is dropped and the rest of the run continues.',
    transcriptEmpty: 'Not started yet.',
  },
  {
    id: 6,
    title: 'Export button on the report page',
    state: 'not_started',
    deps: [3],
    provider: 'claude',
    activity: 'Starts when #3 is done',
    summary:
      'Adds an Export button to the report page in acme/web that calls the new endpoint.',
    transcriptEmpty: 'Not started yet.',
  },
  {
    id: 7,
    title: 'Export history list in settings',
    state: 'not_started',
    blocked: true,
    deps: [5],
    provider: 'claude',
    waitingOn: 4,
    activity: 'Waiting on #4 (needs decision)',
    summary:
      'Lists past exports in settings in acme/web. Waits on #4 through #5.',
    transcriptEmpty: 'Not started yet.',
  },
];

export const csvRun: Run = {
  id: 'run_7f3c2a91',
  title: 'Add CSV export to reports',
  status: 'running',
  repos: [
    { name: 'acme/api', base: 'main' },
    { name: 'acme/web', base: 'main' },
  ],
  branch: 'gx/7f3c2a91',
  autonomy: 'ask',
  subscription: true,
  startedAt: 'Today, 09:41',
  compute: { usedMin: 72, counting: true },
  tasks: csvTasks,
  decisions: [
    {
      taskId: 4,
      question: 'Where should export history be stored?',
      outcome:
        'The spec says payments, but payments holds billing records with a NOT NULL `amount_cents`.',
      by: 'open',
    },
    {
      taskId: 2,
      question: 'Quote every CSV field?',
      outcome:
        "Quote only fields that contain commas, quotes or newlines (RFC 4180). The spec doesn't require more.",
      by: 'Arbiter',
    },
  ],
  prs: [
    { repo: 'acme/api', status: 'pending' },
    { repo: 'acme/web', status: 'pending' },
  ],
  questionIds: ['q_4a'],
};

function simpleTasks(n: number, done: number, titles: string[]): Task[] {
  return Array.from({ length: n }, (_, i) => ({
    id: i + 1,
    title: titles[i] ?? `Task ${i + 1}`,
    state: i < done ? 'merged' : 'not_started',
    deps: i === 0 ? [] : [i],
    provider: 'claude',
    elapsed: i < done ? `${5 + i * 2}:1${i}` : undefined,
    activity: i < done ? 'Merged' : 'Not started',
    summary: '',
    transcriptEmpty: 'Transcript kept for 30 days.',
  }));
}

export const runs: Run[] = [
  csvRun,
  {
    id: 'run_2b81e0c4',
    title: 'Migrate auth sessions to Redis',
    status: 'done',
    repos: [{ name: 'acme/api', base: 'main' }],
    branch: 'gx/2b81e0c4',
    autonomy: 'ask',
    subscription: false,
    startedAt: 'Yesterday, 17:20',
    compute: { usedMin: 64, counting: false },
    tasks: simpleTasks(6, 6, [
      'Redis client and config',
      'Session store adapter',
      'Migrate session reads',
      'Migrate session writes',
      'Expire old sessions',
      'Remove the SQL session table',
    ]),
    decisions: [],
    prs: [{ repo: 'acme/api', number: 479, status: 'ready' }],
    questionIds: [],
  },
  {
    id: 'run_9d04aa17',
    title: 'Dark mode for settings',
    status: 'partial',
    repos: [{ name: 'acme/web', base: 'main' }],
    branch: 'gx/9d04aa17',
    autonomy: 'ask',
    subscription: true,
    startedAt: 'Yesterday, 11:02',
    compute: { usedMin: 51, counting: false },
    tasks: simpleTasks(5, 3, [
      'Theme tokens',
      'Settings layout',
      'Theme switcher',
      'Persist preference',
      'Dark charts',
    ]).map((t) =>
      t.id === 3 || t.id === 5
        ? { ...t, state: 'dropped', activity: 'Dropped' }
        : t,
    ),
    decisions: [],
    prs: [{ repo: 'acme/web', number: 1188, status: 'draft' }],
    questionIds: ['q_dm'],
    partial: {
      reason: 'expired',
      detail: '2 tasks dropped because a question expired',
    },
  },
  {
    id: 'run_51c7f3e2',
    title: 'Webhook retries with backoff',
    status: 'failed',
    repos: [{ name: 'acme/api', base: 'main' }],
    branch: 'gx/51c7f3e2',
    autonomy: 'ask',
    subscription: true,
    startedAt: '15 Nov, 14:37',
    compute: { usedMin: 4, counting: false },
    tasks: simpleTasks(4, 0, [
      'Retry queue',
      'Exponential backoff',
      'Dead-letter table',
      'Retry dashboard',
    ]),
    decisions: [],
    prs: [],
    questionIds: [],
    refunded: true,
    failureReason: 'Setup couldn’t install dependencies',
  },
  {
    id: 'run_0a6e9b33',
    title: 'Onboarding checklist copy',
    status: 'cancelled',
    repos: [{ name: 'acme/web', base: 'main' }],
    branch: 'gx/0a6e9b33',
    autonomy: 'decide',
    subscription: false,
    startedAt: '14 Nov, 09:12',
    compute: { usedMin: 9, counting: false },
    tasks: simpleTasks(3, 1, [
      'Copy deck',
      'Checklist component',
      'Empty states',
    ]),
    decisions: [],
    prs: [],
    questionIds: [],
  },
  {
    id: 'run_c5d91a07',
    title: 'Audit log export',
    status: 'cancelled',
    repos: [{ name: 'acme/api', base: 'main' }],
    branch: 'gx/c5d91a07',
    autonomy: 'ask',
    subscription: false,
    startedAt: '13 Nov, 11:20',
    compute: { usedMin: 52, counting: false },
    tasks: simpleTasks(3, 1, ['Audit event model', 'Export endpoint', 'Download UI']),
    decisions: [],
    prs: [],
    questionIds: [],
    failureReason: 'Out of working hours',
  },
  {
    id: 'run_e4f2d810',
    title: 'Invoice PDF footer',
    status: 'done',
    repos: [
      { name: 'acme/api', base: 'main' },
      { name: 'acme/web', base: 'main' },
    ],
    branch: 'gx/e4f2d810',
    autonomy: 'ask',
    subscription: false,
    startedAt: '12 Nov, 16:48',
    compute: { usedMin: 38, counting: false },
    tasks: simpleTasks(3, 3, [
      'Footer template',
      'Company details API',
      'Footer preview',
    ]),
    decisions: [],
    prs: [
      { repo: 'acme/api', number: 471, status: 'ready' },
      { repo: 'acme/web', number: 1176, status: 'ready' },
    ],
    questionIds: [],
  },
];

export function getRun(id: string | undefined): Run | undefined {
  return runs.find((r) => r.id === id);
}

export const questions: Question[] = [
  {
    id: 'q_4a',
    runId: 'run_7f3c2a91',
    taskId: 4,
    kind: 'escalation',
    status: 'open',
    prompt: 'Where should export history be stored?',
    reason:
      'The spec says to store export history in the `payments` table, but `payments` holds billing records and has a NOT NULL `amount_cents` column. Writing exports there would break billing reports.',
    evidence: [
      {
        path: 'apps/api/src/db/schema/payments.ts',
        lines: '12–31',
        snippet: [
          { n: 12, code: 'export const payments = pgTable("payments", {' },
          { n: 13, code: '  id: uuid("id").primaryKey().defaultRandom(),' },
          { n: 14, code: '  accountId: uuid("account_id").notNull(),' },
          {
            n: 15,
            code: '  amountCents: integer("amount_cents").notNull(),',
            hl: true,
          },
          { n: 16, code: '  currency: text("currency").notNull(),' },
          {
            n: 17,
            code: '  invoiceId: uuid("invoice_id").references(() => invoices.id),',
          },
        ],
      },
    ],
    options: [
      {
        id: 'new_table',
        label: 'Create a new `report_exports` table',
        detail: 'Keeps billing data untouched and needs one migration.',
        recommended: true,
      },
      {
        id: 'reuse_payments',
        label: 'Reuse `payments` with a nullable `amount_cents`',
        detail: 'Changes the billing schema. Risky.',
      },
      {
        id: 'no_history',
        label: "Don't store history; drop tasks 5 and 7",
        detail: 'Smaller scope.',
      },
    ],
    expiresIn: '2 h 41 min',
    expiresInMin: 161,
    blocks: [4, 5, 7],
  },
];

export function getQuestion(id: string | undefined): Question | undefined {
  return questions.find((q) => q.id === id);
}

export function openQuestionsFor(run: Run): Question[] {
  return questions.filter((q) => q.runId === run.id && q.status === 'open');
}

export const notifications: AppNotification[] = [
  {
    id: 'n1',
    kind: 'input_needed',
    text: 'Add CSV export to reports: where should export history be stored?',
    time: '10:02',
    group: 'today',
    unread: true,
    href: '/runs/run_7f3c2a91/questions/q_4a',
  },
  {
    id: 'n2',
    kind: 'reminder',
    text: '1 h left to answer on Add CSV export to reports.',
    time: '10:24',
    group: 'today',
    unread: true,
    href: '/runs/run_7f3c2a91/questions/q_4a',
  },
  {
    id: 'n3',
    kind: 'low_balance',
    text: 'You have 1 h of working hours left.',
    time: '10:31',
    group: 'today',
    unread: true,
    href: '/usage',
  },
  {
    id: 'n4',
    kind: 'pr_ready',
    text: 'Migrate auth sessions to Redis: acme/api #479 is ready for review.',
    time: 'Yesterday',
    group: 'earlier',
    unread: false,
    href: '/runs/run_2b81e0c4',
  },
  {
    id: 'n5',
    kind: 'run_partial',
    text: 'Dark mode for settings: draft PR acme/web #1188.',
    time: 'Yesterday',
    group: 'earlier',
    unread: false,
    href: '/runs/run_9d04aa17',
  },
  {
    id: 'n6',
    kind: 'run_partial',
    text: 'Dark mode for settings: tasks 3 and 5 were dropped.',
    time: 'Yesterday',
    group: 'earlier',
    unread: false,
    href: '/runs/run_9d04aa17/questions/q_dm',
  },
  {
    id: 'n7',
    kind: 'sign_in_needed',
    text: 'Sign in to your Claude subscription to start Webhook retries with backoff.',
    time: '15 Nov',
    group: 'earlier',
    unread: false,
    href: '/runs/run_51c7f3e2',
  },
  {
    id: 'n8',
    kind: 'run_failed',
    text: 'Webhook retries with backoff failed. Refunded.',
    time: '15 Nov',
    group: 'earlier',
    unread: false,
    href: '/runs/run_51c7f3e2',
  },
  {
    id: 'n9',
    kind: 'no_balance',
    text: 'Out of working hours. Add CSV export to reports stopped. Resume it once you have more hours.',
    time: '15 Nov',
    group: 'earlier',
    unread: false,
    href: '/runs/run_7f3c2a91',
  },
  {
    id: 'n10',
    kind: 'hours_added',
    text: '10 working hours were added to your account.',
    time: '15 Nov',
    group: 'earlier',
    unread: false,
    href: '/usage',
  },
];
