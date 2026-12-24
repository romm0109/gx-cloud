import type { TaskState } from '@graph-execution-cloud/contracts';

/**
 * A task's current step as the client shows it, from its state and how many check rounds it has
 * had (`Checks round N` / `Fix round N` in the transcript). `rounds` is the count after entering
 * `state`: entering `validating` starts a round, a `running` after a round is its fix.
 */
export function stepText(state: TaskState, rounds: number): string | null {
  if (state === 'running')
    return rounds === 0 ? 'Coding' : `Fixing the review findings round ${rounds}`;
  if (state === 'validating') return `Running the checks round ${rounds}`;
  if (state === 'merging') return 'Merging';
  return null;
}

/** Follows one task's states and gives the step each change starts. */
export class StepTracker {
  private readonly rounds = new Map<string, number>();

  /** The step for the task entering `state`, or null when that isn't a step. */
  enter(id: string, state: TaskState): string | null {
    if (state === 'validating') this.rounds.set(id, (this.rounds.get(id) ?? 0) + 1);
    else if (state === 'not_started' || state === 'merged' || state === 'not_done' || state === 'dropped')
      this.rounds.delete(id);
    return stepText(state, this.rounds.get(id) ?? 0);
  }
}
