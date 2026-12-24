/**
 * An unbounded async queue: `push` never blocks or drops, the consumer reads it with
 * `for await`. `end()` finishes the iteration once every queued item has been read; `fail(err)`
 * makes the iteration throw `err` once every queued item has been read.
 */
export class AsyncQueue<T> implements AsyncIterable<T> {
  private items: T[] = [];
  private waiters: {
    resolve: (r: IteratorResult<T>) => void;
    reject: (err: unknown) => void;
  }[] = [];
  private ended = false;
  private failure: { err: unknown } | null = null;

  push(item: T): void {
    if (this.ended) return;
    const waiter = this.waiters.shift();
    if (waiter) waiter.resolve({ value: item, done: false });
    else this.items.push(item);
  }

  end(): void {
    this.ended = true;
    for (const w of this.waiters.splice(0))
      w.resolve({ value: undefined, done: true });
  }

  /** Ends the queue with an error the consumer sees (after what was queued before). */
  fail(err: unknown): void {
    if (this.ended) return;
    this.ended = true;
    this.failure = { err };
    for (const w of this.waiters.splice(0)) w.reject(err);
  }

  get isEnded(): boolean {
    return this.ended;
  }

  [Symbol.asyncIterator](): AsyncIterator<T> {
    return {
      next: () => {
        if (this.items.length > 0)
          return Promise.resolve({ value: this.items.shift()!, done: false });
        if (this.failure) return Promise.reject(this.failure.err);
        if (this.ended)
          return Promise.resolve({ value: undefined, done: true });
        return new Promise((resolve, reject) =>
          this.waiters.push({ resolve, reject }),
        );
      },
    };
  }
}
