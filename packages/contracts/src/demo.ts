import { z } from 'zod';

/**
 * The run demo (PRD run-demo, "The demo manifest"): what the demo agent recorded, written to
 * the work folder as the manifest. `videos[].file` is the path of a raw `.webm` in the work folder.
 */
export const DemoApiExample = z.object({
  title: z.string(),
  request: z.object({
    method: z.string(),
    url: z.string(),
    headers: z.record(z.string(), z.string()).default({}),
    body: z.string().nullable(),
  }),
  response: z.object({
    status: z.number().int(),
    headers: z.record(z.string(), z.string()).default({}),
    body: z.string().nullable(),
  }),
});
export type DemoApiExample = z.infer<typeof DemoApiExample>;

export const DemoCliExample = z.object({
  title: z.string(),
  command: z.string(),
  output: z.string(),
});
export type DemoCliExample = z.infer<typeof DemoCliExample>;

export const DemoManifest = z.object({
  /** What the agent chose to show, and why, in a sentence or two. */
  plan: z.string(),
  videos: z.array(
    z.object({
      title: z.string(),
      /** Path in the work folder, raw .webm. */
      file: z.string(),
    }),
  ),
  api: z.array(DemoApiExample),
  cli: z.array(DemoCliExample),
  /** Outside services that were mocked or stubbed, in words ("Stripe: test mode with a stub server"). */
  mocked: z.array(z.string()),
  /** A flow or endpoint that didn't work as the PRD describes, in words. */
  problems: z.array(z.string()),
});
export type DemoManifest = z.infer<typeof DemoManifest>;

/** `recording`: the PRs are open and the demo is being recorded (PRD pr-before-demo). */
export const DEMO_STATUSES = ['recorded', 'skipped', 'recording'] as const;
export const DEMO_REASONS = [
  'app_not_started',
  'agent_failed',
  'timeout',
  'secret_in_video',
  'nothing_to_show',
] as const;
export const DemoReason = z.enum(DEMO_REASONS);
export type DemoReason = z.infer<typeof DemoReason>;

/** The demo step's result, sent in the runner's `demo_finished` event. */
export const DemoResult = z.object({
  status: z.enum(DEMO_STATUSES),
  /** Set when skipped, or when part of it was dropped. */
  reason: DemoReason.nullable(),
  /** The detail, in words ("`pnpm dev` exited: port 3000 in use"). Scrubbed. */
  detail: z.string().nullable(),
  manifestKey: z.string().nullable(),
});
export type DemoResult = z.infer<typeof DemoResult>;

/**
 * The published demo, stored on the run (`runs.demo`) and served in `RunDetail`. The runner
 * uploads it as the `demo_manifest` object. The lists are empty when the demo was skipped.
 */
export const DemoView = DemoResult.extend({
  plan: z.string().nullable(),
  videos: z.array(
    z.object({
      title: z.string(),
      videoKey: z.string(),
      /** This video's GIF; null when it couldn't be made or didn't fit. Absent on older demos. */
      gifKey: z.string().nullable().default(null),
    }),
  ),
  gifKey: z.string().nullable(),
  api: z.array(DemoApiExample),
  cli: z.array(DemoCliExample),
  mocked: z.array(z.string()),
  problems: z.array(z.string()),
  /** The time the demo got, in ms (PRD pr-before-demo). Absent on older demos. */
  budgetMs: z.number().int().nullable().optional(),
  /** Why `.gx/demo.md` wasn't pushed to the PR branch, in words. */
  demoFileSkipped: z.string().nullable().optional(),
});
export type DemoView = z.infer<typeof DemoView>;

/** Why there's no demo (or part of it was dropped), in words. Used by the PR and the client. */
export const DEMO_REASON_TEXT: Record<DemoReason, string> = {
  app_not_started: "the app couldn't be started",
  agent_failed: 'the demo agent failed',
  timeout: 'recording ran out of time',
  secret_in_video: 'the video showed a test secret, so it was left out',
  nothing_to_show: 'nothing in this change can be shown running',
};
