import { appendFile, mkdir, readFile } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { redact } from '@graph-execution-cloud/shared';
import type { RunnerContext } from './context.js';
import type { TranscriptLine } from './engine/types.js';
import { log } from './log.js';

/** Task states in which the changed transcript is uploaded on a timer. */
export const LIVE_UPLOAD_STATES: readonly string[] = [
  'running',
  'validating',
  'merging',
];

/**
 * Each task's transcript: one JSON line per entry in `<workdir>/transcripts/<engineTaskId>.jsonl`,
 * with every test secret value hidden, uploaded to object storage on demand.
 */
export class TranscriptWriter {
  private readonly dir: string;
  /** Tasks whose file changed since their last upload. */
  private readonly dirty = new Set<string>();
  /** Appends in order per task. */
  private writes = new Map<string, Promise<void>>();
  /** Uploads in order per task, so a caller's upload never races a timer's. */
  private uploads = new Map<string, Promise<boolean>>();

  constructor(
    private readonly ctx: Pick<RunnerContext, 'workdir' | 'secrets' | 'api'>,
  ) {
    this.dir = join(ctx.workdir, 'transcripts');
  }

  pathOf(engineTaskId: string): string {
    return join(this.dir, `${engineTaskId}.jsonl`);
  }

  append(engineTaskId: string, line: TranscriptLine): Promise<void> {
    const entry: TranscriptLine = {
      ...line,
      text: redact(line.text, this.ctx.secrets),
    };
    const prev = this.writes.get(engineTaskId) ?? Promise.resolve();
    const next = prev.then(async () => {
      await mkdir(this.dir, { recursive: true });
      await appendFile(this.pathOf(engineTaskId), `${JSON.stringify(entry)}\n`);
      this.dirty.add(engineTaskId);
    });
    this.writes.set(
      engineTaskId,
      next.catch(() => {}),
    );
    return next;
  }

  /** Whether the task's file changed since its last upload. */
  isDirty(engineTaskId: string): boolean {
    return this.dirty.has(engineTaskId);
  }

  /** Every task with a transcript file that changed since its last upload. */
  dirtyTasks(): string[] {
    return [...this.dirty];
  }

  /** Uploads each changed transcript of the tasks whose state `stateOf` says is live. */
  uploadLive(stateOf: (engineTaskId: string) => string | undefined): void {
    for (const id of this.dirtyTasks()) {
      const state = stateOf(id);
      if (state !== undefined && LIVE_UPLOAD_STATES.includes(state))
        void this.upload(id);
    }
  }

  /**
   * Uploads the task's transcript and reports its key. Returns false without a file or on failure.
   * Waits for the task's earlier uploads first, so none finishes after this one.
   */
  upload(engineTaskId: string): Promise<boolean> {
    const prev = this.uploads.get(engineTaskId) ?? Promise.resolve(false);
    const next = prev.then(() => this.uploadNow(engineTaskId));
    this.uploads.set(engineTaskId, next);
    void next.finally(() => {
      if (this.uploads.get(engineTaskId) === next)
        this.uploads.delete(engineTaskId);
    });
    return next;
  }

  private async uploadNow(engineTaskId: string): Promise<boolean> {
    await this.writes.get(engineTaskId);
    const path = this.pathOf(engineTaskId);
    if (!existsSync(path)) return false;
    this.dirty.delete(engineTaskId);
    try {
      const body = await readFile(path);
      const { key } = await this.ctx.api.upload(
        { kind: 'transcript', engineTaskId },
        body,
      );
      this.ctx.api.emit({ type: 'task_transcript', engineTaskId, key });
      return true;
    } catch (err) {
      this.dirty.add(engineTaskId);
      log.warn('uploading a transcript failed', {
        engineTaskId,
        error: String(err),
      });
      return false;
    }
  }
}
