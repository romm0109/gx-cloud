import { DEMO_REASONS, type DemoView } from '@graph-execution-cloud/contracts';
import {
  buildPrDescription,
  firstParagraph,
  prTitle,
  sliceTitle,
  type PrDescriptionData,
} from './description.js';
import type { ReviewerResult } from '@graph-execution-cloud/contracts';

const PRD =
  '# Checkout flow\n\n<!-- gx-fake: {"tasks": 3} -->\n\nLet shoppers pay by card\nand get a receipt.\n\n## Cart\nA cart.\n';

const base: PrDescriptionData = {
  title: 'Checkout flow',
  prd: PRD,
  outcome: 'done',
  reason: null,
  repo: 'acme/api',
  tasks: [
    {
      seq: 1,
      title: 'Add the cart',
      state: 'merged',
      summary: 'Added a cart API with tests.',
    },
    {
      seq: 2,
      title: 'Add checkout',
      state: 'merged',
      summary: 'Card payments through the test gateway.',
    },
  ],
  missing: [],
  decisions: [
    {
      decidedBy: 'arbiter',
      action: 'continue_as_planned',
      summary: 'Keep the v2 API as the spec says.',
      about: 'The spec and the code disagree on the API version.',
      taskSeq: 2,
      escalation: true,
    },
    {
      decidedBy: 'user',
      action: 'adjust_plan',
      summary: 'Store receipts in Postgres.',
      about: 'Where should receipts be stored?',
      taskSeq: 3,
      escalation: true,
    },
    {
      decidedBy: 'arbiter',
      action: 'assumption',
      summary: 'Prices are in cents.',
      about: 'Which unit are prices in?',
      taskSeq: null,
      escalation: false,
    },
  ],
  unanswered: [],
  baselineFailures: [{ name: 'auth.spec', secrets: [] }],
  removed: [],
  setupFileAdded: false,
  related: [
    { repo: 'acme/api', url: 'https://github.com/acme/api/pull/7', number: 7 },
    { repo: 'acme/web', url: 'https://github.com/acme/web/pull/3', number: 3 },
  ],
  noChanges: [],
  runUrl: 'http://app.test/runs/run_abc',
};

describe('buildPrDescription', () => {
  it('names the agent and the run’s models in the Summary, the same way for both providers', () => {
    const claude = buildPrDescription({
      ...base,
      agent: { provider: 'claude', strongModel: 'claude-opus-5-5', lightModel: 'claude-sonnet-5-5' },
    });
    const codex = buildPrDescription({
      ...base,
      agent: { provider: 'codex', strongModel: 'gpt-6.2-astra', lightModel: 'gpt-6-luna' },
    });
    const line = 'Agent: Claude · Opus 5.5 (planning and decisions) · Sonnet 5.5 (tasks)';
    expect(claude).toContain(`\n${line}\n`);
    expect(codex).toContain(
      '\nAgent: Codex · GPT-6.2 Astra (planning and decisions) · GPT-6 Luna (tasks)\n',
    );
    // In the Summary, before the Tasks.
    const summary = claude.slice(claude.indexOf('## Summary'), claude.indexOf('## Tasks'));
    expect(summary).toContain(line);
    expect(buildPrDescription(base)).not.toContain('Agent:');
  });

  it('describes a done run with an arbiter decision, a user decision and a baseline failure', () => {
    const body = buildPrDescription(base);
    expect(body).toMatchSnapshot();
    const order = [
      '## Summary',
      '## Tasks',
      '## Decisions',
      '## Review and test notes',
      '## Checks',
      '## Related pull requests',
      'Run page:',
    ];
    const at = order.map((h) => body.indexOf(h));
    expect(at.every((i) => i >= 0)).toBe(true);
    expect([...at].sort((a, b) => a - b)).toEqual(at);
    expect(body).toContain('Decided by the arbiter');
    expect(body).toContain('Decided by you');
    expect(body).toContain('1 test already failed before the run: auth.spec');
    expect(body).not.toContain('## Removed from the changes');
    expect(body).not.toContain('## Base branch');
    expect(body).not.toContain('This is a draft');
  });

  it('says a draft of a run the AI provider stopped is not a user cancel', () => {
    const body = buildPrDescription({ ...base, outcome: 'partial', reason: 'ai_unavailable' });
    expect(
      body.startsWith('> **This is a draft: the AI provider was unavailable, so the run stopped.**'),
    ).toBe(true);
    expect(body).not.toContain('the run was cancelled');
  });

  it('describes a partial run with a dropped task and removed files', () => {
    const body = buildPrDescription({
      ...base,
      outcome: 'partial',
      reason: 'question_expired',
      tasks: [
        ...base.tasks,
        { seq: 3, title: 'Add receipts', state: 'dropped', summary: null },
      ],
      missing: [
        { seq: 3, title: 'Add receipts', state: 'dropped', summary: null },
      ],
      decisions: [base.decisions[0]!],
      unanswered: [
        { prompt: 'Where should receipts be stored?', droppedSeqs: [3] },
      ],
      baselineFailures: [],
      removed: [
        { path: 'node_modules/x/index.js', reason: 'dependencies' },
        { path: '.env', reason: 'env_file' },
      ],
      setupFileAdded: true,
      related: [base.related[0]!],
      noChanges: ['acme/web'],
    });
    expect(body).toMatchSnapshot();
    expect(
      body.startsWith('> **This is a draft: the run ended partly done.**'),
    ).toBe(true);
    expect(body).toContain('#3 Add receipts: Dropped');
    expect(body).toContain(
      'Unanswered: Where should receipts be stored? Dropped #3.',
    );
    expect(body).toContain(
      'Install, build, lint and tests ran, and every test passed before the run.',
    );
    expect(body).toContain('- `.env`: an environment file');
    expect(body).not.toContain('older base');
    expect(body).toContain('No changes were needed in acme/web');
  });

  describe('GitHub’s size limits', () => {
    it('lists 50 removed files and counts the rest, files someone wrote first', () => {
      const body = buildPrDescription({
        ...base,
        removed: [
          ...Array.from({ length: 1100 }, (_, i) => ({
            path: `node_modules/some-package/lib/deeply/nested/modules/file-${i}.js`,
            reason: 'dependencies' as const,
          })),
          { path: 'config/dev.txt', reason: 'secret_value' },
        ],
      });
      const section = body.slice(body.indexOf('## Removed'), body.indexOf('## Related'));
      const lines = section.split('\n').filter((l) => l.startsWith('- '));
      expect(lines).toHaveLength(51);
      expect(lines[0]).toBe('- `config/dev.txt`: contains a test secret value');
      expect(lines[50]).toBe('- …and 1051 more files (installed dependencies)');
      expect(body.length).toBeLessThan(65_536);
    });

    it('cuts a description that is still too long, closes its code block and keeps the run page link', () => {
      const line = 'x'.repeat(1_500);
      const output = Array.from({ length: 50 }, () => line).join('\n');
      const body = buildPrDescription({
        ...base,
        demo: {
          gifUrl: null,
          view: {
            status: 'recorded',
            reason: null,
            detail: null,
            manifestKey: null,
            plan: null,
            videos: [],
            gifKey: null,
            api: [],
            cli: [{ title: 'Print', command: 'gx print', output }],
            mocked: [],
            problems: [],
          },
        },
      });
      expect(body.length).toBeLessThanOrEqual(60_000);
      expect(body.startsWith('## Summary')).toBe(true);
      expect(body.endsWith(
        `${line}\n\`\`\`\n\n_This description was too long for GitHub, so the end is left out._\n\nRun page: ${base.runUrl}\n`,
      )).toBe(true);
    });

    it('cuts a title over 256 characters and leaves others alone', () => {
      const title = sliceTitle('Add '.repeat(50).trim(), {
        seq: 1,
        count: 2,
        title: 'Slice about '.repeat(12),
      });
      expect(title.length).toBeGreaterThan(256);
      const cut = prTitle(title);
      expect(cut.length).toBeLessThanOrEqual(256);
      expect(cut).toMatch(/ \(1\/2\): Slice about .*…$/);
      expect(prTitle('a'.repeat(256))).toBe('a'.repeat(256));
      // Never half an emoji.
      expect(prTitle(`${'a'.repeat(254)}😀😀`)).toBe(`${'a'.repeat(254)}…`);
    });
  });

  describe('Test plan section (PRD 7.4)', () => {
    const cases = [
      { id: 'TP-1', title: 'Create an item', repo: 'acme/api', verdict: 'pass' as const },
      { id: 'TP-2', title: 'List | filter items', repo: 'acme/api', verdict: 'fail' as const, note: 'GET /items returned 500' },
      { id: 'TP-3', title: 'Checkout end to end', repo: 'joint', verdict: 'blocked' as const, note: 'The web app did not start' },
    ];

    it('has the summary line and a table of ID, title and result, joint cases included', () => {
      const body = buildPrDescription({ ...base, testPlan: cases });
      const section = body.slice(body.indexOf('## Test plan'), body.indexOf('## Checks'));
      expect(section).toBe(
        [
          '## Test plan',
          '',
          'Test plan: 1/3 passed (1 failed, 1 blocked).',
          '',
          '| ID | Title | Result |',
          '| --- | --- | --- |',
          '| TP-1 | Create an item | Pass |',
          '| TP-2 | List \\| filter items | Fail: GET /items returned 500 |',
          '| TP-3 | Checkout end to end (joint) | Blocked: The web app did not start |',
          '',
          '',
        ].join('\n'),
      );
      expect(body.indexOf('## Review and test notes')).toBeLessThan(body.indexOf('## Test plan'));
    });

    it('shows a waived case as Waived with its reason, never as passed', () => {
      const body = buildPrDescription({
        ...base,
        testPlan: [
          cases[0],
          { id: 'TP-4', title: 'Paused card', repo: 'acme/api', verdict: 'waived' as const, note: 'The Paused card is right' },
        ],
      });
      expect(body).toContain('Test plan: 1/2 passed (1 waived).');
      expect(body).toContain('| TP-4 | Paused card | Waived — The Paused card is right |');
    });

    it('shows the fake-engine run’s accepted case as `Waived — Accepted as it works now.`', () => {
      // The case exactly as the runner's run spec ends with it (a @tester escalation answered with accept).
      const body = buildPrDescription({
        ...base,
        testPlan: [
          { id: 'TP-1', title: 'Case TP-1', repo: 'acme/api', verdict: 'waived' as const, note: 'Accepted as it works now.', slice: 1 },
        ],
      });
      expect(body).toContain('| TP-1 | Case TP-1 | Waived — Accepted as it works now. |');
      expect(body).not.toContain('| TP-1 | Case TP-1 | Pass');
    });

    it('is left out without cases', () => {
      expect(buildPrDescription({ ...base, testPlan: [] })).not.toContain('## Test plan');
      expect(buildPrDescription(base)).not.toContain('## Test plan');
    });

    it('makes the draft note name the failing case when every task is done', () => {
      const body = buildPrDescription({
        ...base,
        outcome: 'partial',
        testPlan: cases,
        notDoneReasons: ['acme/api: Test case TP-2 failed: List | filter items (GET /items returned 500)'],
      });
      expect(body).toContain('> **This is a draft: the run ended partly done.** It stopped because a test case still fails.\n');
      expect(body).toContain('> - acme/api: Test case TP-2 failed: List | filter items (GET /items returned 500)\n');
    });
  });

  it('takes the PRD’s first paragraph, skipping headings and comments', () => {
    expect(firstParagraph(PRD)).toBe(
      'Let shoppers pay by card and get a receipt.',
    );
  });

  it('lists tests that already failed, with the secret that would enable each one', () => {
    const body = buildPrDescription({
      ...base,
      baselineFailures: [
        { name: 'auth.spec', secrets: [] },
        { name: 'npm test', secrets: ['STRIPE_TEST_KEY'] },
      ],
    });
    expect(body).toContain(
      '2 tests already failed before the run: auth.spec, npm test (needs `STRIPE_TEST_KEY`)',
    );
    expect(buildPrDescription({ ...base, baselineFailures: [] })).not.toContain(
      'already failed',
    );
  });

  describe('the Demo section', () => {
    const recorded: DemoView = {
      status: 'recorded',
      reason: null,
      detail: null,
      manifestKey: 'runs/r1/demo/manifest.json',
      plan: 'Adds a card to the cart and pays for it, then shows the receipt API and the CLI.',
      videos: [{ title: 'Pay by card', videoKey: 'runs/r1/demo/video-0.mp4', gifKey: null }],
      gifKey: 'runs/r1/demo/demo.gif',
      api: [
        {
          title: 'Create a payment',
          request: {
            method: 'POST',
            url: 'http://localhost:3000/payments',
            headers: {
              'content-type': 'application/json',
              authorization: 'Bearer sk_live_should_not_show',
            },
            body: '{"amount": 1200}',
          },
          response: {
            status: 201,
            headers: { 'content-type': 'application/json' },
            body: '{"id": "pay_1", "status": "paid"}',
          },
        },
        {
          title: 'Get the receipt',
          request: {
            method: 'GET',
            url: 'http://localhost:3000/receipts/pay_1',
            headers: { authorization: '***' },
            body: null,
          },
          response: { status: 200, headers: {}, body: 'Use ```code``` blocks' },
        },
      ],
      cli: [
        {
          title: 'List receipts',
          command: 'pnpm receipts list',
          output: 'pay_1  12.00  paid\n',
        },
      ],
      mocked: [
        'Stripe: test mode with a stub server',
        'Email: printed to the log',
      ],
      problems: [
        'Refunds return 500 instead of 200.',
        'The receipt page has no total.',
      ],
    };
    const demo = {
      view: recorded,
      gifUrl: 'https://api.test/api/v1/media/demo/tok123.gif',
    };
    const section = (body: string) =>
      body.slice(body.indexOf('## Demo'), body.indexOf('## Checks'));

    it('comes right after "Review and test notes", with the GIF, examples, mocks and problems', () => {
      const body = buildPrDescription({ ...base, demo });
      expect(body.indexOf('## Review and test notes')).toBeLessThan(
        body.indexOf('## Demo'),
      );
      expect(body.indexOf('## Demo')).toBeLessThan(body.indexOf('## Checks'));
      const s = section(body);
      expect(s).toMatchSnapshot();
      expect(s).toContain(
        '[![Demo](https://api.test/api/v1/media/demo/tok123.gif)](http://app.test/runs/run_abc#demo)',
      );
      expect(s).toContain('authorization: ***');
      expect(s).not.toContain('sk_live_should_not_show');
      expect(s).toContain('````http');
      expect(s).toContain(
        'Mocked: Stripe: test mode with a stub server; Email: printed to the log',
      );
      expect(s.match(/Didn't work as described: /g)).toHaveLength(2);
    });

    it('shows one titled GIF block per video, each linking to its mp4', () => {
      const s = section(
        buildPrDescription({
          ...base,
          demo: {
            view: recorded,
            gifUrl: null,
            videos: [
              { title: 'One', gifUrl: 'https://api.test/g/1.gif', mp4Url: 'https://api.test/m/1.mp4' },
              { title: 'Two', gifUrl: null, mp4Url: 'https://api.test/m/2.mp4' },
            ],
          },
        }),
      );
      expect(s).toContain('**One**\n\n[![One](https://api.test/g/1.gif)](https://api.test/m/1.mp4)\n\n[Watch the full video](https://api.test/m/1.mp4)');
      expect(s).toContain('**Two**\n\n[Watch the full video](https://api.test/m/2.mp4)');
      expect(s).not.toContain('![Two]');
    });

    it('without a GIF, links the run page’s Demo card instead of the image', () => {
      const s = section(
        buildPrDescription({
          ...base,
          demo: { view: { ...recorded, gifKey: null }, gifUrl: null },
        }),
      );
      expect(s).toMatchSnapshot();
      expect(s).not.toContain('![Demo]');
      expect(s).toContain(
        '[Full video and examples on the run page](http://app.test/runs/run_abc#demo).',
      );
    });

    it('says the video was left out when it showed a test secret, and keeps the text examples', () => {
      const view: DemoView = {
        ...recorded,
        reason: 'secret_in_video',
        videos: [],
        gifKey: null,
      };
      const s = section(
        buildPrDescription({ ...base, demo: { view, gifUrl: null } }),
      );
      expect(s).toMatchSnapshot();
      expect(s).toContain(
        'No video: the video showed a test secret, so it was left out.',
      );
      expect(s).not.toContain('![Demo]');
      expect(s).toContain('POST http://localhost:3000/payments');
    });

    it.each(DEMO_REASONS)('says why there is no demo: %s', (reason) => {
      const view: DemoView = {
        status: 'skipped',
        reason,
        detail:
          reason === 'app_not_started'
            ? '`pnpm dev` exited: port 3000 in use'
            : null,
        manifestKey: null,
        plan: null,
        videos: [],
        gifKey: null,
        api: [],
        cli: [],
        mocked: [],
        problems: [],
      };
      const s = section(
        buildPrDescription({ ...base, demo: { view, gifUrl: null } }),
      );
      expect(s).toMatchSnapshot();
      expect(s).toMatch(/^## Demo\n\nNo demo: .+\.\n/);
      // The demo's own detail is the reason when it has one (R13).
      if (reason === 'app_not_started')
        expect(s).toContain('No demo: `pnpm dev` exited: port 3000 in use.');
    });

    it('says why .gx/demo.md wasn’t added', () => {
      const view: DemoView = {
        status: 'skipped',
        reason: 'nothing_to_show',
        detail: null,
        manifestKey: null,
        plan: null,
        videos: [],
        gifKey: null,
        api: [],
        cli: [],
        mocked: [],
        problems: [],
        demoFileSkipped: 'the branch changed after gx pushed it',
      };
      expect(
        section(buildPrDescription({ ...base, demo: { view, gifUrl: null } })),
      ).toContain(
        ".gx/demo.md wasn't added: the branch changed after gx pushed it.",
      );
    });

    it('cuts a 100-line body at 60 lines', () => {
      const long = Array.from({ length: 100 }, (_, i) => `line ${i + 1}`).join(
        '\n',
      );
      const view: DemoView = {
        ...recorded,
        api: [
          {
            ...recorded.api[0]!,
            response: { status: 200, headers: {}, body: long },
          },
        ],
        cli: [{ title: 'Seed', command: 'pnpm seed', output: long }],
        mocked: [],
        problems: [],
      };
      const s = section(
        buildPrDescription({ ...base, demo: { view, gifUrl: null } }),
      );
      expect(s).toMatchSnapshot();
      expect(s.match(/… \(cut\)/g)).toHaveLength(2);
      expect(s).toContain('line 60\n… (cut)');
      expect(s).not.toContain('line 61');
    });

    it('is left out when the run has no demo', () => {
      expect(buildPrDescription({ ...base, demo: null })).not.toContain(
        '## Demo',
      );
      expect(buildPrDescription(base)).not.toContain('## Demo');
    });

    it('notes `.gx/demo.md` under "Review and test notes", added or updated', () => {
      const notes = (body: string) =>
        body.slice(
          body.indexOf('## Review and test notes'),
          body.indexOf('## Checks'),
        );
      const added = notes(
        buildPrDescription({ ...base, tasks: [], demoFile: 'added' }),
      );
      const updated = notes(
        buildPrDescription({ ...base, demoFile: 'updated' }),
      );
      expect(added).toMatchSnapshot();
      expect(updated).toMatchSnapshot();
      expect(added).toContain(
        '- Adds .gx/demo.md, how gx starts this app for the demo, so later runs can reuse it.',
      );
      expect(added).not.toContain('No notes.');
      expect(updated).toContain(
        '- Updates .gx/demo.md, how gx starts this app for the demo, so later runs can reuse it.',
      );
    });
  });
});

describe('slice PRs (stacked-slices PRD §7.7)', () => {
  const RUN = 'run_3f2a';
  const stack = [
    {
      seq: 1,
      title: 'Cart',
      depth: 0,
      state: 'passed',
      pr: { number: 11, url: 'https://github.com/acme/api/pull/11' },
      otherPrs: [],
    },
    {
      seq: 3,
      title: 'Checkout',
      depth: 1,
      state: 'passed',
      pr: { number: 13, url: 'https://github.com/acme/api/pull/13' },
      otherPrs: [],
    },
    {
      seq: 2,
      title: 'Receipts',
      depth: 0,
      state: 'passed',
      pr: null,
      otherPrs: [
        { repo: 'acme/web', number: 4, url: 'https://github.com/acme/web/pull/4' },
      ],
    },
  ];
  const slice3: PrDescriptionData = {
    ...base,
    title: 'Shop',
    tasks: [
      { seq: 5, title: 'Add checkout', state: 'merged', summary: 'Card payments.' },
    ],
    decisions: [base.decisions[1]!],
    testPlan: [
      { id: 'TP-1', title: 'The cart keeps items', repo: 'acme/api', verdict: 'pass', slice: 1 },
      { id: 'TP-3', title: 'Checkout takes a card', repo: 'acme/api', verdict: 'pass', slice: 3 },
    ],
    related: [],
    slice: {
      seq: 3,
      count: 3,
      title: 'Checkout',
      summary: 'Shoppers pay by card from the cart.',
      stack,
      baseBranch: 'main',
      headBranch: `gx/${RUN}-s3`,
      parent: { number: 11, branch: `gx/${RUN}-s1` },
    },
  };

  it('titles the slice PR `<run title> (<seq>/<count>): <slice title>`', () => {
    expect(sliceTitle('Shop', { seq: 3, count: 3, title: 'Checkout' })).toBe(
      'Shop (3/3): Checkout',
    );
    expect(buildPrDescription(slice3)).toContain('**Shop (3/3): Checkout**');
  });

  it('starts with the Stack: the forest indented, each PR linked (as text in another repo) with its state', () => {
    const body = buildPrDescription(slice3);
    expect(body.startsWith('## Stack\n')).toBe(true);
    expect(body).toContain(
      [
        '- 1. Cart: [#11](https://github.com/acme/api/pull/11), passed',
        '  - 3. Checkout: [#13](https://github.com/acme/api/pull/13), passed **(this PR)**',
        '- 2. Receipts: [acme/web#4](https://github.com/acme/web/pull/4), passed',
      ].join('\n'),
    );
    expect(body).toMatchSnapshot();
  });

  it('says to merge it after its parent, with the rebase command naming the parent branch', () => {
    const body = buildPrDescription(slice3);
    expect(body).toContain(
      `Merge this after #11. Once #11 is merged, change this PR's base to \`main\` (GitHub does this for you if #11's branch is deleted on merge). If #11 was squash-merged, rebase this branch onto \`main\` first: \`git rebase --onto origin/main origin/gx/${RUN}-s1 gx/${RUN}-s3\`.`,
    );
    expect(body).not.toContain('older commit of #11');
    // A root slice has no merge-after line.
    const root = buildPrDescription({
      ...slice3,
      slice: { ...slice3.slice!, seq: 1, title: 'Cart', parent: null },
    });
    expect(root).not.toContain('Merge this after');
  });

  it('has the slice summary, only its tasks and its decisions, and marks the ancestor cases it re-ran', () => {
    const body = buildPrDescription(slice3);
    expect(body).toContain('Shoppers pay by card from the cart.');
    expect(body).not.toContain('Let shoppers pay by card');
    expect(body).toContain('- #5 Add checkout: Done');
    expect(body).not.toContain('Add the cart');
    expect(body).toContain('Store receipts in Postgres.');
    expect(body).not.toContain('Keep the v2 API');
    expect(body).toContain('| TP-1 | The cart keeps items (from slice 1) | Pass |');
    expect(body).toContain('| TP-3 | Checkout takes a card | Pass |');
  });

  it('shows a skipped slice without a PR, and a failed one as a draft', () => {
    const body = buildPrDescription({
      ...slice3,
      outcome: 'partial',
      missing: [{ seq: 5, title: 'Add checkout', state: 'not_done', summary: null }],
      slice: {
        ...slice3.slice!,
        stack: [
          { ...stack[0]!, state: 'failed', pr: { ...stack[0]!.pr!, draft: true } },
          { ...stack[1]!, state: 'skipped', pr: null },
          stack[2]!,
        ],
      },
    });
    expect(body).toContain('- 1. Cart: [#11](https://github.com/acme/api/pull/11) (draft), failed');
    expect(body).toContain('  - 3. Checkout: skipped, no PR **(this PR)**');
    expect(body.indexOf('## Stack')).toBeLessThan(body.indexOf('This is a draft'));
  });

  it('an unsliced PR has no Stack', () => {
    expect(buildPrDescription(base)).not.toContain('## Stack');
  });
});

describe('Reviews section', () => {
  const finding = (i: number, extra: object = {}) => ({
    id: `f${i}`,
    severity: 'minor' as const,
    file: 'src/api/users.ts',
    line: 40 + i,
    description: `note ${i}`,
    ...extra,
  });
  const rev = (over: object) => ({
    id: 'r',
    name: 'Security',
    block: 'advice' as const,
    status: 'reviewed' as const,
    summary: null,
    findings: [],
    ...over,
  });
  const reviewsOf = (reviews: ReviewerResult[] | null) =>
    buildPrDescription({ ...base, reviews });

  it('has no section when null or absent', () => {
    expect(reviewsOf(null)).not.toContain('## Reviews');
    expect(buildPrDescription(base)).not.toContain('## Reviews');
  });

  it('lists advice notes, one bullet each, with the advice tag', () => {
    const body = reviewsOf([
      rev({
        findings: [
          finding(2),
          finding(3, { line: undefined, description: 'two\nlines' }),
          finding(4, { file: undefined, line: undefined }),
        ],
      }),
    ]);
    expect(body).toContain(
      '## Reviews\n\n**Security** (advice only): 3 notes\n- [minor] src/api/users.ts:42: note 2\n- [minor] src/api/users.ts: two lines\n- [minor] note 4\n',
    );
    expect(body.indexOf('## Review and test notes')).toBeLessThan(
      body.indexOf('## Reviews'),
    );
  });

  it('says "1 finding" for a block reviewer and shows clean, not_needed and not_performed', () => {
    const body = reviewsOf([
      rev({ name: 'Code review', block: 'block', findings: [finding(1)] }),
      rev({ name: 'Tests', block: 'block' }),
      rev({ name: 'Migrations', status: 'not_needed' }),
      rev({ name: 'Live test', status: 'not_performed' }),
    ]);
    expect(body).toContain(
      '**Code review**: 1 finding\n- [minor] src/api/users.ts:41: note 1',
    );
    expect(body).toContain('\n\n**Tests**: no open findings.');
    expect(body).toContain(
      '\n\n**Migrations**: not needed (no matching files).',
    );
    expect(body).toContain('\n\n**Live test**: not performed.');
  });

  it('shows at most 10 findings, then how many more', () => {
    const body = reviewsOf([
      rev({ findings: Array.from({ length: 13 }, (_, i) => finding(i)) }),
    ]);
    expect(body).toContain('13 notes');
    expect(body).toContain('note 9\n- …and 3 more (see the run page)');
    expect(body).not.toContain('note 10');
  });
});
