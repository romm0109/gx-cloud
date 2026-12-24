// Extra sample questions for the question form states (docs/design/dashboard/screens/QuestionStates.dc.html).
// Placeholder data (see docs/design/dashboard/README.md#placeholder-data). Looked up alongside mock.ts.
import { getQuestion, questions } from './mock';
import type { Question } from './types';

export const extraQuestions: Question[] = [
  {
    // Second open question on the CSV run, so q_4a shows "Question 1 of 2".
    id: 'q_6a',
    runId: 'run_7f3c2a91',
    taskId: 6,
    kind: 'clarify',
    status: 'open',
    prompt: 'Where should the Export button go on the report page?',
    reason:
      'The spec asks for an Export button on the report page, but the page has two toolbars: the report header and the table toolbar above the rows.',
    options: [
      {
        id: 'header',
        label: 'In the report header, next to Share',
        detail:
          'Exports the whole report. Matches where Share and Print are today.',
        recommended: true,
      },
      {
        id: 'table',
        label: 'In the table toolbar',
        detail: 'Closer to the data, but it reads as "export these rows".',
      },
    ],
    expiresIn: '2 h 55 min',
    expiresInMin: 175,
    blocks: [6],
  },
  {
    // The expired question that the "Question expired" notification links to.
    id: 'q_dm',
    runId: 'run_9d04aa17',
    taskId: 3,
    kind: 'escalation',
    status: 'expired',
    prompt: 'Should the theme switcher follow the system setting by default?',
    reason:
      'The spec asks for a Light / Dark switcher, but the app already reads `prefers-color-scheme` on the marketing site. Picking one changes the stored preference format.',
    options: [
      {
        id: 'system',
        label: 'Default to System, with Light and Dark as overrides',
        detail: 'Matches the marketing site. Stores `system | light | dark`.',
        recommended: true,
      },
      {
        id: 'light',
        label: 'Default to Light',
        detail: 'Simplest. Stores `light | dark`.',
      },
      {
        id: 'drop',
        label: "Don't add a switcher; drop tasks 3 and 5",
        detail: 'Dark mode follows the system only.',
      },
    ],
    expiresIn: '0 min',
    expiresInMin: 0,
    expiredAt: '14:02 yesterday',
    blocks: [3, 5],
  },
];

/** Follow-up asked by the resolver about an answer ("We need one more detail"). */
export interface FollowUp {
  question: Question;
  /** The answer the follow-up is about. */
  about: string;
}

export const followUps: Record<string, FollowUp> = {
  q_4a: {
    about: 'Create a new `report_exports` table',
    question: {
      id: 'q_4a_fu',
      runId: 'run_7f3c2a91',
      taskId: 4,
      kind: 'follow_up',
      status: 'open',
      prompt: 'Should exports be deleted with the report?',
      reason: '',
      options: [
        {
          id: 'cascade',
          label: 'Yes, cascade on delete',
          detail: 'Matches how report comments work today.',
          recommended: true,
        },
        {
          id: 'keep',
          label: 'No, keep them',
          detail: 'History survives; `report_id` becomes nullable.',
        },
      ],
      expiresIn: '2 h 38 min',
      expiresInMin: 158,
      blocks: [4, 5, 7],
    },
  },
};

export function findQuestion(id: string | undefined): Question | undefined {
  return getQuestion(id) ?? extraQuestions.find((q) => q.id === id);
}

/** Open questions on a run, in the order they were asked. */
export function openQuestionsForRun(runId: string): Question[] {
  return [...questions, ...extraQuestions].filter(
    (q) => q.runId === runId && q.status === 'open',
  );
}
