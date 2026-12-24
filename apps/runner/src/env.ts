import { z } from 'zod';

/** The environment the sandbox gives the runner (implementation guide §11). */
export const RunnerEnv = z.object({
  /** API id, `run_…` */
  GX_RUN_ID: z.string().min(1),
  GX_GENERATION: z.coerce.number().int().min(1),
  /** The runner's own token: the runner API, the gateway's git route and the login relay's tunnel. */
  GX_RUN_TOKEN: z.string().min(1),
  /**
   * The agents' token: the gateway's model routes and proxy take it, nothing else does. Older
   * servers don't send it; then the agents' calls use the run token (`agentToken`).
   */
  GX_AGENT_TOKEN: z.string().min(1).optional(),
  GX_API_URL: z.url(),
  GX_WORKDIR: z.string().min(1),
  GX_GIT_URL: z.url(),
  HTTPS_PROXY: z.string().optional(),
  ANTHROPIC_BASE_URL: z.string().optional(),
  ENGINE: z.enum(['fake', 'real']).default('fake'),
  /** The unprivileged user the agents (and Claude Code's sign-in) run as; the runner's own user when unset. */
  GX_AGENT_USER: z.string().min(1).optional(),
  /** That user's home, where Claude Code keeps its sign-in (default `/home/<GX_AGENT_USER>`). */
  GX_AGENT_HOME: z.string().min(1).optional(),
  /** Replaces the demo step's 10-minute cap (`DEMO_TIMEOUT_MS`), for e2e tests. */
  GX_DEMO_TIMEOUT_MS: z.coerce.number().int().positive().optional(),
  /** Replaces the 20-minute limit on downloading and unpacking a checkpoint (`CHECKPOINT_RESTORE_TIMEOUT_MS`), for tests. */
  GX_CHECKPOINT_RESTORE_TIMEOUT_MS: z.coerce.number().int().positive().optional(),
  /** The demo's media: `real` (ffmpeg and tesseract) or `fake` (copies); follows `ENGINE` when unset. */
  GX_DEMO_MEDIA: z.enum(['fake', 'real']).optional(),
  /** `ENGINE=fake`: a fake Codex sign-in finishes once `<FAKE_SIGN_IN_DIR>/<runId>.done` exists. */
  FAKE_SIGN_IN_DIR: z.string().min(1).optional(),
  /**
   * Local development: the server's stored Claude login (`CLAUDE_CODE_OAUTH_TOKEN`), main sandbox
   * only. The runner writes it where Claude Code keeps its login and skips the sign-in.
   */
  GX_CLAUDE_OAUTH_TOKEN: z.string().min(1).optional(),
});
export type RunnerEnv = z.infer<typeof RunnerEnv>;

/** The token the agents' calls use: `GX_AGENT_TOKEN`, or the run token from an older server. */
export function agentToken(
  env: Pick<RunnerEnv, 'GX_RUN_TOKEN' | 'GX_AGENT_TOKEN'>,
): string {
  return env.GX_AGENT_TOKEN ?? env.GX_RUN_TOKEN;
}

/** Both of the sandbox's tokens, to hide from logs, transcripts and errors. */
export function sandboxTokens(
  env: Pick<RunnerEnv, 'GX_RUN_TOKEN' | 'GX_AGENT_TOKEN' | 'GX_CLAUDE_OAUTH_TOKEN'>,
): string[] {
  return [env.GX_RUN_TOKEN, env.GX_AGENT_TOKEN, env.GX_CLAUDE_OAUTH_TOKEN].filter(
    (t): t is string => Boolean(t),
  );
}

/**
 * Takes the run token out of the runner's own environment once it's parsed, so no process the
 * runner starts inherits it: the engine and its agents, the validation gate, the repos' commands,
 * the demo. The runner keeps it in `RunnerEnv` for its own calls.
 */
export function keepRunTokenFromChildren(
  env: Record<string, string | undefined> = process.env,
): void {
  delete env.GX_RUN_TOKEN;
  delete env.GX_CLAUDE_OAUTH_TOKEN;
}

export function parseEnv(
  env: Record<string, string | undefined> = process.env,
): RunnerEnv {
  const parsed = RunnerEnv.safeParse(env);
  if (!parsed.success) {
    const lines = parsed.error.issues.map(
      (i) => `  ${i.path.join('.')}: ${i.message}`,
    );
    throw new Error(`Invalid runner environment:\n${lines.join('\n')}`);
  }
  return parsed.data;
}
