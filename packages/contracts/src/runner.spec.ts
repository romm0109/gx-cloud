import {
  DEMO_REASON_TEXT,
  CommandsResponse,
  DemoManifest,
  DemoResult,
  DemoView,
  EngineGraph,
  EventBatch,
  PlanLimitsView,
  DemoJobConfig,
  RunnerCommand,
  RunnerConfig,
  RunnerRepoConfig,
  RunnerEvent,
  SetupSpec,
  testPlanResult,
  testPlanSummary,
  UploadRequest,
} from './index.js';

const uuid = '0190a000-0000-7000-8000-000000000001';
const options = [
  { id: 'a', label: 'A', detail: '', recommended: true },
  { id: 'b', label: 'B', detail: '', recommended: false },
];

describe('runner protocol', () => {
  it('has every event type', () => {
    const types = RunnerEvent.options.map((o) => o.shape.type.value).sort();
    expect(types).toEqual(
      [
        'phase',
        'progress',
        'sign_in_url',
        'signed_in',
        'clone_done',
        'setup_result',
        'question_opened',
        'decision_made',
        'tasks_planned',
        'slice_state',
        'task_state',
        'engine_graph',
        'review_results',
        'task_activity',
        'task_diff',
        'task_transcript',
        'escalation_opened',
        'escalation_resolved',
        'idle',
        'checkpoint_saved',
        'finished',
        'demo_finished',
        'error',
        'task_failure',
        'slice_ready',
        'slice_finished',
        'job_finished',
        'ai_waiting',
        'ai_resumed',
        'ai_unavailable',
        'ai_limit',
        'agent_usage',
        'merge_recorded',
      ].sort(),
    );
  });

  it('has every command type', () => {
    const types = RunnerCommand.options.map((o) => o.shape.type.value).sort();
    expect(types).toEqual(
      [
        'answers',
        'approval',
        'hard_stop',
        'cancel',
        'prepare_pause',
        'shutdown',
        'build_slice',
        'record_demo',
        'sign_in_code',
      ].sort(),
    );
  });

  it('parses the task failure and slice events (run-retry PRD §7.2)', () => {
    expect(
      RunnerEvent.safeParse({
        type: 'task_failure',
        engineTaskId: 't1',
        cause: 'x'.repeat(501),
        verdict: null,
      }).success,
    ).toBe(false);
    expect(
      RunnerEvent.parse({
        type: 'slice_ready',
        sliceSeq: 1,
        repos: [
          {
            sliceSeq: 1,
            runRepoId: 'rr_1',
            bundleKey: 'k',
            setupFileAdded: false,
          },
        ],
      }).type,
    ).toBe('slice_ready');
    expect(
      RunnerEvent.parse({ type: 'checkpoint_saved', key: 'k', sizeBytes: 10 }),
    ).toMatchObject({ sizeBytes: 10 });
    expect(RunnerEvent.safeParse({ type: 'retry_hold', sliceSeqs: null }).success).toBe(false);
    expect(
      RunnerCommand.safeParse({ id: 'c', type: 'retry', payload: { attempt: 2, sliceSeqs: null, note: null } }).success,
    ).toBe(false);
  });

  it('parses a decision_made that waives test cases', () => {
    const e = RunnerEvent.parse({
      type: 'decision_made',
      decisionId: uuid,
      decidedBy: 'arbiter',
      escalationId: uuid,
      questionId: null,
      action: 'waive_cases',
      summary: 'Accepted as it works now.',
      reasoning: 'r',
      guidance: null,
      planChanges: [],
    });
    expect(e).toMatchObject({ type: 'decision_made', action: 'waive_cases' });
  });

  it('checks question options: 2–4, exactly one recommended', () => {
    const q = {
      type: 'question_opened',
      questionId: uuid,
      kind: 'clarify',
      escalationId: null,
      parentQuestionId: null,
      prompt: 'p',
      reason: 'r',
      evidence: [{ type: 'spec', quote: 'q' }],
      options,
      recommendationReason: 'x',
      blocksEngineTaskIds: [],
    };
    expect(RunnerEvent.safeParse(q).success).toBe(true);
    expect(RunnerEvent.safeParse({ ...q, options: [options[0]] }).success).toBe(
      false,
    );
    expect(
      RunnerEvent.safeParse({
        ...q,
        options: options.map((o) => ({ ...o, recommended: true })),
      }).success,
    ).toBe(false);
  });

  it('limits batches to 200 events and seq ≥ 1; an empty batch is a heartbeat', () => {
    expect(EventBatch.safeParse({ seq: 1, events: [] }).success).toBe(true);
    expect(EventBatch.safeParse({ seq: 0, events: [] }).success).toBe(false);
    expect(
      EventBatch.safeParse({
        seq: 1,
        events: Array(201).fill({ type: 'idle' }),
      }).success,
    ).toBe(false);
  });

  it('fills SetupSpec defaults and checks secret names', () => {
    expect(SetupSpec.parse({ install: ['pnpm i'] })).toEqual({
      runtime: {},
      install: ['pnpm i'],
      build: [],
      lint: [],
      test: [],
      env: {},
      secrets: [],
    });
    expect(SetupSpec.safeParse({ secrets: ['lower'] }).success).toBe(false);
    expect(UploadRequest.parse({ kind: 'bundle', runRepoId: uuid })).toEqual({
      kind: 'bundle',
      runRepoId: uuid,
    });
  });

  describe('demo', () => {
    it('parses a demo view whose videos have no gifKey', () => {
      const view = DemoView.parse({
        status: 'recorded',
        reason: null,
        detail: null,
        manifestKey: null,
        plan: null,
        videos: [{ title: 'a', videoKey: 'k' }],
        gifKey: null,
        api: [],
        cli: [],
        mocked: [],
        problems: [],
      });
      expect(view.videos[0]!.gifKey).toBeNull();
    });

    const repo = {
      runRepoId: uuid,
      bundleKey: null,
      finalBaseSha: 'abc',
      setupFileAdded: false,
    };
    const recorded = {
      status: 'recorded',
      reason: null,
      detail: null,
      manifestKey: 'runs/r/demo/manifest.json',
    } as const;
    const examples = {
      api: [
        {
          title: 'Create an API key',
          request: {
            method: 'POST',
            url: 'http://localhost:3000/api/keys',
            body: '{"name":"ci"}',
          },
          response: {
            status: 201,
            headers: { 'content-type': 'application/json' },
            body: '{"id":"k1"}',
          },
        },
      ],
      cli: [{ title: 'List keys', command: 'gx keys ls', output: 'k1 ci' }],
      mocked: ['Stripe: test mode with a stub server'],
      problems: [],
    };

    it('parses a recorded manifest and its published form', () => {
      const manifest = DemoManifest.parse({
        plan: 'Shows adding a key from Settings.',
        videos: [
          { title: 'Add an API key from Settings', file: 'demo/video-0.webm' },
        ],
        ...examples,
      });
      expect(manifest.api[0]?.request.headers).toEqual({});
      const view = DemoView.parse({
        ...recorded,
        plan: manifest.plan,
        videos: [
          {
            title: 'Add an API key from Settings',
            videoKey: 'runs/r/demo/video-0.mp4',
          },
        ],
        gifKey: 'runs/r/demo/demo.gif',
        ...examples,
      });
      expect(view.videos).toHaveLength(1);
      expect(view.gifKey).toBe('runs/r/demo/demo.gif');
    });

    it('parses a skipped demo', () => {
      const result = DemoResult.parse({
        status: 'skipped',
        reason: 'app_not_started',
        detail: 'port in use',
        manifestKey: null,
      });
      const view = DemoView.parse({
        ...result,
        plan: null,
        videos: [],
        gifKey: null,
        api: [],
        cli: [],
        mocked: [],
        problems: [],
      });
      expect(view.reason).toBe('app_not_started');
      expect(DemoResult.safeParse({ ...result, reason: 'other' }).success).toBe(
        false,
      );
      expect(DEMO_REASON_TEXT.app_not_started).toBe(
        "the app couldn't be started",
      );
      expect(Object.keys(DEMO_REASON_TEXT).sort()).toEqual([
        'agent_failed',
        'app_not_started',
        'nothing_to_show',
        'secret_in_video',
        'timeout',
      ]);
    });

    it('carries the test plan’s verdicts and a repo’s not-done reason in finished (PRD 7.4)', () => {
      const testPlan = {
        passed: 1,
        failed: 0,
        blocked: 1,
        cases: [
          { id: 'TP-1', title: 'Create', repo: 'acme/api', verdict: 'pass' },
          { id: 'TP-2', title: 'Checkout', repo: 'joint', verdict: 'blocked', note: 'Not run' },
        ],
      };
      const e = RunnerEvent.parse({
        type: 'finished',
        outcome: 'partial',
        notDone: [],
        repos: [{ ...repo, notDoneReason: 'Test case TP-3 failed: Pay' }],
        testPlan,
      });
      expect(e).toMatchObject({ testPlan, repos: [{ notDoneReason: 'Test case TP-3 failed: Pay' }] });
      const bad = { ...testPlan, cases: [{ ...testPlan.cases[0], verdict: 'skipped' }] };
      expect(RunnerEvent.safeParse({ type: 'finished', outcome: 'done', notDone: [], repos: [], testPlan: bad }).success).toBe(false);
      expect(testPlanSummary(testPlan as never)).toBe('Test plan: 1/2 passed (1 blocked)');
      expect(testPlanSummary({ passed: 5, failed: 1, blocked: 0, cases: Array(6).fill(testPlan.cases[0]) } as never)).toBe(
        'Test plan: 5/6 passed (1 failed)',
      );
    });

    it('counts a waived case apart, never as passed', () => {
      const cases = [
        { id: 'TP-1', title: 'Create', repo: 'acme/api', verdict: 'pass' as const },
        { id: 'TP-2', title: 'Pause', repo: 'acme/api', verdict: 'waived' as const, note: 'The Paused card is right' },
      ];
      const plan = testPlanResult(cases);
      expect(plan).toMatchObject({ passed: 1, failed: 0, blocked: 0, waived: 1 });
      expect(testPlanSummary(plan)).toBe('Test plan: 1/2 passed (1 waived)');
      const e = RunnerEvent.parse({ type: 'finished', outcome: 'done', notDone: [], repos: [], testPlan: plan });
      expect(e).toMatchObject({ testPlan: { waived: 1, cases: [{}, { verdict: 'waived' }] } });
      // A result from before `waived` existed still parses.
      const { waived: _, ...old } = plan;
      expect(RunnerEvent.safeParse({ type: 'finished', outcome: 'done', notDone: [], repos: [], testPlan: old }).success).toBe(true);
    });

    it('carries a slice demo in demo_finished, always with its slice', () => {
      const old = RunnerEvent.parse({
        type: 'finished',
        outcome: 'partial',
        notDone: ['t1'],
        repos: [{ ...repo, demoFileChanged: true }],
        demo: recorded,
      });
      expect('demo' in old).toBe(false);
      expect('demoPending' in old).toBe(false);
      const done = RunnerEvent.parse({
        type: 'demo_finished',
        sliceSeq: 2,
        demo: recorded,
      });
      expect(done).toMatchObject({ sliceSeq: 2, demo: recorded, repos: [] });
      expect(
        RunnerEvent.safeParse({ type: 'demo_finished', demo: recorded, repos: [] }).success,
      ).toBe(false);
    });

    it('takes a demo job config', () => {
      const config = DemoJobConfig.parse({
        seq: 1,
        title: 'Keys',
        summary: 'API keys',
        repos: [
          { runRepoId: 'r1', url: 'https://store/b1' },
          { runRepoId: 'r2', url: 'https://store/b2', parent: { sliceSeq: 1, url: 'https://store/p' } },
        ],
        budgetMs: 2_400_000,
      });
      expect(config.repos[1]?.parent?.sliceSeq).toBe(1);
      expect(RunnerCommand.safeParse({ id: 'c1', type: 'record_demo', payload: { budgetMs: 1 } }).success).toBe(false);
    });

    it('accepts the demo upload kinds', () => {
      expect(UploadRequest.parse({ kind: 'demo_video', index: 0 })).toEqual({
        kind: 'demo_video',
        index: 0,
      });
      expect(UploadRequest.safeParse({ kind: 'demo_video' }).success).toBe(
        false,
      );
      expect(
        UploadRequest.safeParse({ kind: 'demo_video', index: -1 }).success,
      ).toBe(false);
      expect(UploadRequest.parse({ kind: 'demo_gif' })).toEqual({
        kind: 'demo_gif',
      });
      expect(UploadRequest.parse({ kind: 'demo_manifest' })).toEqual({
        kind: 'demo_manifest',
      });
      expect(
        UploadRequest.parse({ kind: 'demo_file', runRepoId: 'r1' }),
      ).toEqual({ kind: 'demo_file', runRepoId: 'r1' });
    });
  });

  describe('reviewers', () => {
    it('defaults RunnerRepoConfig.reviewers to null', () => {
      const cfg = RunnerRepoConfig.parse({
        runRepoId: uuid,
        fullName: 'a/b',
        baseBranch: 'main',
        baseSha: 'abc',
        headBranch: 'h',
        savedSetup: null,
        secrets: {},
        allowedHosts: [],
      });
      expect(cfg.reviewers).toBeNull();
    });

    it('parses a review_results event', () => {
      const event = {
        type: 'review_results',
        runRepoId: uuid,
        reviewers: [
          {
            id: 'code',
            name: 'Code review',
            block: 'advice',
            status: 'reviewed',
            summary: null,
            findings: [{ id: 'f1', severity: 'minor', description: 'x' }],
          },
        ],
      };
      expect(RunnerEvent.parse(event)).toEqual(event);
    });
  });

  describe('engine_graph', () => {
    it('passes unknown node fields and unknown statuses through', () => {
      const graph = {
        nodes: [
          { id: '1', title: 'Add login', status: 'merged' },
          {
            id: '@gate',
            title: 'validate',
            status: 'some_future_status',
            kind: 'gate',
            startedAt: 1,
            extra: { a: 1 },
          },
        ],
        edges: [{ from: '1', to: '@gate', label: 'after' }],
      };
      expect(EngineGraph.parse(graph)).toEqual(graph);
      const event = RunnerEvent.parse({
        type: 'engine_graph',
        runRepoId: uuid,
        graph,
      });
      expect(event).toEqual({ type: 'engine_graph', runRepoId: uuid, graph });
    });

    it('needs id, title and status on nodes and from/to on edges', () => {
      expect(
        EngineGraph.safeParse({ nodes: [{ id: 'a', title: 'A' }], edges: [] })
          .success,
      ).toBe(false);
      expect(
        EngineGraph.safeParse({ nodes: [], edges: [{ from: 'a' }] }).success,
      ).toBe(false);
    });

    it('caps nodes at 2000 and edges at 10000', () => {
      const node = (i: number) => ({ id: String(i), title: 't', status: 's' });
      expect(
        EngineGraph.safeParse({
          nodes: Array.from({ length: 2001 }, (_, i) => node(i)),
          edges: [],
        }).success,
      ).toBe(false);
      expect(
        EngineGraph.safeParse({
          nodes: [],
          edges: Array.from({ length: 10001 }, () => ({ from: 'a', to: 'b' })),
        }).success,
      ).toBe(false);
    });
  });
});

describe('limits stored before the task limit was removed', () => {
  // Older runs kept `tasksPerRun` and `computeMs` in `runs.limits`: they still parse and are dropped.
  it('parses runner limits with tasksPerRun and computeMs and drops them', () => {
    const limits = RunnerConfig.shape.limits.parse({
      computeMs: 1,
      tasksPerRun: 20,
      agentsAtOnce: 3,
      answerWindowMs: 2,
    });
    expect(limits).toEqual({
      agentsAtOnce: 3,
      answerWindowMs: 2,
    });
  });

  it('parses plan limits views with tasksPerRun and drops it', () => {
    const view = {
      activeRuns: 1,
      reposPerRun: 7,
      agentsAtOnce: 3,
      answerWindowMinutes: 180,
    };
    expect(PlanLimitsView.parse({ ...view, tasksPerRun: 20 })).toEqual(view);
  });
});

describe('AI provider events', () => {
  it('parses ai_waiting, ai_resumed and ai_unavailable', () => {
    expect(RunnerEvent.safeParse({ type: 'ai_waiting' }).success).toBe(true);
    expect(
      RunnerEvent.safeParse({ type: 'ai_waiting', status: 529, step: 'Coding' }).success,
    ).toBe(true);
    expect(RunnerEvent.safeParse({ type: 'ai_resumed' }).success).toBe(true);
    expect(RunnerEvent.safeParse({ type: 'ai_unavailable' }).success).toBe(true);
    expect(
      RunnerEvent.safeParse({ type: 'ai_unavailable', waitedMs: 3_600_000 }).success,
    ).toBe(true);
    expect(RunnerEvent.safeParse({ type: 'ai_unavailable', waitedMs: -1 }).success).toBe(
      false,
    );
  });
});

describe('ai_limit', () => {
  it('parses the status with and without a reset time', () => {
    expect(RunnerEvent.safeParse({ type: 'ai_limit', status: 429 }).success).toBe(true);
    expect(
      RunnerEvent.safeParse({
        type: 'ai_limit',
        status: 529,
        resetsAt: '2026-12-02T10:00:00.000Z',
      }).success,
    ).toBe(true);
    expect(
      RunnerEvent.safeParse({ type: 'ai_limit', status: 429, resetsAt: 'soon' }).success,
    ).toBe(false);
    expect(RunnerEvent.safeParse({ type: 'ai_limit' }).success).toBe(false);
  });

  it('keeps commands responses of older servers parsing', () => {
    expect(CommandsResponse.parse({ commands: [] })).toEqual({ commands: [] });
    expect(
      CommandsResponse.parse({
        commands: [],
        aiResetsAt: null,
        now: '2026-12-02T10:00:00.000Z',
      }),
    ).toEqual({ commands: [], aiResetsAt: null, now: '2026-12-02T10:00:00.000Z' });
  });
});
