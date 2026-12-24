import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { RunnerEvent } from '@graph-execution-cloud/contracts';
import { COMMAND_HANDLERS } from '../commands/index.js';
import { askAndWait } from '../questions.js';
import { repoDir } from '../repos.js';
import {
  oneSlice,
  repoConfig,
  sh,
  tempDir,
  testContext,
  writeFiles,
} from '../test/helpers.js';
import { runPhase } from './run.js';
import { skipsFinalReview, wrapUpPhase } from './wrap-up.js';

let t: ReturnType<typeof tempDir>;
beforeEach(() => {
  vi.spyOn(process.stderr, 'write').mockImplementation(() => true);
  t = tempDir();
});
afterEach(() => {
  t.cleanup();
  vi.restoreAllMocks();
});

const ofType = <T extends RunnerEvent['type']>(
  events: RunnerEvent[],
  type: T,
) =>
  events.filter((e): e is Extract<RunnerEvent, { type: T }> => e.type === type);

/** Three tasks run by the fake engine one at a time (each takes `taskSeconds`), 3 depending on 2. */
async function context(taskSeconds: number) {
  const repo = repoConfig();
  const { ctx, events, uploads } = testContext({
    workdir: t.dir,
    repos: [repo],
    scenario: { taskSeconds },
    agentsAtOnce: 1,
  });
  const dir = repoDir(ctx, repo.fullName);
  await sh(['init', '--quiet', '-b', repo.headBranch, dir]);
  writeFiles(dir, { 'README.md': '# api\n' });
  await sh(['add', '-A'], dir);
  await sh(['commit', '--quiet', '-m', 'Initial commit'], dir);
  // The wrap-up bundles `<baseSha>..<headBranch>`, so the base is the initial commit.
  repo.baseSha = (await sh(['rev-parse', 'HEAD'], dir)).trim();
  for (const [id, deps] of [
    ['1', []],
    ['2', []],
    ['3', ['2']],
  ] as const) {
    ctx.state.tasks.set(id, {
      engineTaskId: id,
      runRepoId: repo.runRepoId,
      title: `Task ${id}`,
      spec: `Spec ${id}`,
      dependsOn: [...deps],
      state: 'not_started',
    });
  }
  oneSlice(ctx);
  return { ctx, events, uploads };
}

const waitFor = async (cond: () => boolean, ms = 5000) => {
  const end = Date.now() + ms;
  while (!cond()) {
    if (Date.now() > end) throw new Error('timed out');
    await new Promise((r) => setTimeout(r, 10));
  }
};

const cmd = <
  T extends 'hard_stop' | 'prepare_pause' | 'cancel' | 'shutdown',
>(
  type: T,
  payload: object,
) => ({ id: `c-${type}`, type, payload }) as never;

describe('hard_stop', () => {
  it('reports every unfinished task not_done and finishes partial with compute_limit', async () => {
    const { ctx, events } = await context(0.3);
    const running = runPhase(ctx);
    await waitFor(() => ctx.state.tasks.get('2')?.state === 'running');

    await COMMAND_HANDLERS.hard_stop!(
      ctx,
      cmd('hard_stop', { reason: 'compute_limit' }),
    );
    await running;
    await wrapUpPhase(ctx);

    const last = new Map(
      ofType(events, 'task_state').map((e) => [e.engineTaskId, e.state]),
    );
    expect(Object.fromEntries(last)).toEqual({
      '1': 'merged',
      '2': 'not_done',
      '3': 'not_done',
    });
    expect(
      ofType(events, 'task_state')
        .filter((e) => e.engineTaskId === '3')
        .map((e) => e.state),
    ).toEqual(['not_done']);
    const finished = ofType(events, 'finished');
    expect(finished).toHaveLength(1);
    expect(finished[0]).toMatchObject({
      outcome: 'partial',
      reason: 'compute_limit',
      notDone: ['2', '3'],
    });
    expect(skipsFinalReview(ctx)).toBe(true);
  });

  it('runs nothing when it came before the tasks started', async () => {
    const { ctx, events } = await context(0);
    await COMMAND_HANDLERS.hard_stop!(
      ctx,
      cmd('hard_stop', { reason: 'compute_limit' }),
    );
    await runPhase(ctx);
    await wrapUpPhase(ctx);
    expect(
      ofType(events, 'task_state').map((e) => [e.engineTaskId, e.state]),
    ).toEqual([
      ['1', 'not_done'],
      ['2', 'not_done'],
      ['3', 'not_done'],
    ]);
    expect(ofType(events, 'finished')[0]).toMatchObject({
      outcome: 'partial',
      reason: 'compute_limit',
      notDone: ['1', '2', '3'],
    });
  });
});

describe('cancel', () => {
  it('stops every task, reports the unfinished not_done and finishes partial with user_cancelled', async () => {
    const { ctx, events, uploads } = await context(0.3);
    const running = runPhase(ctx);
    await waitFor(() => ctx.state.tasks.get('2')?.state === 'running');

    await COMMAND_HANDLERS.cancel!(ctx, cmd('cancel', {}));
    await running;
    await wrapUpPhase(ctx);

    const last = new Map(
      ofType(events, 'task_state').map((e) => [e.engineTaskId, e.state]),
    );
    expect(Object.fromEntries(last)).toEqual({
      '1': 'merged',
      '2': 'not_done',
      '3': 'not_done',
    });
    const finished = ofType(events, 'finished');
    expect(finished).toHaveLength(1);
    expect(finished[0]).toMatchObject({
      outcome: 'partial',
      reason: 'user_cancelled',
      notDone: ['2', '3'],
    });
    // Only the merged work is bundled (the cancelled slice's, for its draft PR), and there's no review.
    expect(finished[0]!.slices?.[0]?.bundleKey).not.toBeNull();
    expect(uploads.some((u) => u.input.kind === 'slice_bundle')).toBe(true);
    expect(skipsFinalReview(ctx)).toBe(true);
  });

  it('is partial even when every task had merged', async () => {
    const { ctx, events } = await context(0);
    await runPhase(ctx);
    await COMMAND_HANDLERS.cancel!(ctx, cmd('cancel', {}));
    await wrapUpPhase(ctx);
    expect(ofType(events, 'finished')[0]).toMatchObject({
      outcome: 'partial',
      reason: 'user_cancelled',
      notDone: [],
    });
  });
});

describe('shutdown', () => {
  it('acks, stops the engine and exits', async () => {
    const { ctx } = await context(0.3);
    const running = runPhase(ctx);
    await waitFor(() => ctx.state.tasks.get('1')?.state === 'running');
    const exits: number[] = [];
    const acked: string[] = [];
    Object.assign(ctx.api, {
      exit: (code: number) => exits.push(code),
      ack: async (id: string) => {
        acked.push(id);
      },
    });
    await COMMAND_HANDLERS.shutdown!(ctx, {
      id: 'c-shutdown',
      type: 'shutdown',
      payload: {},
    } as never);
    expect(acked).toEqual(['c-shutdown']);
    expect(exits).toEqual([0]);
    await running;
    expect(ctx.state.tasks.get('1')?.state).toBe('not_done');
  });
});

describe('a run without a stop', () => {
  it('without a stop the run is done and the final review runs', async () => {
    const { ctx, events } = await context(0);
    await runPhase(ctx);
    await wrapUpPhase(ctx);
    expect(skipsFinalReview(ctx)).toBe(false);
    const finished = ofType(events, 'finished');
    expect(finished).toHaveLength(1);
    expect(finished[0]).toMatchObject({ outcome: 'done', notDone: [] });
    expect(finished[0]!.reason).toBeUndefined();
    // A checkpoint after each merged task (and the slice's own ones).
    const checkpoints = ofType(events, 'checkpoint_saved').map((e) => e.reason);
    expect(checkpoints.length).toBeGreaterThanOrEqual(3);
    expect(new Set(checkpoints)).toEqual(new Set(['periodic']));
  });
});

describe('prepare_pause and idle', () => {
  it('saves a pause checkpoint of the work folder', async () => {
    const { ctx, events, uploads } = testContext({
      workdir: t.dir,
      repos: [repoConfig()],
    });
    mkdirSync(join(t.dir, 'repos'), { recursive: true });
    writeFileSync(join(t.dir, 'repos', 'file.txt'), 'hello');
    await COMMAND_HANDLERS.prepare_pause!(ctx, cmd('prepare_pause', {}));
    expect(ofType(events, 'checkpoint_saved')).toEqual([
      {
        type: 'checkpoint_saved',
        key: 'runs/test/checkpoints/x',
        reason: 'pause',
        phase: 'setting_up',
        savedAt: expect.any(String),
        mergedEngineTaskIds: [],
        sizeBytes: expect.any(Number),
      },
    ]);
    expect(uploads.map((u) => u.input)).toEqual([{ kind: 'checkpoint' }]);
    expect(uploads[0]!.body.length).toBeGreaterThan(0);
  });

  it('reports idle when a question opens while nothing runs', async () => {
    const { ctx, events } = testContext({
      workdir: t.dir,
      repos: [repoConfig()],
    });
    void askAndWait(ctx, [
      {
        kind: 'clarify',
        prompt: 'Which?',
        reason: 'r',
        options: [
          { id: 'a', label: 'A', detail: '', recommended: true },
          { id: 'b', label: 'B', detail: '', recommended: false },
        ],
        recommendationReason: 'x',
      },
    ]);
    expect(events.map((e) => e.type)).toEqual(['question_opened', 'idle']);
  });
});
