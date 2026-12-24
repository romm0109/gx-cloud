import type { DemoView } from '@graph-execution-cloud/contracts';
import { runs, slices } from '@graph-execution-cloud/db';
import { toApiId } from '@graph-execution-cloud/shared';
import { randomBytes } from 'node:crypto';
import { eq } from 'drizzle-orm';
import type { FastifyInstance } from 'fastify';
import {
  createTestDeps,
  signUpAndLogIn,
  TEST_START_TIME,
  type TestDeps,
} from '../../../test/helpers.js';
import { seedFullRun } from '../../../test/purge-fixtures.js';
import { buildApp } from '../../app.js';
import { deleteAccount } from '../account/delete.js';
import { purgeOldData } from '../maintenance/purge.js';
import {
  demoGifUrl,
  isPublicHost,
  prDemoGifUrl,
  prDemoVideoGifUrl,
  prDemoVideoMp4Url,
} from './url.js';

let deps: TestDeps;
let app: FastifyInstance;
const DAY = 24 * 3600 * 1000;
const GIF = Buffer.concat([Buffer.from('GIF89a'), randomBytes(32)]);
const MP4 = Buffer.concat([Buffer.from('....ftypisom'), randomBytes(32)]);

beforeAll(async () => {
  deps = await createTestDeps();
  app = await buildApp(deps);
  await app.ready();
});

afterAll(async () => {
  await app?.close();
  await deps?.close();
});

beforeEach(() => deps.clock.set(TEST_START_TIME));

/**
 * A finished one-slice run with a recorded demo (one video, one GIF) owned by a logged-in user:
 * the demo is its slice's (R13), under `demo/s1/`.
 */
async function runWithDemo(opts: { endedAt?: Date; gif?: boolean } = {}) {
  const u = await signUpAndLogIn(app, deps);
  const r = await seedFullRun(deps, {
    status: 'done',
    endedAt: opts.endedAt ?? TEST_START_TIME,
  });
  const runId = r.run.id;
  const videoKey = `runs/${runId}/demo/s1/video-0.mp4`;
  const gifKey = opts.gif === false ? null : `runs/${runId}/demo/s1/demo.gif`;
  await deps.store.put(videoKey, MP4);
  if (gifKey) await deps.store.put(gifKey, GIF);
  await deps.store.put(`runs/${runId}/demo/s1/manifest.json`, Buffer.from('{}'));
  const demo: DemoView = {
    status: 'recorded',
    reason: null,
    detail: null,
    manifestKey: `runs/${runId}/demo/s1/manifest.json`,
    plan: 'Show the new page.',
    videos: [{ title: 'Open the page', videoKey, gifKey: null }],
    gifKey,
    api: [],
    cli: [],
    mocked: [],
    problems: [],
  };
  const token = gifKey ? randomBytes(16).toString('base64url') : null;
  await deps.db.update(runs).set({ userId: u.userId }).where(eq(runs.id, runId));
  await deps.db.delete(slices).where(eq(slices.runId, runId));
  await deps.db
    .insert(slices)
    .values({ runId, seq: 1, title: 'One', summary: 's', state: 'passed', demo, demoGifToken: token });
  return { ...u, runId, apiId: toApiId('run', runId), videoKey, gifKey, token };
}

const demoKeys = (runId: string) =>
  Promise.all(
    [
      `runs/${runId}/demo/s1/video-0.mp4`,
      `runs/${runId}/demo/s1/demo.gif`,
      `runs/${runId}/demo/s1/manifest.json`,
    ].map((k) => deps.store.get(k)),
  ).then((b) => b.filter(Boolean).length);

const gifPath = (token: string) =>
  new URL(demoGifUrl(deps.config, token)).pathname;
const getGif = (token: string) =>
  app.inject({ method: 'GET', url: gifPath(token) });
const getVideo = (cookie: string | null, apiId: string, n: string | number) =>
  app.inject({
    method: 'GET',
    url: `/api/v1/runs/${apiId}/demo/videos/${n}`,
    headers: cookie ? { cookie } : {},
  });

describe('demoGifUrl', () => {
  it('is <PUBLIC_API_URL>/media/demo/<token>.gif', () => {
    expect(
      demoGifUrl({ PUBLIC_API_URL: 'https://api.example.com/' }, 'abc_DEF-123'),
    ).toBe('https://api.example.com/api/v1/media/demo/abc_DEF-123.gif');
  });

  it('is left out of a real PR when GitHub couldn’t fetch it (a dev server on this machine)', () => {
    for (const url of [
      'http://localhost:4200',
      'http://127.0.0.1:3000',
      'http://192.168.1.5',
      'http://host.docker.internal',
      'http://[::1]:3000',
      'http://devbox',
    ]) {
      expect(isPublicHost(url), url).toBe(false);
      expect(
        prDemoGifUrl({ PUBLIC_API_URL: url, GITHUB_MODE: 'real' }, 'tok'),
      ).toBeNull();
    }
    expect(isPublicHost('https://api.example.com')).toBe(true);
    expect(
      prDemoGifUrl(
        { PUBLIC_API_URL: 'https://api.example.com', GITHUB_MODE: 'real' },
        'tok',
      ),
    ).toBe('https://api.example.com/api/v1/media/demo/tok.gif');
    // The fake GitHub fetches nothing, so the URL stays.
    expect(
      prDemoGifUrl(
        { PUBLIC_API_URL: 'http://localhost:4200', GITHUB_MODE: 'fake' },
        'tok',
      ),
    ).toBe('http://localhost:4200/api/v1/media/demo/tok.gif');
  });
});

describe('GET /api/v1/runs/:runId/demo/videos/:n', () => {
  it('302 to a short-lived signed URL that serves the MP4, for the owner', async () => {
    const r = await runWithDemo();
    const res = await getVideo(r.cookie, r.apiId, 0);
    expect(res.statusCode).toBe(302);
    const location = new URL(res.headers.location as string);
    const exp = Number(location.searchParams.get('exp'));
    const ttl = exp - Math.floor(TEST_START_TIME.getTime() / 1000);
    expect(ttl).toBeGreaterThan(0);
    expect(ttl).toBeLessThanOrEqual(10 * 60);

    const file = await app.inject({
      method: 'GET',
      url: location.pathname + location.search,
    });
    expect(file.statusCode).toBe(200);
    expect(file.rawPayload.equals(MP4)).toBe(true);
  });

  it('404 for another user, without a demo, an index out of range or an unknown run; 401 without a session', async () => {
    const r = await runWithDemo();
    const other = await signUpAndLogIn(app, deps);
    expect((await getVideo(other.cookie, r.apiId, 0)).statusCode).toBe(404);
    expect((await getVideo(r.cookie, r.apiId, 1)).statusCode).toBe(404);
    expect((await getVideo(r.cookie, r.apiId, -1)).statusCode).toBe(404);
    expect((await getVideo(r.cookie, r.apiId, 'x')).statusCode).toBe(404);
    expect(
      (
        await getVideo(
          r.cookie,
          toApiId('run', '00000000-0000-4000-8000-000000000000'),
          0,
        )
      ).statusCode,
    ).toBe(404);
    expect((await getVideo(r.cookie, 'run_nope', 0)).statusCode).toBe(404);
    expect((await getVideo(null, r.apiId, 0)).statusCode).toBe(401);

    await deps.db.update(slices).set({ demo: null }).where(eq(slices.runId, r.runId));
    expect((await getVideo(r.cookie, r.apiId, 0)).statusCode).toBe(404);
  });
});

describe('GET /api/v1/runs/:runId/slices/:seq/demo/videos/:n', () => {
  it("302 to the slice's own MP4 for the owner; 404 for another slice, user or another slice's key", async () => {
    const r = await runWithDemo();
    const videoKey = `runs/${r.runId}/demo/s2/video-0.mp4`;
    await deps.store.put(videoKey, MP4);
    const demo = (key: string): DemoView => ({
      status: 'recorded',
      reason: null,
      detail: null,
      manifestKey: `runs/${r.runId}/demo/s2/manifest.json`,
      plan: null,
      videos: [{ title: 'Slice flow', videoKey: key, gifKey: null }],
      gifKey: null,
      api: [],
      cli: [],
      mocked: [],
      problems: [],
    });
    await deps.db.insert(slices).values([
      { runId: r.runId, seq: 2, title: 'Two', summary: 's', state: 'passed', demo: demo(videoKey) },
      // Slice 3's demo pointing at slice 1's video isn't served.
      { runId: r.runId, seq: 3, title: 'Three', summary: 's', state: 'passed', demo: demo(r.videoKey) },
    ]);
    const get = (cookie: string, seq: number | string, n: number) =>
      app.inject({
        method: 'GET',
        url: `/api/v1/runs/${r.apiId}/slices/${seq}/demo/videos/${n}`,
        headers: { cookie },
      });
    const res = await get(r.cookie, 2, 0);
    expect(res.statusCode).toBe(302);
    const location = new URL(res.headers.location as string);
    const file = await app.inject({ method: 'GET', url: location.pathname + location.search });
    expect(file.rawPayload.equals(MP4)).toBe(true);

    expect((await get(r.cookie, 2, 1)).statusCode).toBe(404);
    expect((await get(r.cookie, 4, 0)).statusCode).toBe(404);
    expect((await get(r.cookie, 3, 0)).statusCode).toBe(404);
    expect((await get(r.cookie, 'x', 0)).statusCode).toBe(404);
    const other = await signUpAndLogIn(app, deps);
    expect((await get(other.cookie, 2, 0)).statusCode).toBe(404);
  });
});

describe('GET /media/demo/:token.gif', () => {
  it('200 image/gif without a session, with a cache header', async () => {
    const r = await runWithDemo();
    const res = await getGif(r.token!);
    expect(res.statusCode).toBe(200);
    expect(res.headers['content-type']).toBe('image/gif');
    expect(res.headers['cache-control']).toMatch(/max-age=\d+/);
    expect(res.rawPayload.equals(GIF)).toBe(true);
  });

  it('404, always the same body, for a wrong token or a run without a GIF', async () => {
    const r = await runWithDemo();
    const wrong = await getGif(randomBytes(16).toString('base64url'));
    expect(wrong.statusCode).toBe(404);
    expect(
      (await app.inject({ method: 'GET', url: `/media/demo/${r.token}.png` }))
        .statusCode,
    ).toBe(404);
    expect(
      (await app.inject({ method: 'GET', url: `/media/demo/${r.token}` }))
        .statusCode,
    ).toBe(404);

    // A token whose run lost its GIF answers exactly like a token that never existed.
    await deps.db
      .update(slices)
      .set({ demo: { ...(await demoOf(r.runId)), gifKey: null } })
      .where(eq(slices.runId, r.runId));
    const noGif = await getGif(r.token!);
    expect(noGif.statusCode).toBe(404);
    expect(noGif.body).toBe(wrong.body);
  });

  it('404 after purge_old_data: the demo objects are gone and the slice’s demo is null', async () => {
    const r = await runWithDemo({
      endedAt: new Date(TEST_START_TIME.getTime() - 31 * DAY),
    });
    expect((await getGif(r.token!)).statusCode).toBe(200);

    deps.clock.set(new Date(TEST_START_TIME.getTime() + DAY));
    await purgeOldData(deps);

    expect((await getGif(r.token!)).statusCode).toBe(404);
    expect((await getVideo(r.cookie, r.apiId, 0)).statusCode).toBe(404);
    expect(await demoKeys(r.runId)).toBe(0);
    const [row] = await deps.db.select().from(slices).where(eq(slices.runId, r.runId));
    expect(row).toMatchObject({ demo: null, demoGifToken: null });
  });

  it('404 after the run is deleted, and its demo objects are gone', async () => {
    const r = await runWithDemo();
    const del = await app.inject({
      method: 'DELETE',
      url: `/api/v1/runs/${r.apiId}`,
      headers: { cookie: r.cookie },
    });
    expect(del.statusCode).toBe(204);
    expect((await getGif(r.token!)).statusCode).toBe(404);
    expect(await demoKeys(r.runId)).toBe(0);
  });

  it('404 after the account is deleted, and its demo objects are gone', async () => {
    const r = await runWithDemo();
    await deleteAccount(deps, r.userId, r.email);
    expect((await getGif(r.token!)).statusCode).toBe(404);
    expect(await demoKeys(r.runId)).toBe(0);
  });
});

async function demoOf(runId: string): Promise<DemoView> {
  const [row] = await deps.db
    .select({ demo: slices.demo })
    .from(slices)
    .where(eq(slices.runId, runId));
  return row!.demo!;
}

describe('url builders', () => {
  const cfg = { PUBLIC_API_URL: 'https://api.example.com//' };
  it('build the /api/v1 URLs and trim trailing slashes', () => {
    expect(
      prDemoGifUrl({ ...cfg, GITHUB_MODE: 'fake' }, 'tok'),
    ).toBe('https://api.example.com/api/v1/media/demo/tok.gif');
    expect(prDemoVideoGifUrl(cfg, 'tok', 2)).toBe(
      'https://api.example.com/api/v1/media/demo/tok/2.gif',
    );
    expect(prDemoVideoMp4Url(cfg, 'tok', 2)).toBe(
      'https://api.example.com/api/v1/media/demo/tok/2.mp4',
    );
  });
});

describe('GET /api/v1/media/demo/:token/:n.(gif|mp4)', () => {
  async function twoVideos(second: { gif: boolean } = { gif: true }) {
    const r = await runWithDemo();
    const p = `runs/${r.runId}/demo/s1/`;
    await deps.store.put(`${p}video-1.mp4`, MP4);
    await deps.store.put(`${p}v0.gif`, GIF);
    await deps.store.put(`${p}v1.gif`, GIF);
    const demo = {
      ...(await demoOf(r.runId)),
      videos: [
        { title: 'a', videoKey: `${p}video-0.mp4`, gifKey: `${p}v0.gif` },
        {
          title: 'b',
          videoKey: `${p}video-1.mp4`,
          gifKey: second.gif ? `${p}v1.gif` : null,
        },
      ],
    };
    await deps.db.update(slices).set({ demo }).where(eq(slices.runId, r.runId));
    return r;
  }
  const get = (url: string) => app.inject({ method: 'GET', url });

  it('serves the GIF and redirects the mp4 with no cookie, CSRF or auth', async () => {
    const r = await twoVideos();
    const gif = await get(`/api/v1/media/demo/${r.token}/2.gif`);
    expect(gif.statusCode).toBe(200);
    expect(gif.headers['content-type']).toBe('image/gif');
    expect(gif.headers['cache-control']).toBe('public, max-age=86400');
    const mp4 = await get(`/api/v1/media/demo/${r.token}/2.mp4`);
    expect(mp4.statusCode).toBe(302);
    expect(mp4.headers.location).toBeTruthy();
  });

  it('404 for unknown tokens, bad n, and videos without a GIF', async () => {
    const r = await twoVideos({ gif: false });
    const other = randomBytes(16).toString('base64url');
    for (const url of [
      `/api/v1/media/demo/${other}/1.gif`,
      `/api/v1/media/demo/${r.token}/3.gif`,
      `/api/v1/media/demo/${r.token}/0.gif`,
      `/api/v1/media/demo/${r.token}/abc.gif`,
      `/api/v1/media/demo/${r.token}/2.gif`,
      `/api/v1/media/demo/${r.token}/3.mp4`,
    ])
      expect((await get(url)).statusCode, url).toBe(404);
  });

  it('serves the single GIF at both the old and the new path', async () => {
    const r = await runWithDemo();
    for (const base of ['/media/demo', '/api/v1/media/demo']) {
      const res = await get(`${base}/${r.token}.gif`);
      expect(res.statusCode, base).toBe(200);
      expect(res.headers['content-type']).toBe('image/gif');
    }
  });
});
