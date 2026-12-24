import { readFileSync } from 'node:fs';
import { runs, tasks } from '@graph-execution-cloud/db';
import { fromApiId, toApiId } from '@graph-execution-cloud/shared';
import { eq } from 'drizzle-orm';
import type { FastifyInstance } from 'fastify';
import {
  createTestDeps,
  signUpAndLogIn,
  type TestDeps,
} from '../../../test/helpers.js';
import { seedRun } from '../../../test/runs.js';
import { buildApp } from '../../app.js';
import { clearTranscriptCache } from './task-routes.js';

const parseSpy = vi.hoisted(() => vi.fn());
vi.mock('@graph-execution-cloud/shared', async (orig) => {
  const actual = await orig<typeof import('@graph-execution-cloud/shared')>();
  parseSpy.mockImplementation(actual.parseTranscript);
  return { ...actual, parseTranscript: parseSpy };
});

const fixture = (name: string) =>
  readFileSync(
    new URL(
      `../../../../../packages/shared/src/transcript/__fixtures__/${name}`,
      import.meta.url,
    ),
    'utf8',
  )
    .split('\n')
    .filter(Boolean);

const plain = (n: number) =>
  Array.from({ length: n }, (_, i) =>
    JSON.stringify({
      kind: 'agent',
      source: i % 2 ? 'Merge' : 'Coder',
      text: `step ${i}`,
    }),
  );

let deps: TestDeps;
let app: FastifyInstance;

beforeEach(() => {
  clearTranscriptCache();
  parseSpy.mockClear();
});

beforeAll(async () => {
  deps = await createTestDeps();
  app = await buildApp(deps);
  await app.ready();
});
afterAll(async () => {
  await app?.close();
  await deps?.close();
});

/** A logged-in user owning a running run with one task (with a transcript when `lines` is given). */
async function setup(opts: { lines?: string[] } = {}) {
  const { cookie, userId } = await signUpAndLogIn(app, deps);
  const seeded = await seedRun(deps);
  await deps.db
    .update(runs)
    .set({ userId, status: 'running' })
    .where(eq(runs.id, seeded.run.id));
  const key = opts.lines ? `runs/${seeded.run.id}/transcripts/1.jsonl` : null;
  if (key)
    await deps.store.put(
      key,
      Buffer.from(opts.lines!.map((l) => `${l}\n`).join('')),
    );
  const [task] = await deps.db
    .insert(tasks)
    .values({
      runId: seeded.run.id,
      seq: 1,
      engineTaskId: '1',
      runRepoId: seeded.runRepo.id,
      title: 'Add the cart',
      spec: 'A cart API.',
      provider: 'claude',
      state: 'merged',
      summary: 'Added the cart.',
      linesAdded: 12,
      linesDeleted: 2,
      diffFiles: [{ path: 'src/cart.ts', added: 12, deleted: 2 }],
      transcriptRef: key,
    })
    .returning();
  return {
    cookie,
    runId: toApiId('run', seeded.run.id),
    taskId: toApiId('task', task!.id),
  };
}

const get = (cookie: string, url: string) =>
  app.inject({ method: 'GET', url, headers: { cookie } });

describe('task routes', () => {
  it('returns a task’s detail and transcript to its owner', async () => {
    const lines = [
      JSON.stringify({ kind: 'agent', text: 'Reading the code.' }),
      JSON.stringify({ kind: 'tool', text: 'Edit src/cart.ts', added: 12 }),
      '{"kind":"shell","text":"$ npm t', // a torn last line
    ];
    const u = await setup({ lines });
    const res = await get(
      u.cookie,
      `/api/v1/runs/${u.runId}/tasks/${u.taskId}`,
    );
    expect(res.statusCode, res.body).toBe(200);
    expect(res.json().task).toMatchObject({
      id: u.taskId,
      seq: 1,
      title: 'Add the cart',
      state: 'merged',
      summary: 'Added the cart.',
      spec: 'A cart API.',
      attempt: 1,
      linesAdded: 12,
      linesDeleted: 2,
      diffFiles: [{ path: 'src/cart.ts', added: 12, deleted: 2 }],
      hasTranscript: true,
    });

    const tr = await get(
      u.cookie,
      `/api/v1/runs/${u.runId}/tasks/${u.taskId}/transcript`,
    );
    expect(tr.statusCode, tr.body).toBe(200);
    expect(tr.json().total).toBe(2);
  });

  it('reads a stored raw-JSON transcript as action steps', async () => {
    const u = await setup({ lines: fixture('claude-bash.jsonl') });
    const body = (
      await get(
        u.cookie,
        `/api/v1/runs/${u.runId}/tasks/${u.taskId}/transcript`,
      )
    ).json();
    const actions = body.steps.filter(
      (s: { kind: string }) => s.kind === 'action',
    );
    expect(actions).toHaveLength(2);
    for (const a of actions) expect(a.text).toMatch(/^Ran `/);
  });

  it('pages steps', async () => {
    const u = await setup({ lines: plain(250) });
    const url = `/api/v1/runs/${u.runId}/tasks/${u.taskId}/transcript`;
    const seqs = async (q: string) => {
      const b = (await get(u.cookie, url + q)).json();
      return {
        seqs: b.steps.map((s: { seq: number }) => s.seq),
        total: b.total,
      };
    };
    const range = (a: number, b: number) =>
      Array.from({ length: b - a + 1 }, (_, i) => a + i);
    expect(await seqs('')).toEqual({ seqs: range(150, 249), total: 250 });
    expect((await seqs('?before=150')).seqs).toEqual(range(50, 149));
    expect((await seqs('?from=245')).seqs).toEqual(range(245, 249));
    expect((await seqs('?limit=10&before=5')).seqs).toEqual(range(0, 4));
  });

  it('rejects an invalid query', async () => {
    const u = await setup({ lines: plain(3) });
    for (const q of ['limit=999', 'limit=0', 'before=-1', 'before=1&from=1']) {
      const res = await get(
        u.cookie,
        `/api/v1/runs/${u.runId}/tasks/${u.taskId}/transcript?${q}`,
      );
      expect(res.statusCode, q).toBe(400);
      expect(res.json().error).toMatchObject({
        code: 'invalid_query',
        message: 'The transcript query is invalid.',
      });
    }
  });

  it('returns an empty transcript before one is stored', async () => {
    const u = await setup();
    const res = await get(
      u.cookie,
      `/api/v1/runs/${u.runId}/tasks/${u.taskId}/transcript`,
    );
    expect(res.json()).toEqual({ steps: [], total: 0 });
    expect(
      (await get(u.cookie, `/api/v1/runs/${u.runId}/tasks/${u.taskId}`)).json()
        .task.hasTranscript,
    ).toBe(false);
  });

  it('caches parsed transcripts and re-parses an appended body', async () => {
    const lines = plain(5);
    const u = await setup({ lines });
    const url = `/api/v1/runs/${u.runId}/tasks/${u.taskId}/transcript`;
    await get(u.cookie, url);
    await get(u.cookie, url + '?limit=2');
    expect(parseSpy).toHaveBeenCalledTimes(1);
    const key = `runs/${fromApiId('run', u.runId)}/transcripts/1.jsonl`;
    await deps.store.put(key, Buffer.from(plain(7).join('\n') + '\n'));
    const body = (await get(u.cookie, url)).json();
    expect(parseSpy).toHaveBeenCalledTimes(2);
    expect(body.total).toBe(7);
  });

  it('downloads the raw log', async () => {
    const lines = [
      JSON.stringify({ kind: 'shell', text: '\u001b[31mred\u001b[0m' }),
      JSON.stringify({ kind: 'agent', text: 'done' }),
    ];
    const u = await setup({ lines });
    const res = await get(
      u.cookie,
      `/api/v1/runs/${u.runId}/tasks/${u.taskId}/transcript/raw`,
    );
    expect(res.statusCode).toBe(200);
    expect(res.headers['content-type']).toBe('text/plain; charset=utf-8');
    expect(res.headers['content-disposition']).toBe(
      'attachment; filename="task-1-transcript.log"',
    );
    expect(res.body).toBe('\u001b[31mred\u001b[0m\ndone\n');
  });

  it('answers 404 to a raw download without a transcript', async () => {
    const u = await setup();
    const res = await get(
      u.cookie,
      `/api/v1/runs/${u.runId}/tasks/${u.taskId}/transcript/raw`,
    );
    expect(res.statusCode).toBe(404);
    expect(res.json().error).toMatchObject({
      code: 'transcript_not_found',
      message: 'This task has no transcript yet.',
    });
  });

  it('answers 404 to another user and for an unknown task', async () => {
    const u = await setup({ lines: [] });
    const other = await signUpAndLogIn(app, deps);
    for (const path of [
      `/tasks/${u.taskId}`,
      `/tasks/${u.taskId}/transcript`,
      `/tasks/${u.taskId}/transcript/raw`,
    ]) {
      const res = await get(other.cookie, `/api/v1/runs/${u.runId}${path}`);
      expect(res.statusCode).toBe(404);
    }
    const unknown = await get(
      u.cookie,
      `/api/v1/runs/${u.runId}/tasks/${toApiId('task', '0190a3b4-0000-7000-8000-00000000ffff')}`,
    );
    expect(unknown.statusCode).toBe(404);
    expect(unknown.json().error).toMatchObject({
      code: 'task_not_found',
      message: "This task doesn't exist in this run.",
    });
    expect(
      (await get(u.cookie, `/api/v1/runs/${u.runId}/tasks/garbage`)).json()
        .error.code,
    ).toBe('task_not_found');
  });

  it('requires a signed-in user', async () => {
    const u = await setup();
    const res = await app.inject({
      method: 'GET',
      url: `/api/v1/runs/${u.runId}/tasks/${u.taskId}`,
    });
    expect(res.statusCode).toBe(401);
  });
});
