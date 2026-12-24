import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';

/**
 * Agents share a Codex subscription run's sandbox (R4): nothing in the runner, its prompts or its
 * kits may kill processes by name or by port, which would stop another agent's work. Processes are
 * stopped only by the group that started them (`gx-app.mjs stop`, the process trackers).
 */

const SRC = fileURLToPath(new URL('.', import.meta.url));
const SELF = fileURLToPath(import.meta.url);
// Spelled in parts, so this file itself has none of the words it looks for.
const FORBIDDEN = new RegExp(
  [`\\bp${'kill'}\\b`, `fu${'ser'} -k`, `ls${'of'}[^\\n]*\\|\\s*xargs kill`, `kill${'all'}`].join('|'),
);

function files(dir: string): string[] {
  return readdirSync(dir).flatMap((name) => {
    const path = join(dir, name);
    return statSync(path).isDirectory() ? files(path) : [path];
  });
}

describe('no kill by name or port', () => {
  it('appears nowhere in apps/runner/src', () => {
    const found = files(SRC)
      .filter((f) => f !== SELF)
      .flatMap((f) =>
        readFileSync(f, 'utf8')
          .split('\n')
          .flatMap((line, i) => (FORBIDDEN.test(line) ? [`${relative(SRC, f)}:${i + 1}: ${line.trim()}`] : [])),
      );
    expect(found).toEqual([]);
  });

  it('catches each form', () => {
    for (const line of [`p${'kill'} -f vite`, `fu${'ser'} -k 3000/tcp`, `ls${'of'} -ti :3000 | xargs kill`, `kill${'all'} node`])
      expect(FORBIDDEN.test(line)).toBe(true);
    expect(FORBIDDEN.test('process.kill(-pgid, "SIGTERM")')).toBe(false);
  });
});
