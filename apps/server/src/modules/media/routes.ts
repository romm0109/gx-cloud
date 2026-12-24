import { runs, slices } from '@graph-execution-cloud/db';
import { and, eq, isNull } from 'drizzle-orm';
import type { FastifyPluginAsync, FastifyReply } from 'fastify';
import type { Deps } from '../../deps.js';
import { AppError } from '../../lib/errors.js';

/**
 * Public demo media (run demo PRD, "Server"). No login: the PR description embeds the GIF, and
 * GitHub's image proxy fetches it without cookies. The random token is the only credential.
 */

/** The same answer for every miss, so a response never tells whether a token ever existed. */
const notFound = () =>
  new AppError(404, 'not_found', 'Nothing exists at this address.');

const TOKEN_RE = /^[A-Za-z0-9_-]{16,128}$/;

const SEVEN_DAYS = 7 * 24 * 3600;

type DemoView = NonNullable<typeof slices.$inferSelect.demo>;

/** The demo behind a token (a slice's: every demo is one, R13) and the storage folder its files live in. */
async function findDemo(
  deps: Deps,
  token: string,
): Promise<{ demo: DemoView; prefix: string } | null> {
  if (!TOKEN_RE.test(token)) return null;
  // Its files are under the slice's own folder.
  const [slice] = await deps.db
    .select({ runId: slices.runId, seq: slices.seq, demo: slices.demo })
    .from(slices)
    .innerJoin(runs, eq(runs.id, slices.runId))
    .where(and(eq(slices.demoGifToken, token), isNull(runs.purgedAt)))
    .limit(1);
  if (!slice?.demo) return null;
  return {
    demo: slice.demo,
    prefix: `runs/${slice.runId}/demo/s${slice.seq}/`,
  };
}

async function sendGif(
  deps: Deps,
  reply: FastifyReply,
  key: string | null | undefined,
  prefix: string,
  cache: string,
) {
  if (!key || !key.startsWith(prefix)) throw notFound();
  const body = await deps.store.get(key);
  if (!body) throw notFound();
  return (
    reply
      .header('content-type', 'image/gif')
      .header('content-length', body.length)
      // The object never changes under a token; a purge or deletion ends the token instead.
      .header('cache-control', cache)
      .header('x-content-type-options', 'nosniff')
      .send(body)
  );
}

/** `n` is 1-based and must be a positive integer. */
function parseN(s: string): number | null {
  return /^[1-9]\d{0,3}$/.test(s) ? Number(s) : null;
}

/**
 * No login, CSRF token or rate limit on these routes, on purpose: GitHub's camo image proxy
 * sends no cookies or headers. The app has no global auth/CSRF hook on `/api`, so keep it that
 * way for this plugin (never add one here); the random token is the only credential.
 */
export const mediaRoutes: FastifyPluginAsync<{ deps: Deps }> = async (
  app,
  { deps },
) => {
  // `/media/demo/<token>.gif` (kept alias) and `/api/v1/media/demo/<token>.gif`.
  for (const base of ['/media/demo', '/api/v1/media/demo']) {
    app.get<{ Params: { file: string } }>(`${base}/:file`, async (req, reply) => {
      const file = req.params.file;
      if (!file.endsWith('.gif')) throw notFound();
      const found = await findDemo(deps, file.slice(0, -'.gif'.length));
      if (!found) throw notFound();
      return sendGif(deps, reply, found.demo.gifKey, found.prefix, 'public, max-age=3600');
    });
  }

  app.get<{ Params: { token: string; file: string } }>(
    '/api/v1/media/demo/:token/:file',
    async (req, reply) => {
      const m = /^(.+)\.(gif|mp4)$/.exec(req.params.file);
      const n = m ? parseN(m[1]!) : null;
      if (!m || n === null) throw notFound();
      const found = await findDemo(deps, req.params.token);
      const video = found?.demo.videos[n - 1];
      if (!found || !video) throw notFound();
      if (m[2] === 'gif')
        return sendGif(
          deps,
          reply,
          video.gifKey ?? (n === 1 ? found.demo.gifKey : null),
          found.prefix,
          'public, max-age=86400',
        );
      if (!video.videoKey.startsWith(found.prefix)) throw notFound();
      const url = await deps.store.presignGet(video.videoKey, SEVEN_DAYS, {
        browser: true,
      });
      return reply.header('cache-control', 'no-store').redirect(url, 302);
    },
  );
};
