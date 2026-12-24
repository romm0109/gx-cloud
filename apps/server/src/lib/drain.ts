/**
 * Responses held open on purpose (SSE streams, the runner's command long poll) register a
 * closer here. On shutdown `drainAll()` ends them all so `app.close()` doesn't wait on them
 * (PRD R6). Process-wide and dependency-free; `app.close()` never drains by itself.
 */

const closers = new Set<{ fn: () => void }>();
let draining = false;

/**
 * Registers `fn` to end a held response on shutdown; returns its unregister function.
 * When draining already started, calls `fn` at once.
 */
export function onDrain(fn: () => void): () => void {
  if (draining) {
    call(fn);
    return () => {};
  }
  const entry = { fn };
  closers.add(entry);
  return () => {
    closers.delete(entry);
  };
}

/** Starts draining: calls every registered closer once and returns how many it called. */
export function drainAll(): number {
  draining = true;
  const all = [...closers];
  closers.clear();
  for (const { fn } of all) call(fn);
  return all.length;
}

/** Forgets every closer and the draining state (tests). */
export function resetDrain(): void {
  closers.clear();
  draining = false;
}

function call(fn: () => void): void {
  try {
    fn();
  } catch {
    /* one closer must not stop the others */
  }
}
