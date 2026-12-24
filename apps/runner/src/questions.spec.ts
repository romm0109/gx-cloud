import type {
  RunnerCommand,
  RunnerEvent,
} from '@graph-execution-cloud/contracts';
import { startCommandLoop } from './commands/index.js';
import type { RunnerContext } from './context.js';
import { askFollowUp, askQuestion, type DraftQuestion } from './questions.js';

function fakeCtx() {
  const events: RunnerEvent[] = [];
  const queue: RunnerCommand[][] = [];
  const acked: string[] = [];
  const api = {
    emit: (e: RunnerEvent) => events.push(e),
    flush: vi.fn(async () => {}),
    pollCommands: vi.fn(async () => {
      const next = queue.shift();
      if (next) return next;
      await new Promise((r) => setTimeout(r, 10));
      return [];
    }),
    ack: vi.fn(async (id: string) => {
      acked.push(id);
    }),
    exit: vi.fn(),
  };
  const ctx = {
    api,
    secrets: ['super-secret-value'],
  } as unknown as RunnerContext;
  return { ctx, events, queue, acked, api };
}

const draft: DraftQuestion = {
  kind: 'clarify',
  prompt: 'Use super-secret-value as the key?',
  reason: 'The spec is unclear.',
  evidence: [{ type: 'spec', quote: 'key: super-secret-value' }],
  options: [
    { id: 'yes', label: 'Yes', detail: '', recommended: true },
    { id: 'no', label: 'No', detail: '', recommended: false },
  ],
  recommendationReason: 'Simplest.',
};

describe('askQuestion', () => {
  it('emits question_opened, flushes, and resolves when its answers command arrives through the command loop', async () => {
    const f = fakeCtx();
    const loop = startCommandLoop(f.ctx, { waitSeconds: 0 });
    const pending = askQuestion(f.ctx, draft, { blocks: ['t1'] });
    await Promise.resolve();
    const ev = f.events[0] as Extract<RunnerEvent, { type: 'question_opened' }>;
    expect(ev).toMatchObject({
      type: 'question_opened',
      kind: 'clarify',
      blocksEngineTaskIds: ['t1'],
      parentQuestionId: null,
    });
    expect(ev.prompt).toBe('Use •••• as the key?');
    expect(ev.evidence).toEqual([{ type: 'spec', quote: 'key: ••••' }]);
    expect(f.api.flush).toHaveBeenCalled();

    f.queue.push([
      {
        id: 'c1',
        type: 'answers',
        payload: {
          answers: [
            {
              questionId: 'unknown-after-restart',
              optionId: 'x',
              text: null,
              expired: false,
            },
            {
              questionId: ev.questionId,
              optionId: 'no',
              text: 'because',
              expired: false,
            },
          ],
        },
      },
    ]);
    await expect(pending).resolves.toEqual({
      questionId: ev.questionId,
      optionId: 'no',
      text: 'because',
      expired: false,
    });
    const end = Date.now() + 1000;
    while (f.acked.length === 0 && Date.now() < end)
      await new Promise((r) => setTimeout(r, 5));
    expect(f.acked).toEqual(['c1']);
    loop.stop();
    await loop.done;
  });

  it('resolves an approval question from an approval command', async () => {
    const f = fakeCtx();
    const loop = startCommandLoop(f.ctx, { waitSeconds: 0 });
    const pending = askQuestion(f.ctx, { ...draft, kind: 'approval' });
    await Promise.resolve();
    const { questionId } = f.events[0] as Extract<
      RunnerEvent,
      { type: 'question_opened' }
    >;
    f.queue.push([
      {
        id: 'c2',
        type: 'approval',
        payload: {
          questionId,
          approved: false,
          feedback: 'Split task 2',
          expired: false,
        },
      },
    ]);
    await expect(pending).resolves.toEqual({
      questionId,
      optionId: 'feedback',
      text: 'Split task 2',
      expired: false,
    });
    loop.stop();
    await loop.done;
  });

  it('asks one follow-up per question, never two', async () => {
    const f = fakeCtx();
    void askFollowUp(f.ctx, { questionId: 'p1' }, draft);
    await Promise.resolve();
    expect(f.events[0]).toMatchObject({
      kind: 'follow_up',
      parentQuestionId: 'p1',
    });
    await expect(
      askFollowUp(f.ctx, { questionId: 'p1' }, draft),
    ).rejects.toThrow(/already has a follow-up/);
  });
});
