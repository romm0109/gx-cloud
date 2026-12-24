import { EventEmitter } from 'node:events';
import { run, type WorkerEvents } from 'graphile-worker';
import type { Deps } from '../deps.js';
import { startDeadlineLoop } from '../modules/deadlines/service.js';
import { CRONTAB } from './crontab.js';
import { freeDeadWorkerLocks, registerWorkers } from './instances.js';
import { graphileLogger } from './logger.js';
import { buildTaskList } from './task-list.js';

export async function startWorker(
  deps: Deps,
): Promise<{ stop(): Promise<void> }> {
  // A killed worker process leaves its jobs locked: free them on boot (no boot grace for this).
  await freeDeadWorkerLocks(deps);
  // This process's Graphile ids (the pool's, and each worker's, including replacements).
  const workerIds = new Set<string>();
  const events: WorkerEvents = new EventEmitter();
  events.on('pool:create', ({ workerPool }) => workerIds.add(workerPool.id));
  events.on('worker:create', ({ worker }) => workerIds.add(worker.workerId));
  const runner = await run({
    pgPool: deps.pool,
    taskList: buildTaskList(deps),
    crontab: CRONTAB.join('\n'),
    concurrency: 10,
    noHandleSignals: true,
    logger: graphileLogger(deps.logger),
    events,
  });
  const instances = await registerWorkers(deps, workerIds);
  const deadlines = startDeadlineLoop(deps);
  deps.logger.info('worker started');
  return {
    async stop() {
      await deadlines.stop();
      await runner.stop();
      await instances.stop();
    },
  };
}
