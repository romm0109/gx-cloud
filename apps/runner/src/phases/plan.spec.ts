import type { RunnerEvent } from '@graph-execution-cloud/contracts';
import {
  answersCommand,
  approvalCommand,
  repoConfig,
  tempDir,
  testContext,
  type QuestionOpened,
} from '../test/helpers.js';
import { currentState } from '../checkpoint.js';
import { planPhase } from './plan.js';

type Planned = Extract<RunnerEvent, { type: 'tasks_planned' }>;
const questions = (events: RunnerEvent[]) =>
  events.filter((e): e is QuestionOpened => e.type === 'question_opened');
const planned = (events: RunnerEvent[]) =>
  events.filter((e): e is Planned => e.type === 'tasks_planned');

const CLARIFY = [
  { prompt: 'Which currency?', options: ['Euro', 'Dollar'] },
  { prompt: 'Who can refund?', options: ['Admins', 'Everyone', 'Nobody'] },
];

describe('planPhase', () => {
  let t: ReturnType<typeof tempDir>;
  beforeEach(() => {
    vi.spyOn(process.stderr, 'write').mockImplementation(() => true);
    t = tempDir();
  });
  afterEach(() => {
    t.cleanup();
    vi.restoreAllMocks();
  });

  it('plans the tasks and reports them (the server moves the run to running)', async () => {
    const repo = repoConfig();
    const { ctx, events, progress } = testContext({
      workdir: t.dir,
      repos: [repo],
      prd: '# P\n\n## One\nFirst.\n\n## Two\nSecond.',
    });
    const plan = vi.spyOn(ctx.agents.planner, 'plan');
    await planPhase(ctx);
    expect(progress).toEqual(['Planning the work', 'Planned 2 tasks']);
    expect(plan).toHaveBeenCalledWith({
      prd: ctx.config.prd,
      repos: [
        {
          runRepoId: repo.runRepoId,
          fullName: 'acme/api',
          dir: `${t.dir}/repos/acme/api`,
        },
      ],
      slicing: true,
      prSize: 'smaller',
    });
    const tasks = [
      {
        engineTaskId: '1',
        runRepoId: repo.runRepoId,
        title: 'One',
        spec: 'First.',
        dependsOn: [],
        sliceSeq: 1,
      },
      {
        engineTaskId: '2',
        runRepoId: repo.runRepoId,
        title: 'Two',
        spec: 'Second.',
        dependsOn: ['1'],
        sliceSeq: 1,
      },
    ];
    // Every run is sliced (run redesign R8): one slice holds every task.
    const slices = [
      {
        seq: 1,
        title: 'P',
        summary: 'Everything the PRD asks for.',
        parentSeq: null,
        prdExcerpt: ctx.config.prd,
        repos: [repo.runRepoId],
      },
    ];
    expect(events).toEqual([
      { type: 'tasks_planned', tasks, replaces: false, slices },
      expect.objectContaining({
        type: 'checkpoint_saved',
        reason: 'periodic',
        phase: 'running',
      }),
    ]);
    expect([...ctx.state.tasks.values()]).toEqual(
      tasks.map((x) => ({ ...x, state: 'not_started' })),
    );
  });

  it('plans and reports a 30-task plan in full', async () => {
    const { ctx, events } = testContext({
      workdir: t.dir,
      repos: [repoConfig()],
      scenario: { taskSeconds: 1, tasks: 30 },
    });
    await planPhase(ctx);
    expect(planned(events)[0]!.tasks).toHaveLength(30);
  });

  it('asks the planner’s clarify questions, waits idle, then plans with the answers', async () => {
    const { ctx, events } = testContext({
      workdir: t.dir,
      repos: [repoConfig()],
      prd: '## Refunds\nAdd refunds.',
      scenario: { taskSeconds: 1, clarify: CLARIFY },
      respond: (q) =>
        answersCommand(
          q.questionId,
          q.prompt === 'Which currency?'
            ? { optionId: 'b' }
            : { text: 'Only support staff' },
        ),
    });
    const plan = vi.spyOn(ctx.agents.planner, 'plan');
    await planPhase(ctx);

    const qs = questions(events);
    expect(
      qs.map((q) => [
        q.kind,
        q.prompt,
        q.options.map((o) => o.id),
        q.blocksEngineTaskIds,
      ]),
    ).toEqual([
      ['clarify', 'Which currency?', ['a', 'b'], []],
      ['clarify', 'Who can refund?', ['a', 'b', 'c'], []],
    ]);
    expect(events.map((e) => e.type)).toEqual([
      'question_opened',
      'question_opened',
      'idle',
      'tasks_planned',
      'checkpoint_saved',
    ]);
    expect(plan).toHaveBeenCalledTimes(2);
    expect(plan.mock.calls[1]![0].answers).toEqual([
      { prompt: 'Which currency?', answer: 'Dollar' },
      { prompt: 'Who can refund?', answer: 'Only support staff' },
    ]);
    const [list] = planned(events);
    expect(list!.replaces).toBe(false);
    expect(list!.tasks[0]!.spec).toContain('Which currency? Dollar');
  });

  it('under full autonomy, the arbiter answers each question and records an assumption', async () => {
    const { ctx, events } = testContext({
      workdir: t.dir,
      repos: [repoConfig()],
      autonomy: 'decide',
      scenario: { taskSeconds: 1, clarify: CLARIFY },
    });
    const plan = vi.spyOn(ctx.agents.planner, 'plan');
    await planPhase(ctx);
    expect(questions(events)).toEqual([]);
    expect(events.some((e) => e.type === 'idle')).toBe(false);
    const decisions = events.filter((e) => e.type === 'decision_made');
    expect(decisions).toHaveLength(2);
    expect(decisions[0]).toMatchObject({
      decidedBy: 'arbiter',
      escalationId: null,
      questionId: null,
      action: 'assumption',
      summary: expect.stringContaining('Euro'),
    });
    expect(plan.mock.calls[1]![0].answers).toEqual([
      { prompt: 'Which currency?', answer: 'Euro' },
      { prompt: 'Who can refund?', answer: 'Admins' },
    ]);
    expect(events.at(-2)).toMatchObject({
      type: 'tasks_planned',
      replaces: false,
    });
  });

  it('with task approval, feedback replaces the list and asks again; approve continues', async () => {
    let asked = 0;
    const { ctx, events, acked } = testContext({
      workdir: t.dir,
      repos: [repoConfig()],
      prd: '## One\n## Two',
      taskApproval: true,
      respond: (q) =>
        ++asked === 1
          ? approvalCommand(q.questionId, false, 'Add a README task')
          : approvalCommand(q.questionId, true),
    });
    const plan = vi.spyOn(ctx.agents.planner, 'plan');
    await planPhase(ctx);

    expect(events.map((e) => e.type)).toEqual([
      'tasks_planned',
      'question_opened',
      'idle',
      'tasks_planned',
      'question_opened',
      'idle',
      'checkpoint_saved',
    ]);
    const [first, second] = planned(events);
    expect(first!.replaces).toBe(false);
    expect(second!.replaces).toBe(true);
    expect(second!.tasks.map((x) => x.title)).toEqual([
      'One',
      'Two',
      'Add a README task',
    ]);
    expect(plan.mock.calls[1]![0].feedback).toBe('Add a README task');

    const qs = questions(events);
    expect(qs).toHaveLength(2);
    expect(qs[0]).toMatchObject({
      kind: 'approval',
      blocksEngineTaskIds: [],
      options: [
        { id: 'approve', label: 'Approve', recommended: true },
        { id: 'feedback', label: 'Send feedback', recommended: false },
      ],
    });
    expect(qs[1]!.questionId).not.toBe(qs[0]!.questionId);
    expect(qs[1]!.prompt).toMatch(/new list of 3 tasks/);
    expect(acked).toHaveLength(2);
    expect([...ctx.state.tasks.keys()]).toEqual(['1', '2', '3']);
  });

  it('approving the first list continues at once', async () => {
    const { ctx, events } = testContext({
      workdir: t.dir,
      repos: [repoConfig()],
      taskApproval: true,
      respond: (q) => approvalCommand(q.questionId, true),
    });
    await planPhase(ctx);
    expect(events.map((e) => e.type)).toEqual([
      'tasks_planned',
      'question_opened',
      'idle',
      'checkpoint_saved',
    ]);
  });

  it('does nothing when restoring from a checkpoint', async () => {
    const { ctx, events } = testContext({
      workdir: t.dir,
      repos: [repoConfig()],
      restore: { checkpointUrl: 'http://x', mergedEngineTaskIds: [] },
    });
    await planPhase(ctx);
    expect(events).toEqual([]);
  });

  describe('started again from a pause checkpoint (a cold pause, R4)', () => {
    /** Starts planning until it waits on the user, then returns the state its pause checkpoint saves. */
    async function waitingState(opts: { clarify?: boolean; taskApproval?: boolean }) {
      const { ctx, events } = testContext({
        workdir: t.dir,
        repos: [repoConfig()],
        prd: '## One\n## Two',
        ...(opts.clarify ? { scenario: { taskSeconds: 1, clarify: CLARIFY } } : {}),
        ...(opts.taskApproval ? { taskApproval: true } : {}),
        respond: () => null,
      });
      void planPhase(ctx);
      await vi.waitFor(() => expect(events.map((e) => e.type)).toContain('idle'));
      return { state: currentState(ctx), asked: questions(events) };
    }

    it('asks the pending clarify questions again with the same ids, then plans with the answers', async () => {
      const before = await waitingState({ clarify: true });
      expect(before.state.planning?.pending?.kind).toBe('clarify');
      expect(before.state.waitingOn).toEqual(before.asked.map((q) => q.questionId));

      const { ctx, events } = testContext({
        workdir: t.dir,
        repos: [repoConfig()],
        prd: '## One\n## Two',
        scenario: { taskSeconds: 1, clarify: CLARIFY },
        restore: { checkpointUrl: 'http://x', mergedEngineTaskIds: [] },
        respond: (q) => answersCommand(q.questionId, { optionId: 'a' }),
      });
      ctx.restored = { phase: 'planning' };
      ctx.state.planning = structuredClone(before.state.planning);
      const plan = vi.spyOn(ctx.agents.planner, 'plan');
      await planPhase(ctx);

      expect(questions(events).map((q) => q.questionId)).toEqual(
        before.asked.map((q) => q.questionId),
      );
      // Planned once, with the answers: the planner wasn't asked for questions again.
      expect(plan).toHaveBeenCalledTimes(1);
      expect(plan.mock.calls[0]![0].answers).toHaveLength(2);
      expect(planned(events)).toHaveLength(1);
      expect(ctx.state.planning).toBeUndefined();
    });

    it('asks for the pending approval again with the same id, without planning again', async () => {
      const before = await waitingState({ taskApproval: true });
      expect(before.state.planning?.pending?.kind).toBe('approval');

      const { ctx, events } = testContext({
        workdir: t.dir,
        repos: [repoConfig()],
        prd: '## One\n## Two',
        taskApproval: true,
        restore: { checkpointUrl: 'http://x', mergedEngineTaskIds: [] },
        respond: (q) => approvalCommand(q.questionId, true),
      });
      ctx.restored = { phase: 'planning' };
      ctx.state.planning = structuredClone(before.state.planning);
      for (const task of before.state.tasks) ctx.state.tasks.set(task.engineTaskId, task);
      ctx.state.slices = before.state.slices;
      const plan = vi.spyOn(ctx.agents.planner, 'plan');
      await planPhase(ctx);

      expect(plan).not.toHaveBeenCalled();
      expect(events.map((e) => e.type)).toEqual(['question_opened', 'idle', 'checkpoint_saved']);
      expect(questions(events)[0]!.questionId).toBe(before.asked[0]!.questionId);
      expect([...ctx.state.tasks.keys()]).toEqual(['1', '2']);
    });
  });

  describe('slices (every run is sliced, run redesign R8)', () => {
    const SCENARIO = {
      taskSeconds: 1,
      slices: [
        { seq: 1, tasks: 1 },
        { seq: 2, parent: 1, tasks: 1 },
      ],
    };

    it('asks the planner for slices and reports them with the tasks', async () => {
      const repo = repoConfig();
      const { ctx, events } = testContext({ workdir: t.dir, repos: [repo], scenario: SCENARIO });
      await planPhase(ctx);
      const [e] = planned(events);
      expect(e!.slices).toEqual([
        { seq: 1, title: 'Slice 1', summary: 'What slice 1 builds works.', parentSeq: null, prdExcerpt: 'Slice 1: what slice 1 builds works.', repos: [repo.runRepoId] },
        { seq: 2, title: 'Slice 2', summary: 'What slice 2 builds works.', parentSeq: 1, prdExcerpt: 'Slice 2: what slice 2 builds works.', repos: [repo.runRepoId] },
      ]);
      expect(e!.tasks.map((x) => x.sliceSeq)).toEqual([1, 2]);
      expect(ctx.state.slices).toEqual(e!.slices);
      expect(ctx.state.testCases!.map((c) => c.slice)).toEqual([1, 2]);
    });

  });
});
