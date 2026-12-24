import { createWriteStream } from 'node:fs';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import {
  CommandsResponse,
  MAX_ENGINE_GRAPH_BYTES,
  RunnerConfig,
  RunnerEvent as RunnerEventSchema,
  UploadResponse,
  type EventBatch,
  type RunnerCommand,
  type RunnerEvent,
  type SignInCodeAck,
  type UploadRequest,
} from '@graph-execution-cloud/contracts';
import { log } from './log.js';
import { RUNNER_VERSION } from './version.js';

/** Calls the runner endpoints (`/runner/v1/*`) and batches events with sequence numbers. */

export class RunnerApiError extends Error {
  constructor(
    public status: number,
    public body: string,
    path: string,
  ) {
    super(`${path} answered ${status}: ${body.slice(0, 300)}`);
    this.name = 'RunnerApiError';
  }
}

export interface RunnerApiOptions {
  apiUrl: string;
  token: string;
  generation: number;
  /** Called on `410 stale_sandbox`: this sandbox no longer works on the run. Default `process.exit`. */
  exit?: (code: number) => void;
  /** Runs before that exit (stops the engine). */
  onStale?: () => Promise<void> | void;
  fetch?: typeof fetch;
  /** Events are flushed this long after the first queued one (default 500 ms)… */
  flushIntervalMs?: number;
  /** …or as soon as this many are queued (default 50). */
  flushAtEvents?: number;
  /** An empty batch is sent when nothing else was sent for this long (default 10 s). */
  heartbeatMs?: number;
  /** Retry backoff of a failed flush: starts here (default 500 ms), doubles, capped at `maxBackoffMs`. */
  minBackoffMs?: number;
  maxBackoffMs?: number;
}

const MAX_EVENTS_PER_BATCH = 200;

export class RunnerApi {
  private readonly apiUrl: string;
  private readonly token: string;
  private readonly generation: number;
  private readonly exitFn: (code: number) => void;
  private readonly fetchFn: typeof fetch;
  private readonly flushIntervalMs: number;
  private readonly flushAtEvents: number;
  private readonly heartbeatMs: number;
  private readonly minBackoffMs: number;
  private readonly maxBackoffMs: number;

  private queue: RunnerEvent[] = [];
  /** The batch being sent (kept, with its seq, until the server accepts it). */
  private pending: EventBatch | null = null;
  private nextSeq = 1;
  private flushTimer: NodeJS.Timeout | null = null;
  private heartbeatTimer: NodeJS.Timeout | null = null;
  private flushing: Promise<void> | null = null;
  private lastSentAt = Date.now();
  private stopped = false;
  /** A `410` came: a newer sandbox took over, nothing more is sent. */
  private stale = false;
  onStale: (() => Promise<void> | void) | undefined;
  private readonly onSigcont = () => void this.heartbeat().catch(() => {});

  constructor(opts: RunnerApiOptions) {
    this.apiUrl = opts.apiUrl.replace(/\/+$/, '');
    this.token = opts.token;
    this.generation = opts.generation;
    this.exitFn = opts.exit ?? ((code) => process.exit(code));
    this.fetchFn = opts.fetch ?? fetch;
    this.flushIntervalMs = opts.flushIntervalMs ?? 500;
    this.flushAtEvents = opts.flushAtEvents ?? 50;
    this.heartbeatMs = opts.heartbeatMs ?? 10_000;
    this.onStale = opts.onStale;
    this.minBackoffMs = opts.minBackoffMs ?? 500;
    this.maxBackoffMs = opts.maxBackoffMs ?? 60_000;
  }

  /** Exits the process (or the test's stand-in). */
  exit(code: number): void {
    this.stop();
    this.exitFn(code);
  }

  /** Stops the timers. Queued events stay queued. */
  stop(): void {
    this.stopped = true;
    if (this.flushTimer) clearTimeout(this.flushTimer);
    if (this.heartbeatTimer) clearInterval(this.heartbeatTimer);
    this.flushTimer = null;
    this.heartbeatTimer = null;
    process.off('SIGCONT', this.onSigcont);
  }

  /**
   * `410 stale_sandbox` (from the API or the gateway): a newer sandbox took over this run.
   * Stops the engine (`onStale`) and exits 0, without sending or uploading anything more.
   */
  handleStale(path: string): void {
    if (this.stale) return;
    this.stale = true;
    this.stop();
    log.info('A newer sandbox took over this run', { path });
    const onStale = this.onStale;
    if (!onStale) {
      this.exitFn(0);
      return;
    }
    void Promise.resolve()
      .then(onStale)
      .catch((err) =>
        log.warn('stopping the engine failed', { error: String(err) }),
      )
      .finally(() => this.exitFn(0));
  }

  private async request(
    method: string,
    path: string,
    body?: unknown,
    signal?: AbortSignal,
  ): Promise<unknown> {
    if (this.stale) throw new RunnerApiError(410, 'stale_sandbox', path);
    const res = await this.fetchFn(`${this.apiUrl}${path}`, {
      method,
      headers: {
        authorization: `Bearer ${this.token}`,
        ...(body === undefined ? {} : { 'content-type': 'application/json' }),
      },
      body: body === undefined ? undefined : JSON.stringify(body),
      signal,
    });
    const text = await res.text();
    if (res.status === 410) {
      this.handleStale(path);
      throw new RunnerApiError(410, text, path);
    }
    if (!res.ok) throw new RunnerApiError(res.status, text, path);
    return text ? JSON.parse(text) : null;
  }

  /** Says hello and gets the run's configuration. */
  async hello(): Promise<RunnerConfig> {
    return RunnerConfig.parse(
      await this.request('POST', '/runner/v1/hello', {
        generation: this.generation,
        runnerVersion: RUNNER_VERSION,
      }),
    );
  }

  /**
   * The run's current configuration, without changing any state (for example to pick up a
   * test secret the user just added). Holds decrypted test secrets: never log it.
   */
  async config(): Promise<RunnerConfig> {
    return RunnerConfig.parse(await this.request('GET', '/runner/v1/config'));
  }

  /** Queues an event. It's sent within `flushIntervalMs`, or at once when `flushAtEvents` are queued. */
  emit(event: RunnerEvent): void {
    if (
      event.type === 'engine_graph' &&
      Buffer.byteLength(JSON.stringify(event.graph)) > MAX_ENGINE_GRAPH_BYTES
    ) {
      event = {
        type: 'error',
        kind: 'ours',
        step: 'emit',
        cause: `Dropped an engine graph over ${MAX_ENGINE_GRAPH_BYTES / 1024} KB`,
      };
    }
    // Over-limit strings are shortened with `…`, never refused (R10); only other violations are errors.
    let checked = RunnerEventSchema.safeParse(event);
    for (let i = 0; i < 20 && !checked.success; i++) {
      const fixed = shortenOverLimit(event, checked.error.issues);
      if (!fixed) break;
      event = fixed;
      checked = RunnerEventSchema.safeParse(event);
    }
    if (!checked.success) {
      log.error('dropped an invalid event', { type: event.type });
      event = {
        type: 'error',
        kind: 'ours',
        step: 'emit',
        cause: `Dropped an invalid ${event.type} event: ${checked.error.issues[0]?.message ?? 'invalid'}`.slice(0, 500),
      };
    }
    this.queue.push(event);
    if (this.queue.length >= this.flushAtEvents) {
      void this.flush().catch(() => {});
    } else if (!this.flushTimer && !this.stopped) {
      this.flushTimer = setTimeout(() => {
        this.flushTimer = null;
        void this.flush().catch(() => {});
      }, this.flushIntervalMs);
    }
  }

  /** Sends every queued event, retrying failed sends with backoff. Resolves once all are accepted. */
  async flush(): Promise<void> {
    if (this.flushTimer) {
      clearTimeout(this.flushTimer);
      this.flushTimer = null;
    }
    while (this.flushing) await this.flushing;
    if (this.queue.length === 0 && !this.pending) return;
    this.flushing = this.sendAll(false).finally(() => {
      this.flushing = null;
    });
    await this.flushing;
  }

  /** Sends an empty batch, unless something is being sent already. */
  async heartbeat(): Promise<void> {
    // Its own route: never queued behind an event batch (R10).
    await this.request('POST', '/runner/v1/heartbeat', {});
    this.lastSentAt = Date.now();
  }

  /**
   * Sends a heartbeat every `heartbeatMs` when nothing else was sent in that time. A paused
   * sandbox is frozen (timers too); after the resume one goes out at once (`SIGCONT`, or the
   * first tick, since nothing was sent for longer than `heartbeatMs`).
   */
  startHeartbeat(): void {
    if (this.heartbeatTimer || this.stopped) return;
    process.on('SIGCONT', this.onSigcont);
    const tick = Math.max(50, Math.min(this.heartbeatMs, 1000));
    this.heartbeatTimer = setInterval(() => {
      if (Date.now() - this.lastSentAt >= this.heartbeatMs)
        void this.heartbeat().catch(() => {});
    }, tick);
    this.heartbeatTimer.unref?.();
  }

  private async sendAll(allowEmpty: boolean): Promise<void> {
    for (;;) {
      if (!this.pending) {
        if (this.queue.length === 0 && !allowEmpty) return;
        this.pending = {
          seq: this.nextSeq++,
          events: this.queue.splice(0, MAX_EVENTS_PER_BATCH),
        };
      }
      allowEmpty = false;
      const batch = this.pending;
      try {
        await this.sendWithRetry(batch);
      } catch (err) {
        if (!(err instanceof RunnerApiError && err.status === 400)) throw err;
        // A batch the server refuses is dropped, never resent; an `ours` error says so (R10).
        this.pending = null;
        this.queue.push({
          type: 'error',
          kind: 'ours',
          step: 'events',
          cause: `The server refused an event batch (${batch.events.map((e) => e.type).join(', ').slice(0, 200)}): ${String(err.message).slice(0, 200)}`,
        });
        continue;
      }
      this.pending = null;
      this.lastSentAt = Date.now();
      if (this.queue.length === 0) return;
    }
  }

  private async sendWithRetry(batch: EventBatch): Promise<void> {
    let delay = this.minBackoffMs;
    for (;;) {
      try {
        await this.request('POST', '/runner/v1/events', batch);
        return;
      } catch (err) {
        if (
          err instanceof RunnerApiError &&
          (err.status === 410 || err.status === 401)
        )
          throw err;
        if (err instanceof RunnerApiError && err.status === 400) {
          // The server will never take this batch; retrying can't help.
          log.error('the server refused an event batch', {
            seq: batch.seq,
            status: err.status,
          });
          throw err;
        }
        if (this.stopped) throw err;
        log.warn('sending events failed, retrying', {
          seq: batch.seq,
          delayMs: delay,
          error: String(err),
        });
        await new Promise((r) => setTimeout(r, delay));
        delay = Math.min(delay * 2, this.maxBackoffMs);
      }
    }
  }

  /** Long-polls the unacknowledged commands, held open up to `waitSeconds`. */
  /** The commands; `onMeta` gets the rest of the answer (the server's clock and the AI reset time). */
  async pollCommands(
    waitSeconds: number,
    onMeta?: (meta: Omit<CommandsResponse, 'commands'>) => void,
  ): Promise<RunnerCommand[]> {
    const signal = AbortSignal.timeout((waitSeconds + 15) * 1000);
    const body = await this.request(
      'GET',
      `/runner/v1/commands?wait=${waitSeconds}`,
      undefined,
      signal,
    );
    const { commands, ...meta } = CommandsResponse.parse(body);
    onMeta?.(meta);
    return commands;
  }

  async ack(id: string, body?: { error: string }): Promise<void> {
    await this.request(
      'POST',
      `/runner/v1/commands/${encodeURIComponent(id)}/ack`,
      body,
    );
  }

  /** Answers a `sign_in_code` command: whether Claude Code accepted the code. `message` never holds the code. */
  async ackSignIn(id: string, result: SignInCodeAck): Promise<void> {
    await this.request(
      'POST',
      `/runner/v1/commands/${encodeURIComponent(id)}/ack`,
      result,
    );
  }

  /**
   * Streams a presigned URL (the checkpoint to restore) to `file`, never holding the body in
   * memory. `bytes` is the response's `content-length`, when it has one; `onResponse` gets it as
   * soon as the headers arrive, before the body is read.
   */
  async downloadToFile(
    url: string,
    file: string,
    opts: {
      signal?: AbortSignal;
      onResponse?: (bytes: number | null) => void;
    } = {},
  ): Promise<{ bytes: number | null }> {
    const res = await this.fetchFn(url, {
      method: 'GET',
      ...(opts.signal ? { signal: opts.signal } : {}),
    });
    if (!res.ok || !res.body)
      throw new RunnerApiError(res.status, await res.text(), 'download');
    const len = Number(res.headers.get('content-length'));
    const bytes = Number.isFinite(len) && len > 0 ? len : null;
    opts.onResponse?.(bytes);
    await pipeline(
      Readable.fromWeb(res.body as never),
      createWriteStream(file),
      opts.signal ? { signal: opts.signal } : {},
    );
    return { bytes };
  }

  /**
   * Opens the sandbox's one download window (the hosts runtime versions the image lacks come
   * from). False when the server refuses: the window was used already, or the sandbox is too old.
   */
  async openDownloads(): Promise<boolean> {
    try {
      await this.request('POST', '/runner/v1/downloads/open', {});
      return true;
    } catch (err) {
      if (err instanceof RunnerApiError && err.status === 409) return false;
      throw err;
    }
  }

  /** Closes the download window for good; `saved`: the run's versions were uploaded (`toolchain`). */
  async closeDownloads(saved: boolean): Promise<void> {
    await this.request('POST', '/runner/v1/downloads/close', { saved });
  }

  /** Asks for a presigned URL, then `PUT`s `body` there. Returns the object's key. */
  async upload(
    input: UploadRequest,
    body: Buffer | Readable,
    opts: { size?: number } = {},
  ): Promise<{ key: string }> {
    if (this.stale) throw new RunnerApiError(410, 'stale_sandbox', 'upload');
    const { url, key } = UploadResponse.parse(
      await this.request('POST', '/runner/v1/uploads', input),
    );
    // A stream goes out as it is read (its size is known, as a presigned PUT needs one).
    const res = await this.fetchFn(
      url,
      Buffer.isBuffer(body)
        ? {
            method: 'PUT',
            headers: { 'content-type': 'application/octet-stream' },
            body: new Uint8Array(body),
          }
        : ({
            method: 'PUT',
            headers: {
              'content-type': 'application/octet-stream',
              ...(opts.size === undefined
                ? {}
                : { 'content-length': String(opts.size) }),
            },
            body: Readable.toWeb(body) as never,
            duplex: 'half',
          } as RequestInit),
    );
    if (!res.ok)
      throw new RunnerApiError(res.status, await res.text(), 'upload');
    return { key };
  }
}

/** Cuts every string a `too_big` issue points at down to its maximum, ending in `…`. */
function shortenOverLimit(
  event: RunnerEvent,
  issues: ReadonlyArray<{
    code: string;
    path: ReadonlyArray<PropertyKey>;
    maximum?: unknown;
    origin?: string;
    type?: string;
  }>,
): RunnerEvent | null {
  const copy = structuredClone(event) as unknown as Record<string, unknown>;
  let changed = false;
  for (const issue of issues) {
    if (issue.code !== 'too_big' || typeof issue.maximum !== 'number') continue;
    if ((issue.origin ?? issue.type) !== 'string') continue;
    let parent: unknown = copy;
    for (const key of issue.path.slice(0, -1))
      parent = (parent as Record<PropertyKey, unknown>)?.[key];
    const last = issue.path[issue.path.length - 1];
    if (last === undefined || typeof parent !== 'object' || parent === null)
      continue;
    const rec = parent as Record<PropertyKey, unknown>;
    const value = rec[last];
    if (typeof value !== 'string' || value.length <= issue.maximum) continue;
    rec[last] =
      issue.maximum <= 1
        ? value.slice(0, issue.maximum)
        : `${value.slice(0, issue.maximum - 1)}…`;
    changed = true;
  }
  return changed ? (copy as unknown as RunnerEvent) : null;
}
