import type { BaselineFailure } from '@graph-execution-cloud/contracts';

/**
 * Tests that already failed on the untouched repo (R7). A validation run passes when it fails
 * nothing outside this baseline.
 */

/** Strips a trailing duration or ANSI colour so the same test gets the same id on every run. */
function cleanId(raw: string): string {
  return raw
    .replace(/\u001b\[[0-9;]*m/g, '')
    .replace(/\s+\(?\d+(\.\d+)?\s?m?s\)?$/, '')
    .replace(/\s+-\s.*$/, '')
    .trim();
}

/**
 * The failing test ids in a test command's output, for the runners we know (vitest, jest, pytest,
 * go test). Empty when none is recognised: the caller then uses the whole command.
 */
export function parseFailingTests(output: string): string[] {
  const ids = new Set<string>();
  for (const line of output.split('\n')) {
    const text = line.replace(/\u001b\[[0-9;]*m/g, '').trim();
    let m: RegExpExecArray | null;
    if ((m = /^FAIL\s+(\S.*)$/.exec(text))) ids.add(cleanId(m[1]!));
    else if ((m = /^FAILED\s+(\S+::\S+)/.exec(text))) ids.add(cleanId(m[1]!));
    else if ((m = /^--- FAIL:\s+(\S+)/.exec(text))) ids.add(m[1]!);
  }
  ids.delete('');
  return [...ids].sort();
}

/** Names of the failures outside the baseline (what makes a validation run fail). */
export function newFailures(
  failing: string[],
  baseline: BaselineFailure[],
): string[] {
  const known = new Set(baseline.map((b) => b.name));
  return failing.filter((name) => !known.has(name));
}

/** The baseline merged by name (a name seen twice keeps the union of its secrets). */
export function mergeBaseline(list: BaselineFailure[]): BaselineFailure[] {
  const byName = new Map<string, Set<string>>();
  for (const b of list) {
    const set = byName.get(b.name) ?? new Set<string>();
    for (const s of b.secrets) set.add(s);
    byName.set(b.name, set);
  }
  return [...byName].map(([name, secrets]) => ({
    name,
    secrets: [...secrets].sort(),
  }));
}
