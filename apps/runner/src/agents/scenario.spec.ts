import {
  parseScenario,
  scenarioEscalations,
  scenarioPhaseDelay,
  scenarioReviewEscalations,
} from './scenario.js';

describe('parseScenario', () => {
  it("parses the guide's example", () => {
    const prd = `# Export\n\n<!-- gx-fake: {"tasks": 3, "escalate": {"task": 2, "category": "spec"}, "taskSeconds": 1} -->\n\n## One`;
    const s = parseScenario(prd);
    expect(s).toEqual({
      tasks: 3,
      escalate: { task: 2, category: 'spec' },
      taskSeconds: 1,
    });
    expect(scenarioEscalations(s)).toEqual([{ task: 2, category: 'spec' }]);
  });

  it('defaults taskSeconds to 1 and accepts a list of escalations', () => {
    const s = parseScenario(
      '<!--gx-fake:{"escalate":[{"task":1,"category":"code","reason":"x"},{"task":2,"category":"plan"}],"clarify":true}-->',
    );
    expect(s?.taskSeconds).toBe(1);
    expect(s?.clarify).toBe(true);
    expect(scenarioEscalations(s)).toHaveLength(2);
  });

  it('returns null without a comment', () => {
    expect(parseScenario('# Just a PRD\n\n## A heading')).toBeNull();
    expect(scenarioEscalations(null)).toEqual([]);
  });

  it('returns null for invalid JSON or an invalid scenario', () => {
    const stderr = vi
      .spyOn(process.stderr, 'write')
      .mockImplementation(() => true);
    expect(parseScenario('<!-- gx-fake: {tasks: 3} -->')).toBeNull();
    expect(parseScenario('<!-- gx-fake: {"tasks": 0} -->')).toBeNull();
    expect(stderr).toHaveBeenCalled();
    stderr.mockRestore();
  });

  it('parses the demo script', () => {
    const s = parseScenario(
      '<!-- gx-fake: {"demo": {"result": "secret_in_video", "ui": true, "mocked": ["Stripe"], "editAppFile": true, "demoFile": "keep"}} -->',
    );
    expect(s?.demo).toEqual({
      result: 'secret_in_video',
      ui: true,
      mocked: ['Stripe'],
      editAppFile: true,
      demoFile: 'keep',
    });
    const stderr = vi
      .spyOn(process.stderr, 'write')
      .mockImplementation(() => true);
    expect(
      parseScenario('<!-- gx-fake: {"demo": {"result": "exploded"}} -->'),
    ).toBeNull();
    stderr.mockRestore();
  });
});

describe('scenario slices', () => {
  it('parses slices and invalidSlicesFirst', () => {
    const s = parseScenario(
      '<!-- gx-fake: {"slices": [{"seq": 1, "tasks": 2}, {"seq": 2, "parent": 1, "tasks": 1, "repos": ["acme/web", 0], "testCases": 0}], "invalidSlicesFirst": "cycle"} -->',
    );
    expect(s?.slices).toEqual([
      { seq: 1, tasks: 2 },
      { seq: 2, parent: 1, tasks: 1, repos: ['acme/web', 0], testCases: 0 },
    ]);
    expect(s?.invalidSlicesFirst).toBe('cycle');
  });

  it('ignores a scenario with an unknown way to break the slices', () => {
    const stderr = vi.spyOn(process.stderr, 'write').mockImplementation(() => true);
    expect(parseScenario('<!-- gx-fake: {"slices": [{"seq": 1, "tasks": 1}], "invalidSlicesFirst": "nope"} -->')).toBeNull();
    stderr.mockRestore();
  });
});

describe('scenario crash fakes (R20)', () => {
  it('parses crashSandbox and slowTask', () => {
    const s = parseScenario(
      '<!-- gx-fake: {"crashSandbox": {"job": "slice", "sliceSeq": 2, "times": 3}, "slowTask": {"seq": 4, "ms": 1500}} -->',
    );
    expect(s?.crashSandbox).toEqual({ job: 'slice', sliceSeq: 2, times: 3 });
    expect(s?.slowTask).toEqual({ seq: 4, ms: 1500 });
  });

  it('parses slowPhase: a wait before the fake agent of that step only', () => {
    const s = parseScenario('<!-- gx-fake: {"slowPhase": {"phase": "planning", "ms": 2000}} -->');
    expect(s?.slowPhase).toEqual({ phase: 'planning', ms: 2000 });
    expect(scenarioPhaseDelay(s, 'planning')).toBe(2000);
    expect(scenarioPhaseDelay(s, 'setup')).toBe(0);
    expect(scenarioPhaseDelay(null, 'setup')).toBe(0);
    expect(
      scenarioPhaseDelay(parseScenario('<!-- gx-fake: {"slowPhase": {"phase": "slice_finish", "ms": 10}} -->'), 'slice_finish'),
    ).toBe(10);
  });
});

describe('scenario setup failure (G2)', () => {
  it('parses setup.fail', () => {
    const s = parseScenario(
      '<!-- gx-fake: {"setup": {"fail": {"command": "npm ci", "output": "npm ERR! missing lockfile"}}} -->',
    );
    expect(s?.setup?.fail).toEqual({ command: 'npm ci', output: 'npm ERR! missing lockfile' });
  });

  it('ignores a setup.fail without a command', () => {
    const stderr = vi.spyOn(process.stderr, 'write').mockImplementation(() => true);
    expect(parseScenario('<!-- gx-fake: {"setup": {"fail": {"command": "", "output": "x"}}} -->')).toBeNull();
    stderr.mockRestore();
  });
});

describe('scenario parentChanged (G4)', () => {
  it('parses parentChanged', () => {
    const s = parseScenario('<!-- gx-fake: {"parentChanged": {"task": 3, "parent": 1}} -->');
    expect(s?.parentChanged).toEqual({ task: 3, parent: 1 });
  });
});

describe('scenario reviewEscalate (graph-execution 2.0.8)', () => {
  const prd = (json: unknown) => `<!-- gx-fake: ${JSON.stringify(json)} -->`;

  it('parses one item, its cases defaulting to the findings without plan-', () => {
    const s = parseScenario(
      prd({ reviewEscalate: { node: '@tester', findings: ['plan-TP-1', 'TP-3'], arbiter: 'waive' } }),
    );
    expect(scenarioReviewEscalations(s)).toEqual([
      { node: '@tester', findings: ['plan-TP-1', 'TP-3'], cases: ['TP-1', 'TP-3'], arbiter: 'waive' },
    ]);
  });

  it('parses a list, keeping given cases and the order', () => {
    const s = parseScenario(
      prd({
        reviewEscalate: [
          { node: '@review', findings: ['plan-TP-2'], cases: ['TP-9'], reason: 'Out of passes.' },
          { node: '@review', findings: ['plan-TP-2'], arbiter: 'ask' },
        ],
      }),
    );
    expect(scenarioReviewEscalations(s)).toEqual([
      { node: '@review', findings: ['plan-TP-2'], cases: ['TP-9'], reason: 'Out of passes.' },
      { node: '@review', findings: ['plan-TP-2'], cases: ['TP-2'], arbiter: 'ask' },
    ]);
  });

  it('is empty without one, and an unknown node invalidates the scenario', () => {
    expect(scenarioReviewEscalations(parseScenario(prd({ tasks: 2 })))).toEqual([]);
    expect(scenarioReviewEscalations(null)).toEqual([]);
    expect(
      parseScenario(prd({ reviewEscalate: { node: '@fixer', findings: [] } })),
    ).toBeNull();
  });
});
