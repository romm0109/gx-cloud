import { ActivityTracker } from '@graph-execution-cloud/shared';

/** The server keeps at most this many characters of a task's activity. */
const MAX_ACTIVITY_CHARS = 300;

export interface RelayedActivity {
  type: 'task_activity';
  engineTaskId: string;
  activity: string;
}

interface TaskRelay {
  /** The step-level activity last sent for the task (`Coding`), or null: nothing is relayed. */
  base: string | null;
  tracker: ActivityTracker;
  /** The phrase last sent, to send only changes. */
  sent: string | null;
  /** When the last relayed activity was sent (ms). */
  sentAt: number;
  /** Lines arrived since the phrase was last worked out. */
  dirty: boolean;
}

/**
 * Turns a task's agent log lines into a live activity line, `<step> · <latest action>`
 * (`Coding · Running pnpm typecheck`), sent as `task_activity` without a `step`, so the run's
 * Activity feed doesn't change. It sends only changes, at most one per task every
 * `minIntervalMs`. The phrase is worked out on a timer, not on every line, so a busy log costs
 * one parse per tick.
 */
export class ActivityRelay {
  private readonly tasks = new Map<string, TaskRelay>();
  private timer: ReturnType<typeof setInterval> | null = null;
  private readonly now: () => number;
  private readonly minIntervalMs: number;
  private readonly tickMs: number;

  constructor(
    private readonly emit: (e: RelayedActivity) => void,
    opts: { now?: () => number; minIntervalMs?: number; tickMs?: number } = {},
  ) {
    this.now = opts.now ?? (() => Date.now());
    this.minIntervalMs = opts.minIntervalMs ?? 2000;
    this.tickMs = opts.tickMs ?? 1000;
  }

  /**
   * The step-level activity just sent for the task (`Coding`, `Merging`), or null for a state
   * with none (a finished task): relaying stops until the next one. The latest action is
   * forgotten, so the new step starts from its own lines.
   */
  setBase(engineTaskId: string, base: string | null): void {
    const t = this.task(engineTaskId);
    t.base = base;
    t.tracker.reset();
    t.sent = null;
    t.dirty = false;
  }

  /** One line of the task's agent log, as the transcript stores it. */
  line(engineTaskId: string, line: { text: string; source?: string }): void {
    const t = this.task(engineTaskId);
    t.tracker.push(line);
    if (t.base === null) return;
    t.dirty = true;
    this.schedule();
  }

  /** Sends the activity of every task whose phrase changed and whose interval has passed. */
  flush(): void {
    const now = this.now();
    for (const [id, t] of this.tasks) {
      if (!t.dirty || t.base === null) continue;
      if (t.sent !== null && now - t.sentAt < this.minIntervalMs) continue;
      t.dirty = false;
      const phrase = t.tracker.latest();
      if (phrase === null || phrase === t.sent) continue;
      t.sent = phrase;
      t.sentAt = now;
      this.emit({
        type: 'task_activity',
        engineTaskId: id,
        activity: [...`${t.base} · ${phrase}`]
          .slice(0, MAX_ACTIVITY_CHARS)
          .join(''),
      });
    }
    if (![...this.tasks.values()].some((t) => t.dirty && t.base !== null))
      this.stop();
  }

  /** Stops the timer; pending phrases are dropped. */
  stop(): void {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
  }

  private schedule(): void {
    if (this.timer) return;
    this.timer = setInterval(() => this.flush(), this.tickMs);
    this.timer.unref?.();
  }

  private task(id: string): TaskRelay {
    let t = this.tasks.get(id);
    if (!t) {
      t = {
        base: null,
        tracker: new ActivityTracker(),
        sent: null,
        sentAt: 0,
        dirty: false,
      };
      this.tasks.set(id, t);
    }
    return t;
  }
}
