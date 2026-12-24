import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { FsObjectStore } from './fs.js';

describe('FsObjectStore presigned GET URLs', () => {
  let dir: string;
  beforeAll(async () => {
    dir = await mkdtemp(join(tmpdir(), 'fs-store-'));
  });
  afterAll(() => rm(dir, { recursive: true, force: true }));

  it('gives the runner its alias and the browser the public URL', async () => {
    const store = new FsObjectStore({
      dir,
      publicUrl: 'http://host.docker.internal:4200',
      browserUrl: 'http://localhost:4200/',
      signingKey: 'k',
    });
    expect(
      new URL(await store.presignGet('runs/r/demo/video-0.mp4', 60)).origin,
    ).toBe('http://host.docker.internal:4200');
    expect(
      new URL(
        await store.presignGet('runs/r/demo/video-0.mp4', 60, {
          browser: true,
        }),
      ).origin,
    ).toBe('http://localhost:4200');
    expect(new URL(await store.presignPut('runs/r/x', 60)).origin).toBe(
      'http://host.docker.internal:4200',
    );
  });

  it('uses the public URL for both without a browser URL', async () => {
    const store = new FsObjectStore({
      dir,
      publicUrl: 'http://api.test',
      signingKey: 'k',
    });
    expect(
      new URL(await store.presignGet('runs/r/x', 60, { browser: true })).origin,
    ).toBe('http://api.test');
  });
});
