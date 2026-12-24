import { runs, tasks } from '@graph-execution-cloud/db';
import { toApiId } from '@graph-execution-cloud/shared';
import { eq } from 'drizzle-orm';
import type { FastifyInstance } from 'fastify';
import {
  createTestDeps,
  signUpAndLogIn,
  type TestDeps,
} from '../../../test/helpers.js';
import { seedRun } from '../../../test/runs.js';
import { buildApp } from '../../app.js';

vi.mock('@graph-execution-cloud/shared', async (orig) => ({
  ...(await orig<typeof import('@graph-execution-cloud/shared')>()),
  parseTranscript: vi.fn(() => {
    throw new Error('boom');
  }),
}));

let deps: TestDeps;
let app: FastifyInstance;

beforeAll(async () => {
  deps = await createTestDeps();
  app = await buildApp(deps);
  await app.ready();
});
afterAll(async () => {
  await app?.close();
  await deps?.close();
});

describe('transcript parse failure', () => {
  it('falls back to one raw step and logs', async () => {
    const { cookie, userId } = await signUpAndLogIn(app, deps);
    const seeded = await seedRun(deps);
    await deps.db
      .update(runs)
      .set({ userId, status: 'running' })
      .where(eq(runs.id, seeded.run.id));
    const key = `runs/${seeded.run.id}/transcripts/1.jsonl`;
    const lines = [
      { kind: 'agent', text: 'hello', source: 'Merge' },
      { kind: 'shell', text: 'x'.repeat(400) },
    ];
    await deps.store.put(
      key,
      Buffer.from(lines.map((l) => `${JSON.stringify(l)}\n`).join('')),
    );
    const [task] = await deps.db
      .insert(tasks)
      .values({
        runId: seeded.run.id,
        seq: 1,
        engineTaskId: '1',
        runRepoId: seeded.runRepo.id,
        title: 'T',
        spec: 's',
        provider: 'claude',
        state: 'merged',
        transcriptRef: key,
      })
      .returning();
    const runId = toApiId('run', seeded.run.id);
    const taskId = toApiId('task', task!.id);
    const errorLog = vi.spyOn(deps.logger, 'error');

    const res = await app.inject({
      method: 'GET',
      url: `/api/v1/runs/${runId}/tasks/${taskId}/transcript`,
      headers: { cookie },
    });
    expect(res.statusCode, res.body).toBe(200);
    expect(res.json()).toEqual({
      steps: [
        {
          seq: 0,
          kind: 'raw',
          source: 'Coder',
          text: "Couldn't read this transcript",
          status: 'error',
          children: [
            { seq: 0, kind: 'note', source: 'Merge', text: 'hello' },
            { seq: 1, kind: 'note', source: 'Coder', text: 'x'.repeat(300) },
          ],
        },
      ],
      total: 1,
    });
    expect(errorLog).toHaveBeenCalledWith(
      { runId, taskId, error: 'Error: boom' },
      'transcript parse failed',
    );
  });
});
