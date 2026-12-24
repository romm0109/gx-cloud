import {
  agentCalls,
  runMerges,
  taskAttempts,
  decisions,
  notifications,
  questions,
  runEvents,
  runnerCommands,
  runRepos,
  runs,
  tasks,
  usageLedger,
} from '@graph-execution-cloud/db';
import { eq } from 'drizzle-orm';
import type { Deps } from '../src/deps.js';
import type { FsObjectStore } from '../src/providers/store/index.js';
import { seedRun, seedSandbox } from './runs.js';

/**
 * A run with everything a run can own: a PR link, a task with a transcript, a question, a
 * decision, an event, a runner command, a sandbox, a notification, a ledger charge, and
 * objects in the store under `runs/<id>/`.
 */
export async function seedFullRun(
  deps: Deps & { store: FsObjectStore },
  opts: {
    status?: (typeof runs.$inferInsert)['status'];
    endedAt?: Date | null;
  } = {},
) {
  const seeded = await seedRun(deps, { status: opts.status ?? 'done' });
  const runId = seeded.run.id;
  await deps.db
    .update(runs)
    .set({
      endedAt: opts.endedAt ?? null,
      checkpointRef: `runs/${runId}/checkpoint.tar.gz`,
      endReason: null,
    })
    .where(eq(runs.id, runId));
  await deps.db
    .update(runRepos)
    .set({
      prNumber: 7,
      prUrl: `https://github.com/${seeded.repo.fullName}/pull/7`,
      prState: 'ready',
    })
    .where(eq(runRepos.id, seeded.runRepo.id));
  const [task] = await deps.db
    .insert(tasks)
    .values({
      runId,
      runRepoId: seeded.runRepo.id,
      seq: 1,
      engineTaskId: 't1',
      title: 'Task 1',
      spec: 's',
      provider: 'anthropic',
      state: 'merged',
      transcriptRef: `runs/${runId}/transcripts/t1.jsonl`,
    })
    .returning();
  const [question] = await deps.db
    .insert(questions)
    .values({
      runId,
      kind: 'clarify',
      prompt: 'Which one?',
      reason: 'r',
      options: [
        { id: 'a', label: 'A' },
        { id: 'b', label: 'B' },
      ],
      recommendationReason: 'r',
      status: 'answered',
      expiresAt: deps.clock.now(),
    })
    .returning();
  await deps.db.insert(decisions).values({
    runId,
    questionId: question!.id,
    decidedBy: 'user',
    action: 'continue_as_planned',
    summary: 's',
    reasoning: 'r',
  });
  await deps.db.insert(runEvents).values({
    runId,
    taskId: task!.id,
    type: 'task.state',
    data: { to: 'merged' },
  });
  // The run metrics (docs/prd/eval-metrics.md).
  await deps.db.insert(agentCalls).values({
    runId,
    taskId: task!.id,
    callKey: 'engine:1',
    role: 'task',
    source: 'engine',
    provider: 'claude',
    outputTokens: 10,
    finishedAt: deps.clock.now(),
  });
  await deps.db.insert(runMerges).values({
    runId,
    taskId: task!.id,
    mergeKey: 'engine:r:t1',
    kind: 'task_into_integration',
    conflicted: true,
    conflictedFiles: ['src/a.ts'],
    outcome: 'resolved',
  });
  await deps.db
    .insert(taskAttempts)
    .values({ runId, taskId: task!.id, attempt: 1, outcome: 'merged' });
  await deps.db.insert(runnerCommands).values({ runId, type: 'shutdown' });
  await seedSandbox(deps, runId, { status: 'destroyed' });
  await deps.db.insert(notifications).values({
    userId: seeded.user.id,
    runId,
    kind: 'pr_ready',
    dedupeKey: `pr_ready:${runId}`,
    text: 'ready',
    href: '/runs/x',
    inDashboard: true,
  });
  await deps.db.insert(usageLedger).values({
    userId: seeded.user.id,
    runId,
    entry: 'charge',
    amount: 1,
    day: '2026-11-19',
  });
  await deps.store.put(
    `runs/${runId}/transcripts/t1.jsonl`,
    Buffer.from('{}\n'),
  );
  await deps.store.put(`runs/${runId}/checkpoint.tar.gz`, Buffer.from('tar'));
  return { ...seeded, task: task!, question: question! };
}

/** The keys under `runs/<runId>/` in the test store. */
export async function storedKeys(
  store: FsObjectStore,
  runId: string,
): Promise<string[]> {
  const keys = [
    `runs/${runId}/transcripts/t1.jsonl`,
    `runs/${runId}/checkpoint.tar.gz`,
  ];
  const found: string[] = [];
  for (const k of keys) if (await store.get(k)) found.push(k);
  return found;
}
