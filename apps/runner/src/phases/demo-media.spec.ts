import { readFileSync, writeFileSync } from 'node:fs';
import { spawn as spawnProcess } from 'node:child_process';
import { join } from 'node:path';
import type { TrackedSpawn } from '../agents/types.js';
import { tempDir } from '../test/helpers.js';
import {
  createDemoMedia,
  FakeMedia,
  FfmpegMedia,
  type MediaOptions,
} from './demo-media.js';

describe('FakeMedia', () => {
  let t: ReturnType<typeof tempDir>;
  beforeEach(() => {
    t = tempDir();
  });
  afterEach(() => t.cleanup());

  it('copies the bytes and reads the OCR sidecar', async () => {
    const video = join(t.dir, 'flow-1.webm');
    writeFileSync(video, 'bytes');
    writeFileSync(`${video}.ocr.txt`, 'Settings');
    const opts: MediaOptions = {
      workDir: t.dir,
      signal: new AbortController().signal,
      spawn: spawnProcess as unknown as TrackedSpawn,
    };
    const media = new FakeMedia();
    const [mp4] = await media.encode([{ title: 'f', file: video }], opts);
    expect(readFileSync(mp4!.file, 'utf8')).toBe('bytes');
    expect(readFileSync((await media.gif(mp4!.file, opts))!, 'utf8')).toBe(
      'bytes',
    );
    expect(await media.ocrText(video)).toBe('Settings');
    expect(await media.ocrText(join(t.dir, 'none.webm'))).toBe('');
  });

  it('is the default with the fake engine; ffmpeg with the real one or GX_DEMO_MEDIA=real', () => {
    expect(createDemoMedia({ ENGINE: 'fake' })).toBeInstanceOf(FakeMedia);
    expect(createDemoMedia({ ENGINE: 'real' })).toBeInstanceOf(FfmpegMedia);
    expect(
      createDemoMedia({ ENGINE: 'fake', GX_DEMO_MEDIA: 'real' }),
    ).toBeInstanceOf(FfmpegMedia);
    expect(
      createDemoMedia({ ENGINE: 'real', GX_DEMO_MEDIA: 'fake' }),
    ).toBeInstanceOf(FakeMedia);
  });
});
