export interface Clock {
  now(): Date;
}

export const systemClock: Clock = {
  now: () => new Date(),
};

export class TestClock implements Clock {
  private current: Date;

  constructor(start: Date = new Date('2026-11-19T12:00:00Z')) {
    this.current = new Date(start);
  }

  now(): Date {
    return new Date(this.current);
  }

  set(d: Date): void {
    this.current = new Date(d);
  }

  advance(ms: number): void {
    this.current = new Date(this.current.getTime() + ms);
  }
}

/** The system clock plus an offset that `advance` moves forward (dev server only). */
export class OffsetClock implements Clock {
  private offsetMs: number;

  /** `startAt`: the clock reads this now and runs on from there (a restarted e2e server). */
  constructor(startAt?: Date) {
    this.offsetMs = startAt ? startAt.getTime() - Date.now() : 0;
  }

  now(): Date {
    return new Date(Date.now() + this.offsetMs);
  }

  advance(ms: number): void {
    this.offsetMs += ms;
  }
}

/** A clock whose time can be moved forward by hand. */
export const isAdvanceable = (
  c: Clock,
): c is Clock & { advance(ms: number): void } =>
  typeof (c as { advance?: unknown }).advance === 'function';
