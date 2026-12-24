import {
  SetupSpec,
  type RunnerConfig,
} from '@graph-execution-cloud/contracts';
import { repos, runRepos, runs, slices, tasks } from '@graph-execution-cloud/db';
import { toApiId } from '@graph-execution-cloud/shared';
import { and, asc, eq } from 'drizzle-orm';
import type { Deps } from '../deps.js';
import { getRepoSecrets, getSavedSetup } from '../modules/repos/service.js';
import { buildDemoConfig } from './demo-config.js';
import { buildSliceConfig } from './slice-config.js';
import { gatewayUrls } from '../modules/sandboxes/jobs.js';
import type { RunRow, SandboxRow } from '../modules/sandboxes/service.js';
import { isRelayHost } from '../modules/sandboxes/slice-mode.js';
import type { PlanLimits } from '../modules/usage/limits.js';

/** One hour, for the checkpoint download URL. */
const CHECKPOINT_URL_TTL_SECONDS = 3600;

/**
 * The runner's configuration, answered by `POST /runner/v1/hello`. It holds the decrypted
 * test secrets: it appears only in that response body and must never be logged.
 */
export async function buildRunnerConfig(
  deps: Pick<Deps, 'db' | 'config' | 'store' | 'crypto' | 'github' | 'logger'>,
  run: RunRow,
  sandbox: SandboxRow,
): Promise<RunnerConfig> {
  // Read fresh: the user may have cancelled since the caller loaded the run.
  const [{ cancelRequestedAt, aiResetsAt } = { cancelRequestedAt: null, aiResetsAt: null }] =
    await deps.db
      .select({ cancelRequestedAt: runs.cancelRequestedAt, aiResetsAt: runs.aiResetsAt })
    .from(runs)
    .where(eq(runs.id, run.id));
  const rows = await deps.db
    .select({ runRepo: runRepos, allowedHosts: repos.allowedHosts })
    .from(runRepos)
    .leftJoin(repos, eq(repos.id, runRepos.repoId))
    .where(eq(runRepos.runId, run.id))
    .orderBy(asc(runRepos.position));

  const repoConfigs = await Promise.all(
    rows.map(async ({ runRepo, allowedHosts }) => {
      const repoId = runRepo.repoId;
      const [secrets, saved] = repoId
        ? await Promise.all([
            getRepoSecrets(deps.db, repoId, deps.crypto),
            getSavedSetup(deps.db, repoId),
          ])
        : [{}, null];
      const parsed = saved ? SetupSpec.safeParse(saved.spec) : null;
      return {
        runRepoId: runRepo.id,
        fullName: runRepo.fullName,
        baseBranch: runRepo.baseBranch,
        baseSha: runRepo.baseSha,
        headBranch: runRepo.headBranch,
        savedSetup: parsed?.success ? parsed.data : null,
        baselineFailures: runRepo.baselineFailures,
        setupSource: runRepo.setupSource,
        secrets,
        allowedHosts: allowedHosts ?? [],
        reviewers: runRepo.reviewers ?? null,
      };
    }),
  );

  // A slice sandbox restores its slice's checkpoint, the main one the run's.
  const [sliceRow] =
    sandbox.job === 'slice' && sandbox.sliceId
      ? await deps.db
          .select({ ref: slices.checkpointRef })
          .from(slices)
          .where(eq(slices.id, sandbox.sliceId))
          .limit(1)
      : [];
  const checkpointRef =
    sandbox.job === 'slice' ? (sliceRow?.ref ?? null) : run.checkpointRef;
  // A demo sandbox starts from its slice's bundles: it restores nothing.
  const restore =
    sandbox.job !== 'demo' && sandbox.generation > 1 && checkpointRef
      ? {
          checkpointUrl: await deps.store.presignGet(
            checkpointRef,
            CHECKPOINT_URL_TTL_SECONDS,
          ),
          mergedEngineTaskIds: (
            await deps.db
              .select({ id: tasks.engineTaskId })
              .from(tasks)
              .where(
                and(
                  eq(tasks.runId, run.id),
                  eq(tasks.state, 'merged'),
                  sandbox.job === 'slice' && sandbox.sliceId
                    ? eq(tasks.sliceId, sandbox.sliceId)
                    : undefined,
                ),
              )
              .orderBy(asc(tasks.seq))
          ).map((t) => t.id),
        }
      : null;
  if (restore)
    deps.logger.info(
      {
        runId: run.id,
        sandboxId: sandbox.id,
        sliceId: sandbox.sliceId,
        generation: sandbox.generation,
        job: sandbox.job,
        checkpointRef,
        mergedTasks: restore.mergedEngineTaskIds.length,
      },
      'checkpoint restore requested',
    );

  const limits = run.limits as Partial<PlanLimits>;
  const g = gatewayUrls(deps.config);
  const slice =
    sandbox.job === 'slice' ? await buildSliceConfig(deps, run, sandbox) : undefined;
  const demo =
    sandbox.job === 'demo' ? await buildDemoConfig(deps, run, sandbox) : undefined;
  return {
    job: sandbox.job,
    ...(slice ? { slice } : {}),
    ...(demo ? { demo } : {}),
    runId: toApiId('run', run.id),
    generation: sandbox.generation,
    title: run.title,
    prd: run.prdText ?? '',
    prdPath: run.prdPath,
    accessMode: run.accessMode,
    autonomy: run.autonomy,
    taskApproval: run.taskApproval,
    slicePrs: run.slicePrs,
    prSize: run.prSize,
    provider: run.provider,
    strongModel: run.strongModel,
    lightModel: run.lightModel,
    limits: {
      agentsAtOnce: limits.agentsAtOnce ?? 1,
      answerWindowMs: limits.answerWindowMs ?? 0,
    },
    repos: repoConfigs,
    restore,
    // The runtime versions an earlier sandbox of this run downloaded: this run's key only.
    toolchainUrl: run.toolchainRef
      ? await deps.store.presignGet(run.toolchainRef, CHECKPOINT_URL_TTL_SECONDS)
      : null,
    ...(cancelRequestedAt ? { cancelRequested: true } : {}),
    gateway: {
      // Only the run's own provider's route, and only in API key mode.
      // A Claude subscription run's slice and demo sandboxes reach Claude through the relay (R6).
      anthropicBaseUrl:
        run.provider === 'claude' &&
        (run.accessMode === 'api_key' || sandbox.job !== 'main')
          ? g.anthropicBaseUrl
          : null,
      openaiBaseUrl:
        run.provider === 'codex' && run.accessMode === 'api_key'
          ? g.openaiBaseUrl
          : null,
      gitBaseUrl: g.gitBaseUrl,
      proxyUrl: g.proxyUrl,
    },
    relay: isRelayHost(run, sandbox)
      ? { upstreamUrl: deps.config.ANTHROPIC_API_URL.replace(/\/+$/, '') }
      : null,
    aiResetsAt: aiResetsAt?.toISOString() ?? null,
  };
}
