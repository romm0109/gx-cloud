import { copyFile, mkdir, readdir, readFile, rm, stat } from 'node:fs/promises';
import { basename, join } from 'node:path';
import type { TrackedSpawn } from '../agents/types.js';
import type { RunnerEnv } from '../env.js';
import { log } from '../log.js';

/**
 * The demo's media (run demo PRD, "Runner wrap-up" steps 3 and 4): MP4s of the raw videos, the
 * GIF of the first one, and the text OCR finds in a video. Every process goes through the demo
 * step's tracked `spawn`, so its cap kills it.
 */
export interface MediaOptions {
  /** The demo work folder (`<workdir>/.demo/`). */
  workDir: string;
  signal: AbortSignal;
  spawn: TrackedSpawn;
}

export interface DemoMedia {
  /**
   * Converts the raw `.webm` videos (absolute paths) to MP4, in order. Returns the encoded
   * files; a video that couldn't be encoded or didn't fit is left out.
   */
  encode(
    videos: { title: string; file: string }[],
    opts: MediaOptions,
  ): Promise<{ title: string; file: string }[]>;
  /** The GIF of a video, or null when there's none (or it doesn't fit). */
  gif(video: string, opts: MediaOptions): Promise<string | null>;
  /** The text OCR sees in the video's frames. */
  ocrText(video: string, opts: MediaOptions): Promise<string>;
}

/** The folder in the work folder that holds the frames OCR reads; removed after each video and at the end of the step. */
export const FRAMES_DIR = 'frames';

/** All the MP4s together are at most this big. */
export const MAX_MP4_BYTES = 20 * 1024 * 1024;
/** The GIF is at most this big. */
export const MAX_GIF_BYTES = 5 * 1024 * 1024;

const FPS = 30;
const WIDTH = 1280;
const HEIGHT = 720;
const GIF_SECONDS = 15;
/** Tried in order until the GIF fits: lower fps first, then a smaller width. */
const GIF_ATTEMPTS: { fps: number; width: number }[] = [
  { fps: 15, width: 800 },
  { fps: 12, width: 800 },
  { fps: 10, width: 800 },
  { fps: 8, width: 800 },
  { fps: 5, width: 800 },
  { fps: 5, width: 640 },
  { fps: 5, width: 480 },
  { fps: 5, width: 320 },
];
/** A trimmed video keeps at least this much. */
const MIN_SECONDS = 1;

/** The GIF's file name in the work folder: one per video. */
function gifName(video: string): string {
  return `${basename(video).replace(/\.[^.]+$/, '')}.gif`;
}

class ProcessError extends Error {}

/** Runs a command through the tracked `spawn`; fails when it can't start or exits with an error. */
function run(
  command: string,
  args: string[],
  opts: MediaOptions,
): Promise<string> {
  return new Promise((resolve, reject) => {
    if (opts.signal.aborted) return reject(new ProcessError('Stopped.'));
    const child = opts.spawn(command, args, { cwd: opts.workDir });
    let stdout = '';
    let stderr = '';
    child.stdout?.on('data', (c: Buffer) => {
      stdout += c.toString('utf8');
    });
    child.stderr?.on('data', (c: Buffer) => {
      // Only the end is kept, for the error message.
      stderr = (stderr + c.toString('utf8')).slice(-2_000);
    });
    child.once('error', (err) =>
      reject(new ProcessError(`${command}: ${err.message}`)),
    );
    child.once('close', (code, signal) => {
      if (code === 0) resolve(stdout);
      else
        reject(
          new ProcessError(
            `${command} exited with ${code ?? signal}: ${stderr.trim().split('\n').slice(-3).join(' ')}`,
          ),
        );
    });
  });
}

async function sizeOf(file: string): Promise<number> {
  return (await stat(file)).size;
}

/** The ffmpeg, ffprobe and tesseract media, used with `ENGINE=real` or `GX_DEMO_MEDIA=real`. */
export class FfmpegMedia implements DemoMedia {
  async duration(file: string, opts: MediaOptions): Promise<number> {
    const out = await run(
      'ffprobe',
      [
        '-v',
        'error',
        '-show_entries',
        'format=duration',
        '-of',
        'default=noprint_wrappers=1:nokey=1',
        file,
      ],
      opts,
    );
    const seconds = Number.parseFloat(out.trim());
    return Number.isFinite(seconds) ? seconds : 0;
  }

  private async toMp4(
    input: string,
    output: string,
    seconds: number | null,
    opts: MediaOptions,
  ): Promise<void> {
    const vf = `scale=${WIDTH}:${HEIGHT}:force_original_aspect_ratio=decrease,pad=${WIDTH}:${HEIGHT}:(ow-iw)/2:(oh-ih)/2,fps=${FPS}`;
    await run(
      'ffmpeg',
      [
        '-y',
        '-loglevel',
        'error',
        '-i',
        input,
        ...(seconds === null ? [] : ['-t', seconds.toFixed(2)]),
        '-an',
        '-vf',
        vf,
        '-r',
        String(FPS),
        '-c:v',
        'libx264',
        '-preset',
        'veryfast',
        '-pix_fmt',
        'yuv420p',
        '-movflags',
        '+faststart',
        output,
      ],
      opts,
    );
  }

  async encode(
    videos: { title: string; file: string }[],
    opts: MediaOptions,
  ): Promise<{ title: string; file: string }[]> {
    const done: {
      title: string;
      raw: string;
      file: string;
      seconds: number;
      bytes: number;
    }[] = [];
    for (const [i, v] of videos.entries()) {
      const file = join(opts.workDir, `video-${i}.mp4`);
      try {
        await this.toMp4(v.file, file, null, opts);
        done.push({
          title: v.title,
          raw: v.file,
          file,
          seconds: await this.duration(file, opts),
          bytes: await sizeOf(file),
        });
      } catch (err) {
        if (opts.signal.aborted) throw err;
        log.warn('couldn’t encode a demo video', {
          video: basename(v.file),
          error: String(err),
        });
      }
    }

    // Over the cap: trim the longest flow (down to the next longest at most) until they fit.
    const total = () => done.reduce((n, d) => n + d.bytes, 0);
    for (let round = 0; total() > MAX_MP4_BYTES && round < 50; round++) {
      const sorted = [...done].sort((a, b) => b.seconds - a.seconds);
      const longest = sorted[0];
      if (!longest || longest.seconds <= MIN_SECONDS) break;
      const next = sorted[1]?.seconds ?? 0;
      const perSecond = longest.bytes / Math.max(longest.seconds, 0.1);
      // A little more than needed, as the size doesn't shrink exactly with the length.
      const needed = ((total() - MAX_MP4_BYTES) / perSecond) * 1.1 + 0.5;
      const seconds = Math.max(MIN_SECONDS, next, longest.seconds - needed);
      // Ties with the next longest: trim below it so the loop always makes progress.
      const target =
        seconds >= longest.seconds - 0.05
          ? Math.max(MIN_SECONDS, longest.seconds - Math.max(needed, 1))
          : seconds;
      await this.toMp4(longest.raw, longest.file, target, opts);
      longest.seconds = await this.duration(longest.file, opts);
      longest.bytes = await sizeOf(longest.file);
      log.info('trimmed a demo video to fit', {
        video: basename(longest.raw),
        seconds: Math.round(longest.seconds),
      });
    }
    // Still over (every flow is down to the minimum): the last ones are left out.
    while (done.length > 0 && total() > MAX_MP4_BYTES) {
      const dropped = done.pop()!;
      await rm(dropped.file, { force: true });
      log.warn('left out a demo video that didn’t fit', {
        video: basename(dropped.raw),
      });
    }
    return done.map(({ title, file }) => ({ title, file }));
  }

  async gif(video: string, opts: MediaOptions): Promise<string | null> {
    const file = join(opts.workDir, gifName(video));
    for (const { fps, width } of GIF_ATTEMPTS) {
      try {
        await run(
          'ffmpeg',
          [
            '-y',
            '-loglevel',
            'error',
            '-t',
            String(GIF_SECONDS),
            '-i',
            video,
            '-t',
            String(GIF_SECONDS),
            '-vf',
            `fps=${fps},scale=${width}:-2:flags=lanczos,split[a][b];[a]palettegen=stats_mode=diff[p];[b][p]paletteuse=dither=none`,
            '-loop',
            '0',
            file,
          ],
          opts,
        );
      } catch (err) {
        if (opts.signal.aborted) throw err;
        log.warn('couldn’t make the demo GIF', { error: String(err) });
        return null;
      }
      if ((await sizeOf(file)) <= MAX_GIF_BYTES) return file;
    }
    await rm(file, { force: true });
    log.warn('left out the demo GIF: it didn’t fit');
    return null;
  }

  async ocrText(video: string, opts: MediaOptions): Promise<string> {
    const frames = join(opts.workDir, FRAMES_DIR, basename(video));
    await rm(frames, { recursive: true, force: true });
    await mkdir(frames, { recursive: true });
    try {
      await run(
        'ffmpeg',
        [
          '-y',
          '-loglevel',
          'error',
          '-i',
          video,
          '-vf',
          'fps=1',
          join(frames, 'frame-%05d.png'),
        ],
        opts,
      );
      const files = (await readdir(frames))
        .filter((f) => f.endsWith('.png'))
        .sort();
      const texts: string[] = [];
      for (const f of files)
        texts.push(
          await run('tesseract', [join(frames, f), '-', '-l', 'eng'], opts),
        );
      return texts.join('\n');
    } finally {
      await rm(frames, { recursive: true, force: true });
    }
  }
}

/** The media with `ENGINE=fake`: the fake demo agent's files are tiny, so they're copied as they are. */
export class FakeMedia implements DemoMedia {
  async encode(
    videos: { title: string; file: string }[],
    opts: MediaOptions,
  ): Promise<{ title: string; file: string }[]> {
    const out: { title: string; file: string }[] = [];
    for (const [i, v] of videos.entries()) {
      const file = join(opts.workDir, `video-${i}.mp4`);
      await copyFile(v.file, file);
      out.push({ title: v.title, file });
    }
    return out;
  }

  async gif(video: string, opts: MediaOptions): Promise<string | null> {
    const file = join(opts.workDir, gifName(video));
    await copyFile(video, file);
    return file;
  }

  /** The sidecar `<video>.ocr.txt` the fake demo agent writes, or nothing. */
  async ocrText(video: string): Promise<string> {
    return readFile(`${video}.ocr.txt`, 'utf8').catch(() => '');
  }
}

/** The media for this runner: `GX_DEMO_MEDIA` when set, else ffmpeg with the real engine and the copies with the fake one. */
export function createDemoMedia(
  env: Pick<RunnerEnv, 'ENGINE'> & Partial<Pick<RunnerEnv, 'GX_DEMO_MEDIA'>>,
): DemoMedia {
  const kind = env.GX_DEMO_MEDIA ?? env.ENGINE;
  return kind === 'real' ? new FfmpegMedia() : new FakeMedia();
}
