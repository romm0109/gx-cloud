import { parseArgs } from 'node:util';

type Options = NonNullable<Parameters<typeof parseArgs>[0]>['options'];

const NEGATIVE_NUMBER = /^-(\d|\.\d)/;

/**
 * Parses a script's arguments (`argv` without node and the script; pnpm's leading `--` is
 * dropped) with `parseArgs` in strict mode.
 *
 * `parseArgs` rejects `--hours -2` as ambiguous, since a value starting with `-` looks like an
 * option. A string option followed by a negative number is joined first (`--hours=-2`), so both
 * spellings work. Any other value starting with `-` is still rejected.
 */
export function parseCliArgs<T extends Options>(
  argv: readonly string[],
  options: T,
) {
  const args = argv[0] === '--' ? argv.slice(1) : [...argv];
  const joined: string[] = [];
  for (let i = 0; i < args.length; i++) {
    const arg = args[i]!;
    const next = args[i + 1];
    const name =
      arg.startsWith('--') && !arg.includes('=') ? arg.slice(2) : undefined;
    if (
      name !== undefined &&
      options?.[name]?.type === 'string' &&
      next !== undefined &&
      NEGATIVE_NUMBER.test(next)
    ) {
      joined.push(`${arg}=${next}`);
      i++;
    } else {
      joined.push(arg);
    }
  }
  return parseArgs({ args: joined, options, strict: true }).values;
}
