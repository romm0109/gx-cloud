import { ENDED_RUN_STATUSES } from '@graph-execution-cloud/contracts';
import type {
  CancelRunResponse,
  GetRunResponse,
  GetTaskResponse,
  TranscriptStep,
  TranscriptStepsResponse,
  ListRunsResponse,
  ResumeRunBody,
  RunDetail,
  RunsFilter,
  RunSummary,
  SubmitSignInCodeBody,
  SubmitSignInCodeResponse,
  TaskView,
} from '@graph-execution-cloud/contracts';
import {
  useInfiniteQuery,
  useMutation,
  useQuery,
  useQueryClient,
  type InfiniteData,
} from '@tanstack/react-query';
import { useEffect, useMemo } from 'react';
import type { Run, Task } from '../data/types';
import { apiFetch, apiUrl, type ApiError } from './client';

export const RUNS_KEY = ['runs'] as const;

/** The user's runs, newest first. Refetched every 10 s while the page is open. */
export function useRuns(
  filter: RunsFilter = 'all',
  { enabled = true }: { enabled?: boolean } = {},
) {
  return useQuery<ListRunsResponse, ApiError>({
    enabled,
    queryKey: [...RUNS_KEY, 'list', filter],
    queryFn: () =>
      apiFetch<ListRunsResponse>(
        `/api/v1/runs?filter=${encodeURIComponent(filter)}`,
      ),
    refetchInterval: 10_000,
  });
}

const runQuery = (runId: string | undefined) => ({
  queryKey: [...RUNS_KEY, 'detail', runId],
  queryFn: () =>
    apiFetch<GetRunResponse>(`/api/v1/runs/${encodeURIComponent(runId!)}`),
});

export function useRun(runId: string | undefined) {
  return useQuery<GetRunResponse, ApiError>({
    ...runQuery(runId),
    enabled: Boolean(runId),
  });
}

/**
 * Loads a run the pointer has reached in the list, so its page opens complete. The title's move from
 * the list to the page needs that too: the browser drops it when a loading page is replaced under it.
 */
export function usePrefetchRun() {
  const queryClient = useQueryClient();
  return (runId: string) =>
    void queryClient.prefetchQuery({ ...runQuery(runId), staleTime: 10_000 });
}

/** The run's title from a list already fetched, for the moment before the run itself loads. */
export function useKnownRunTitle(runId: string | undefined) {
  const queryClient = useQueryClient();
  for (const [, data] of queryClient.getQueriesData<ListRunsResponse>({
    queryKey: [...RUNS_KEY, 'list'],
  })) {
    const run = data?.runs?.find((r) => r.id === runId);
    if (run) return run.title;
  }
  return undefined;
}

/** Cancels the run (`POST /api/v1/runs/:runId/cancel`), then refetches the runs and the usage. */
export function useCancelRun(runId: string | undefined) {
  const queryClient = useQueryClient();
  return useMutation<CancelRunResponse, ApiError, void>({
    mutationFn: () =>
      apiFetch<CancelRunResponse>(
        `/api/v1/runs/${encodeURIComponent(runId!)}/cancel`,
        { method: 'POST' },
      ),
    onSuccess: (res) => {
      queryClient.setQueryData<GetRunResponse>([...RUNS_KEY, 'detail', runId], {
        run: res.run,
      });
      void queryClient.invalidateQueries({ queryKey: RUNS_KEY });
      void queryClient.invalidateQueries({
        queryKey: [...RUNS_KEY, 'detail', runId],
      });
      void queryClient.invalidateQueries({ queryKey: ['usage'] });
    },
  });
}

/** Resumes a cancelled run (`POST /api/v1/runs/:runId/resume`), then refetches it. */
export function useResumeRun(runId: string | undefined) {
  const queryClient = useQueryClient();
  return useMutation<CancelRunResponse, ApiError, ResumeRunBody | void>({
    // `acceptLowHours: true` after a `low_hours` refusal; refused like a start otherwise.
    mutationFn: (body) =>
      apiFetch<CancelRunResponse>(
        `/api/v1/runs/${encodeURIComponent(runId!)}/resume`,
        body ? { method: 'POST', json: body } : { method: 'POST' },
      ),
    onSuccess: (res) => {
      queryClient.setQueryData<GetRunResponse>([...RUNS_KEY, 'detail', runId], {
        run: res.run,
      });
      void queryClient.invalidateQueries({ queryKey: RUNS_KEY });
    },
  });
}

/**
 * **Try again** on a run held because we lost access to a repo (`POST /api/v1/runs/:runId/retry-github`):
 * publishing goes on once access is back; still lost, it fails with `409 repo_access_lost`.
 */
export function useRetryGitHub(runId: string | undefined) {
  const queryClient = useQueryClient();
  return useMutation<CancelRunResponse, ApiError, void>({
    mutationFn: () =>
      apiFetch<CancelRunResponse>(
        `/api/v1/runs/${encodeURIComponent(runId!)}/retry-github`,
        { method: 'POST' },
      ),
    onSuccess: (res) => {
      queryClient.setQueryData<GetRunResponse>([...RUNS_KEY, 'detail', runId], {
        run: res.run,
      });
      void queryClient.invalidateQueries({ queryKey: RUNS_KEY });
    },
  });
}

/**
 * Sends the code from the Claude sign-in page (`POST /api/v1/runs/:runId/sign-in-code`) and
 * waits for the run to accept it, then refetches the run.
 */
export function useSubmitSignInCode(runId: string | undefined) {
  const queryClient = useQueryClient();
  return useMutation<SubmitSignInCodeResponse, ApiError, string>({
    mutationFn: (code) =>
      apiFetch<SubmitSignInCodeResponse>(
        `/api/v1/runs/${encodeURIComponent(runId!)}/sign-in-code`,
        {
          method: 'POST',
          json: { code } satisfies SubmitSignInCodeBody,
        },
      ),
    onSettled: () => {
      void queryClient.invalidateQueries({
        queryKey: [...RUNS_KEY, 'detail', runId],
      });
    },
  });
}

/** Deletes an ended run and its history (`DELETE /api/v1/runs/:runId`), then refetches the runs. */
export function useDeleteRun(runId: string | undefined) {
  const queryClient = useQueryClient();
  return useMutation<void, ApiError, void>({
    mutationFn: () =>
      apiFetch<void>(`/api/v1/runs/${encodeURIComponent(runId!)}`, {
        method: 'DELETE',
      }),
    onSuccess: () => {
      queryClient.removeQueries({ queryKey: [...RUNS_KEY, 'detail', runId] });
      void queryClient.invalidateQueries({ queryKey: RUNS_KEY });
    },
  });
}

/**
 * One task's detail (spec, change stats per file). Its key sits under the run's, so the
 * run's live stream refetches it too.
 */
export function useTaskDetail(
  runId: string | undefined,
  apiTaskId: string | undefined,
) {
  return useQuery<GetTaskResponse, ApiError>({
    queryKey: [...RUNS_KEY, 'detail', runId, 'task', apiTaskId],
    queryFn: () =>
      apiFetch<GetTaskResponse>(
        `/api/v1/runs/${encodeURIComponent(runId!)}/tasks/${encodeURIComponent(apiTaskId!)}`,
      ),
    enabled: Boolean(runId && apiTaskId),
  });
}

type TranscriptData = InfiniteData<TranscriptStepsResponse, number | undefined>;

/** How often a live task's transcript is polled for new steps (ms). */
export const TRANSCRIPT_POLL_MS = 5000;

// Not under RUNS_KEY: invalidating the runs would refetch only the oldest loaded page and drop the rest.
const transcriptKey = (runId?: string, apiTaskId?: string) =>
  ['transcript', runId, apiTaskId] as const;

const transcriptPath = (runId: string, apiTaskId: string) =>
  `/api/v1/runs/${encodeURIComponent(runId)}/tasks/${encodeURIComponent(apiTaskId)}/transcript`;

/** Replaces held steps with the same seq and appends new ones to the last page. */
function mergeSteps(
  data: TranscriptData,
  incoming: TranscriptStep[],
  total: number,
): TranscriptData {
  if (!data.pages.length) return data;
  const pages = data.pages.map((p) => ({ ...p, steps: [...p.steps] }));
  const where = new Map<number, [number, number]>();
  pages.forEach((p, pi) =>
    p.steps.forEach((x, si) => where.set(x.seq, [pi, si])),
  );
  const last = pages[pages.length - 1]!;
  for (const step of incoming) {
    const at = where.get(step.seq);
    if (at) pages[at[0]]!.steps[at[1]] = step;
    else {
      where.set(step.seq, [pages.length - 1, last.steps.length]);
      last.steps.push(step);
    }
  }
  last.total = total;
  return { ...data, pages };
}

/**
 * A task's readable transcript: the last page first, earlier pages on demand
 * (`fetchEarlier`), and, while `live`, a poll every 5 s for steps from the highest seq held.
 */
export function useTranscriptSteps(
  runId: string | undefined,
  apiTaskId: string | undefined,
  { enabled = true, live = false }: { enabled?: boolean; live?: boolean } = {},
) {
  const queryClient = useQueryClient();
  const active = enabled && Boolean(runId && apiTaskId);
  const key = transcriptKey(runId, apiTaskId);
  const query = useInfiniteQuery<
    TranscriptStepsResponse,
    ApiError,
    TranscriptData,
    readonly unknown[],
    number | undefined
  >({
    queryKey: key,
    queryFn: ({ pageParam }) =>
      apiFetch<TranscriptStepsResponse>(
        `${transcriptPath(runId!, apiTaskId!)}${pageParam === undefined ? '' : `?before=${pageParam}`}`,
      ),
    initialPageParam: undefined,
    getNextPageParam: () => undefined,
    getPreviousPageParam: (first) => {
      const seq = first.steps[0]?.seq;
      return seq !== undefined && seq > 0 ? seq : undefined;
    },
    enabled: active,
    refetchOnWindowFocus: false,
    // Only the poll updates the pages; a refetch would re-ask page 0 as "the last 100".
    staleTime: Infinity,
    refetchOnMount: false,
  });

  const loaded = query.data !== undefined;
  useEffect(() => {
    if (!active || !live || !loaded) return;
    let inFlight = false;
    const timer = setInterval(async () => {
      if (inFlight) return;
      const held = queryClient.getQueryData<TranscriptData>(key);
      if (!held) return;
      let highest = 0;
      for (const p of held.pages)
        for (const x of p.steps) highest = Math.max(highest, x.seq);
      inFlight = true;
      try {
        const res = await apiFetch<TranscriptStepsResponse>(
          `${transcriptPath(runId!, apiTaskId!)}?from=${highest}`,
        );
        queryClient.setQueryData<TranscriptData>(key, (cur) =>
          cur ? mergeSteps(cur, res.steps, res.total) : cur,
        );
      } catch {
        // The next tick tries again.
      } finally {
        inFlight = false;
      }
    }, TRANSCRIPT_POLL_MS);
    return () => clearInterval(timer);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [active, live, loaded, runId, apiTaskId, queryClient]);

  const pages = query.data?.pages;
  const steps = useMemo(
    () => (pages ?? []).flatMap((p) => p.steps).sort((a, b) => a.seq - b.seq),
    [pages],
  );
  return {
    steps,
    total: pages?.[pages.length - 1]?.total ?? 0,
    hasEarlier: query.hasPreviousPage,
    fetchEarlier: () => void query.fetchPreviousPage(),
    isFetchingEarlier: query.isFetchingPreviousPage,
    isPending: query.isPending,
    isError: query.isError,
  };
}

/** Refetches of the run caused by the stream happen at most once per this many ms. */
export const STREAM_REFETCH_THROTTLE_MS = 500;

/**
 * Live updates for a run from `GET /api/v1/runs/:runId/stream` (server-sent events). The
 * `snapshot` replaces the cached run; each `run_event` or `refresh` refetches it (at most
 * twice a second) and the runs list; `end` closes the stream. `EventSource` reconnects by
 * itself and resumes with `Last-Event-ID`. A run that ended has no stream; once it is active
 * again (resumed), a new stream opens: the old one ended with the run.
 */
export function useRunStream(runId: string | undefined, enabled: boolean) {
  const queryClient = useQueryClient();
  const { data } = useRun(enabled ? runId : undefined);
  // Unknown until loaded: stream. Ended: the server ends the stream, so none is kept open.
  const ended = data ? isEnded(data.run.status) : false;
  useEffect(() => {
    if (!enabled || !runId || ended || typeof EventSource === 'undefined') return;
    const detailKey = [...RUNS_KEY, 'detail', runId];
    let source: EventSource | null = null;
    let timer: ReturnType<typeof setTimeout> | null = null;

    const refetch = () => {
      void queryClient.invalidateQueries({ queryKey: detailKey });
      void queryClient.invalidateQueries({ queryKey: [...RUNS_KEY, 'list'] });
      void queryClient.invalidateQueries({
        queryKey: ['questions', 'run', runId],
      });
    };
    const scheduleRefetch = () => {
      if (timer) return;
      timer = setTimeout(() => {
        timer = null;
        refetch();
      }, STREAM_REFETCH_THROTTLE_MS);
    };
    const stop = () => {
      source?.close();
      source = null;
      if (timer) clearTimeout(timer);
      timer = null;
    };

    const open = () => {
      const es = new EventSource(
        apiUrl(`/api/v1/runs/${encodeURIComponent(runId)}/stream`),
        { withCredentials: true },
      );
      source = es;
      es.addEventListener('snapshot', (e) => {
        try {
          const { run } = JSON.parse(
            (e as MessageEvent<string>).data,
          ) as GetRunResponse;
          queryClient.setQueryData<GetRunResponse>(detailKey, { run });
        } catch {
          scheduleRefetch();
        }
      });
      es.addEventListener('run_event', scheduleRefetch);
      es.addEventListener('refresh', scheduleRefetch);
      es.addEventListener('end', () => {
        stop();
        refetch();
      });
    };

    open();

    return () => {
      stop();
    };
  }, [queryClient, runId, enabled, ended]);
}

const isEnded = (status: string) =>
  (ENDED_RUN_STATUSES as readonly string[]).includes(status);

const pad = (n: number) => String(n).padStart(2, '0');
const MONTHS = [
  'Jan',
  'Feb',
  'Mar',
  'Apr',
  'May',
  'Jun',
  'Jul',
  'Aug',
  'Sep',
  'Oct',
  'Nov',
  'Dec',
];

/** `Today, 09:41`, `Yesterday, 17:20` or `3 Nov, 11:02`, in local time. */
export function formatStartedAt(
  isoString: string,
  now: Date = new Date(),
): string {
  const d = new Date(isoString);
  const time = `${pad(d.getHours())}:${pad(d.getMinutes())}`;
  const startOfDay = (x: Date) =>
    new Date(x.getFullYear(), x.getMonth(), x.getDate()).getTime();
  const days = Math.round((startOfDay(now) - startOfDay(d)) / 86_400_000);
  if (days === 0) return `Today, ${time}`;
  if (days === 1) return `Yesterday, ${time}`;
  const date = `${d.getDate()} ${MONTHS[d.getMonth()]}`;
  return d.getFullYear() === now.getFullYear()
    ? `${date}, ${time}`
    : `${date} ${d.getFullYear()}, ${time}`;
}

/** `m:ss` between two times, or undefined when the task hasn't started. */
function elapsed(
  startedAt: string | null,
  finishedAt: string | null,
  now: Date,
): string | undefined {
  if (!startedAt) return undefined;
  const ms =
    (finishedAt ? new Date(finishedAt) : now).getTime() -
    new Date(startedAt).getTime();
  const s = Math.max(0, Math.floor(ms / 1000));
  return `${Math.floor(s / 60)}:${pad(s % 60)}`;
}

function toClientTask(t: TaskView, now: Date): Task {
  return {
    id: t.seq,
    title: t.title,
    state: t.state,
    blocked: t.blocked,
    deps: t.deps,
    provider: 'claude',
    elapsed: elapsed(t.startedAt, t.finishedAt, now),
    startedAtMs: t.startedAt ? Date.parse(t.startedAt) : undefined,
    finishedAtMs: t.finishedAt ? Date.parse(t.finishedAt) : undefined,
    activity: t.activity ?? '',
    step: t.step ?? undefined,
    summary: t.summary ?? '',
    diff:
      t.linesAdded || t.linesDeleted
        ? { added: t.linesAdded, deleted: t.linesDeleted, files: [] }
        : undefined,
    waitingOn: t.waitingOnSeq ?? undefined,
    apiId: t.id,
    engineTaskId: t.engineTaskId,
    repo: t.repo,
    failureCause: t.failureCause ?? undefined,
  };
}

const isDetail = (r: RunSummary | RunDetail): r is RunDetail => 'tasks' in r;

/** Maps the API's run to the dashboard's `Run`. A summary has no tasks or decisions. */
export function toClientRun(
  r: RunSummary | RunDetail,
  now: Date = new Date(),
): Run {
  const detail = isDetail(r) ? r : null;
  return {
    id: r.id,
    title: r.title,
    status: r.status,
    repos: r.repos.map((x) => ({
      name: x.fullName,
      base: x.baseBranch,
      position: x.position,
      engineGraph: x.engineGraph,
      notDoneReason: x.notDoneReason ?? null,
      baselineFailures: x.baselineFailures ?? [],
      reviewers: x.reviewers,
      reviewResults: x.reviewResults,
      repoSettingsPath: x.repoSettingsPath,
    })),
    branch: detail?.branch ?? r.repos[0]?.headBranch ?? '',
    autonomy: detail?.autonomy ?? 'ask',
    subscription: detail ? detail.accessMode === 'subscription' : false,
    provider: r.provider,
    startedAt: formatStartedAt(r.createdAt, now),
    // The meter: `usedMs` was worked out when the server answered (`useComputeNow` ticks it).
    compute: {
      usedMin: Math.floor(r.compute.usedMs / 60_000),
      counting: r.compute.counting,
    },
    tasks: detail ? detail.tasks.map((t) => toClientTask(t, now)) : [],
    decisions: detail
      ? detail.decisions.map((d) => ({
          taskId: d.taskSeq ?? 0,
          question: d.question,
          outcome: d.outcome,
          by:
            d.by === 'open'
              ? ('open' as const)
              : d.by === 'user'
                ? ('You' as const)
                : ('Arbiter' as const),
        }))
      : [],
    prs: detail?.slices?.length
      ? // A sliced run opens one PR per slice per repo (a skipped slice gets none).
        detail.slices
          .filter((s) => s.state !== 'skipped')
          .flatMap((s) =>
            s.prs.map((p) => ({
              repo: p.repo,
              number: p.number ?? undefined,
              url: p.url ?? undefined,
              status: p.url && p.state ? p.state : ('pending' as const),
              slice: s.seq,
            })),
          )
      : detail?.prs
        ? detail.prs.map((p) => ({
          repo: p.repo,
          number: p.number ?? undefined,
          url: p.url ?? undefined,
          status: p.state,
        }))
      : r.repos.map((x) => ({
          repo: x.fullName,
          number: x.prNumber ?? undefined,
          url: x.prUrl ?? undefined,
          status: x.prUrl && x.prState ? x.prState : 'pending',
        })),
    questionIds: detail?.openQuestionIds ?? [],
    paused: r.paused,
    failureReason: r.endDetail ?? undefined,
    partial:
      r.status === 'partial'
        ? {
            reason:
              r.endReason === 'compute_limit'
                ? 'compute'
                : r.endReason === 'user_cancelled'
                  ? 'cancelled'
                  : 'expired',
            detail: r.endDetail ?? '',
          }
        : undefined,
    refunded: r.refunded,
    endReason: r.endReason,
    endedAt: r.endedAt,
    // The server says until when the run can be resumed (R9): a user cancel, 7 days, saved work.
    ...(detail?.resumableUntil ? { resumableUntil: detail.resumableUntil } : {}),
    end: detail?.end
      ? {
          reason: detail.end.reason,
          detail: detail.end.detail,
          refunded: detail.end.refunded,
          notDone: detail.end.notDone,
          dropped: detail.end.dropped,
        }
      : undefined,
    signIn: detail?.signIn
      ? {
          url: detail.signIn.url,
          userCode: detail.signIn.userCode ?? null,
          expiresAt: detail.signIn.expiresAt,
          recovery: detail.signIn.reason === 'recovery',
        }
      : undefined,
    activity: detail?.activity,
    demo: detail?.demo ?? null,
    testPlan: detail?.testPlan ?? null,
    slices: detail?.slices?.length ? detail.slices : null,
    ...(detail?.slicePrs !== undefined ? { slicePrs: detail.slicePrs } : {}),
    ...(detail?.prSize ? { prSize: detail.prSize } : {}),
    ...(detail?.publishing ? { publishing: detail.publishing } : {}),
    ...(detail ? { waitingForAiSince: detail.waitingForAiSince } : {}),
    ...(detail ? { aiResetsAt: detail.aiResetsAt } : {}),
    ...(r.queuePosition !== undefined ? { queuePosition: r.queuePosition } : {}),
  };
}
