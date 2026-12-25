import { randomUUID } from 'node:crypto';
import {
  githubConnections,
  notifications,
  questionBlocks,
  questions,
  repos,
  runEvents,
  runnerCommands,
  runRepos,
  runs,
  sandboxes,
  withTx,
} from '@graph-execution-cloud/db';
import { fromApiId, toApiId } from '@graph-execution-cloud/shared';
import { and, asc, eq } from 'drizzle-orm';
import type { FastifyInstance } from 'fastify';
import {
  createApiKey,
  createTestDeps,
  mcpCall,
  signUpAndLogIn,
  TEST_START_TIME,
  type TestDeps,
} from '../../../test/helpers.js';
import { seedSandbox } from '../../../test/runs.js';
import { buildApp } from '../../app.js';
import { openQuestion } from './service.js';

let deps: TestDeps;
let app: FastifyInstance;
let n = 21_000;
let seq = 0;

beforeAll(async () => {
  deps = await createTestDeps();
  app = await buildApp(deps);
  await app.ready();
});
afterAll(async () => {
  await app?.close();
  await deps?.close();
});
afterEach(() => deps.clock.set(TEST_START_TIME));

/** A user with one repo and a running run with tasks a, b (depends on a) and c, and a sandbox. */
async function runningRun() {
  const id = ++n;
  const gh = {
    id,
    login: `octo-${id}`,
    token: `gho_questions_${id}_abcdefghij`,
  };
  deps.fakes.github.addUser(gh);
  const api = await deps.fakes.github.addRepo({
    owner: `acme-${id}`,
    name: 'api',
    access: { [gh.login]: 'push' },
  });
  const { cookie, userId } = await signUpAndLogIn(app, deps);
  const { key } = await createApiKey(app, cookie);
  const g = deps.crypto.encrypt(gh.token);
  await deps.db.insert(githubConnections).values({
    userId,
    githubUserId: gh.id,
    githubLogin: gh.login,
    ciphertext: g.ciphertext,
    encryptionKeyVersion: g.keyVersion,
    scopes: ['repo', 'read:org'],
  });
  await deps.db.insert(repos).values({
    userId,
    githubRepoId: api.id,
    fullName: api.fullName,
    isPrivate: true,
  });
  const res = await mcpCall(app, key, 'start_run', {
    prd: '# Questions\n',
    repos: [{ fullName: api.fullName }],
    accessMode: 'subscription',
  });
  expect(res.error).toBeUndefined();
  const apiId = res.result.structuredContent.run.id as string;
  const runId = fromApiId('run', apiId);
  const { token, sandbox } = await seedSandbox(deps, runId);
  await app.inject({
    method: 'POST',
    url: '/runner/v1/hello',
    headers: { authorization: `Bearer ${token}` },
    payload: { generation: 1 },
  });
  await deps.db
    .update(runs)
    .set({ status: 'planning' })
    .where(eq(runs.id, runId));
  const [runRepo] = await deps.db
    .select()
    .from(runRepos)
    .where(eq(runRepos.runId, runId));
  const t = (engineTaskId: string, dependsOn: string[] = []) => ({
    engineTaskId,
    runRepoId: runRepo!.id,
    title: `Task ${engineTaskId}`,
    spec: `Spec ${engineTaskId}`,
    dependsOn,
    sliceSeq: 1,
  });
  await send(token, [
    {
      type: 'tasks_planned',
      tasks: [t('a'), t('b', ['a']), t('c')],
      replaces: false,
      slices: [
        { seq: 1, title: 'All', summary: 'Everything.', parentSeq: null, repos: [runRepo!.id] },
      ],
    },
    { type: 'phase', phase: 'running' },
  ]);
  return { cookie, key, userId, apiId, runId, token, sandboxId: sandbox.id };
}

async function send(token: string, events: unknown[]) {
  const res = await app.inject({
    method: 'POST',
    url: '/runner/v1/events',
    headers: { authorization: `Bearer ${token}` },
    payload: { seq: ++seq, events },
  });
  expect(res.statusCode, res.body).toBe(200);
}

const opened = (over: Record<string, unknown> = {}) => ({
  type: 'question_opened' as const,
  questionId: randomUUID(),
  kind: 'clarify' as const,
  escalationId: null,
  parentQuestionId: null,
  prompt: 'Which database should the cache use?',
  reason: 'The spec names two.',
  evidence: [{ type: 'spec' as const, quote: 'Use Redis or Postgres' }],
  options: [
    { id: 'redis', label: 'Redis', detail: 'Fast', recommended: true },
    {
      id: 'pg',
      label: 'Postgres',
      detail: 'Already there',
      recommended: false,
    },
  ],
  recommendationReason: 'It is what the spec says first.',
  blocksEngineTaskIds: ['a', 'b'],
  ...over,
});

const qRow = async (id: string) =>
  (await deps.db.select().from(questions).where(eq(questions.id, id)))[0];
const commandsOf = (runId: string) =>
  deps.db
    .select()
    .from(runnerCommands)
    .where(eq(runnerCommands.runId, runId))
    .orderBy(asc(runnerCommands.createdAt));
const answer = (cookie: string, questionId: string, payload: unknown) =>
  app.inject({
    method: 'POST',
    url: `/api/v1/questions/${questionId}/answer`,
    headers: { cookie },
    payload: payload as object,
  });

describe('question_opened', () => {
  it('saves the question with its deadline and blocks, notifies once, and the run needs input', async () => {
    const r = await runningRun();
    const ev = opened();
    await send(r.token, [ev]);
    await send(r.token, [ev]); // repeated: nothing new

    const q = await qRow(ev.questionId);
    expect(q).toMatchObject({
      runId: r.runId,
      kind: 'clarify',
      status: 'open',
      prompt: ev.prompt,
    });
    expect(q!.expiresAt.getTime() - q!.createdAt.getTime()).toBe(24 * 3600_000);
    const blocks = await deps.db
      .select()
      .from(questionBlocks)
      .where(eq(questionBlocks.questionId, ev.questionId));
    expect(blocks).toHaveLength(2);
    const ntf = await deps.db
      .select()
      .from(notifications)
      .where(eq(notifications.questionId, ev.questionId));
    expect(ntf).toHaveLength(1);
    const qApi = toApiId('q', ev.questionId);
    expect(ntf[0]).toMatchObject({
      kind: 'input_needed',
      href: `/runs/${r.apiId}/questions/${qApi}`,
    });
    const events = await deps.db
      .select()
      .from(runEvents)
      .where(
        and(
          eq(runEvents.runId, r.runId),
          eq(runEvents.type, 'question.opened'),
        ),
      );
    expect(events).toHaveLength(1);

    const run = (
      await app.inject({
        method: 'GET',
        url: `/api/v1/runs/${r.apiId}`,
        headers: { cookie: r.cookie },
      })
    ).json().run;
    expect(run.needsInput).toBe(true);
    expect(run.firstOpenQuestionId).toBe(qApi);
    expect(run.openQuestionIds).toEqual([qApi]);
    expect(
      run.tasks
        .filter((t: { blocked: boolean }) => t.blocked)
        .map((t: { seq: number }) => t.seq),
    ).toEqual([1, 2]);

    const view = await app.inject({
      method: 'GET',
      url: `/api/v1/questions/${qApi}`,
      headers: { cookie: r.cookie },
    });
    expect(view.statusCode, view.body).toBe(200);
    expect(view.json()).toMatchObject({
      question: {
        id: qApi,
        runId: r.apiId,
        status: 'open',
        blocksTaskSeqs: [1, 2],
        answer: null,
        followUpId: null,
        url: `http://app.test/runs/${r.apiId}/questions/${qApi}`,
      },
      run: { id: r.apiId, status: 'running' },
      openQuestionIds: [qApi],
    });

    const list = await app.inject({
      method: 'GET',
      url: `/api/v1/runs/${r.apiId}/questions?status=open`,
      headers: { cookie: r.cookie },
    });
    expect(list.json().questions.map((x: { id: string }) => x.id)).toEqual([
      qApi,
    ]);

    const status = await mcpCall(app, r.key, 'get_run_status', {
      runId: r.apiId,
    });
    const s = status.result.structuredContent.run;
    expect(s.openQuestions).toHaveLength(1);
    expect(s.openQuestions[0].options.map((o: { id: string }) => o.id)).toEqual(
      ['redis', 'pg'],
    );
    expect(s.message).toContain(
      '1 question needs an answer. Answer with answer_questions',
    );
  });

  it('skips a question with three recommended options, and a second follow-up for one parent', async () => {
    const r = await runningRun();
    const [run] = await deps.db.select().from(runs).where(eq(runs.id, r.runId));
    const bad = opened({
      options: [
        { id: 'a', label: 'A', detail: '', recommended: true },
        { id: 'b', label: 'B', detail: '', recommended: true },
        { id: 'c', label: 'C', detail: '', recommended: true },
      ],
    });
    expect(
      await withTx(deps.db, (tx) => openQuestion(tx, deps, run!, bad as never)),
    ).toBe(false);
    expect(await qRow(bad.questionId)).toBeUndefined();

    const parent = opened();
    await send(r.token, [parent]);
    const first = opened({
      kind: 'follow_up',
      parentQuestionId: parent.questionId,
      blocksEngineTaskIds: [],
    });
    const second = opened({
      kind: 'follow_up',
      parentQuestionId: parent.questionId,
      blocksEngineTaskIds: [],
    });
    await send(r.token, [first, second]);
    expect(await qRow(first.questionId)).toMatchObject({
      parentQuestionId: parent.questionId,
      kind: 'follow_up',
    });
    expect(await qRow(second.questionId)).toBeUndefined();

    const view = await app.inject({
      method: 'GET',
      url: `/api/v1/questions/${toApiId('q', parent.questionId)}`,
      headers: { cookie: r.cookie },
    });
    expect(view.json().question.followUpId).toBe(
      toApiId('q', first.questionId),
    );
  });
});

describe('answering', () => {
  it('answers by option on the web: one answers command, answered via web, then question_not_open', async () => {
    const r = await runningRun();
    const ev = opened();
    await send(r.token, [ev]);
    const qApi = toApiId('q', ev.questionId);

    const res = await answer(r.cookie, qApi, { optionId: 'pg' });
    expect(res.statusCode, res.body).toBe(200);
    expect(res.json().question).toMatchObject({
      status: 'answered',
      answer: { optionId: 'pg', text: null, via: 'web' },
    });
    expect(await qRow(ev.questionId)).toMatchObject({
      status: 'answered',
      answeredVia: 'web',
      answerOptionId: 'pg',
    });

    const cmds = await commandsOf(r.runId);
    expect(cmds.map((c) => [c.type, c.payload])).toEqual([
      [
        'answers',
        {
          answers: [
            {
              questionId: ev.questionId,
              optionId: 'pg',
              text: null,
              expired: false,
            },
          ],
        },
      ],
    ]);

    const again = await answer(r.cookie, qApi, { optionId: 'redis' });
    expect(again.statusCode).toBe(409);
    expect(again.json().error).toMatchObject({
      code: 'question_not_open',
      message: 'This question was already answered.',
    });

    const run = (
      await app.inject({
        method: 'GET',
        url: `/api/v1/runs/${r.apiId}`,
        headers: { cookie: r.cookie },
      })
    ).json().run;
    expect(run.needsInput).toBe(false);
  });

  it('answers through MCP with option and text, marked as via agent', async () => {
    const r = await runningRun();
    const a = opened();
    const b = opened({ blocksEngineTaskIds: [] });
    await send(r.token, [a, b]);
    const res = await mcpCall(app, r.key, 'answer_questions', {
      runId: r.apiId,
      answers: [
        {
          questionId: toApiId('q', a.questionId),
          optionId: 'redis',
          text: 'With a 5 min TTL',
        },
        { questionId: toApiId('q', b.questionId), text: 'Neither, use memory' },
      ],
    });
    expect(res.error).toBeUndefined();
    expect(
      res.result.structuredContent.answered.map(
        (q: { answer: unknown }) => q.answer,
      ),
    ).toEqual([
      expect.objectContaining({
        optionId: 'redis',
        text: 'With a 5 min TTL',
        via: 'agent',
      }),
      expect.objectContaining({
        optionId: null,
        text: 'Neither, use memory',
        via: 'agent',
      }),
    ]);
    const cmds = await commandsOf(r.runId);
    expect(cmds).toHaveLength(1);
    expect((cmds[0]!.payload as { answers: unknown[] }).answers).toHaveLength(
      2,
    );
  });

  it('refuses an expired question, a bad option, an empty answer and another user, and a failed batch saves nothing', async () => {
    const r = await runningRun();
    const a = opened();
    const b = opened({ blocksEngineTaskIds: [] });
    await send(r.token, [a, b]);
    const qa = toApiId('q', a.questionId);

    const bad = await answer(r.cookie, qa, { optionId: 'nope' });
    expect(bad.statusCode).toBe(400);
    expect(bad.json().error).toMatchObject({
      code: 'invalid_option',
      message: 'Option "nope" isn\'t one of this question\'s options.',
    });

    const empty = await answer(r.cookie, qa, { text: '   ' });
    expect(empty.statusCode).toBe(400);
    expect(empty.json().error).toMatchObject({
      code: 'empty_answer',
      message: 'Choose an option or write an answer.',
    });

    const other = await signUpAndLogIn(app, deps);
    const foreign = await answer(other.cookie, qa, { optionId: 'redis' });
    expect(foreign.statusCode).toBe(404);
    expect(foreign.json().error.code).toBe('question_not_found');
    const foreignView = await app.inject({
      method: 'GET',
      url: `/api/v1/questions/${qa}`,
      headers: { cookie: other.cookie },
    });
    expect(foreignView.statusCode).toBe(404);

    const batch = await mcpCall(app, r.key, 'answer_questions', {
      runId: r.apiId,
      answers: [
        { questionId: qa, optionId: 'redis' },
        { questionId: toApiId('q', b.questionId), optionId: 'bogus' },
      ],
    });
    expect(batch.error?.code).toBe('invalid_option');
    expect(await qRow(a.questionId)).toMatchObject({ status: 'open' });
    expect(await commandsOf(r.runId)).toHaveLength(0);

    deps.clock.advance(24 * 3600_000 + 1000);
    const late = await answer(r.cookie, qa, { optionId: 'redis' });
    expect(late.statusCode).toBe(409);
    expect(late.json().error.code).toBe('question_expired');
    expect(late.json().error.message).toMatch(
      /^The time to answer this question ran out at .+\.$/,
    );
  });

  it('turns an approval answer into an approval command and resumes a paused sandbox', async () => {
    const r = await runningRun();
    const ev = opened({
      kind: 'approval',
      options: [
        { id: 'approve', label: 'Approve', detail: '', recommended: true },
        {
          id: 'feedback',
          label: 'Send feedback',
          detail: '',
          recommended: false,
        },
      ],
      blocksEngineTaskIds: [],
    });
    await send(r.token, [ev]);
    await deps.db
      .update(sandboxes)
      .set({ status: 'paused' })
      .where(eq(sandboxes.id, r.sandboxId));

    const res = await answer(r.cookie, toApiId('q', ev.questionId), {
      optionId: 'approve',
    });
    expect(res.statusCode, res.body).toBe(200);
    const cmds = await commandsOf(r.runId);
    expect(cmds.map((c) => [c.type, c.payload])).toEqual([
      [
        'approval',
        {
          questionId: ev.questionId,
          approved: true,
          feedback: null,
          expired: false,
        },
      ],
    ]);
    const { rows } = await deps.pool.query(
      `select j.payload from graphile_worker._private_jobs j
       join graphile_worker._private_tasks t on t.id = j.task_id where t.identifier = 'resume_sandbox' and j.key = $1`,
      [`resume_sandbox:${r.runId}`],
    );
    expect(rows.map((x) => x.payload)).toEqual([{ runId: r.runId }]);
  });
});
