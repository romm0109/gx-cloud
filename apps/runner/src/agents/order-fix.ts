import type { PlanChange } from '@graph-execution-cloud/contracts';

/**
 * Whether a decision only fixes the order of the tasks: an `adjust_plan` whose every change sets
 * dependencies and nothing else. The order is ours to get right, so it never needs the user and
 * applies under any autonomy.
 */
export function isOrderFix(d: {
  action: string;
  planChanges: PlanChange[];
}): boolean {
  return (
    d.action === 'adjust_plan' &&
    d.planChanges.length > 0 &&
    d.planChanges.every(
      (c) =>
        c.op === 'edit' &&
        c.dependsOn !== undefined &&
        c.title === undefined &&
        c.spec === undefined,
    )
  );
}
