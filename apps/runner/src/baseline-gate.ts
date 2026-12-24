import { spawn } from 'node:child_process';
import { newFailures, parseFailingTests } from './baseline.js';

/**
 * Wraps one validation command (`node baseline-gate.js -- <command>`) so it passes when it fails
 * nothing outside the baseline in `GX_BASELINE_FAILURES` (base64 of a JSON list of names). The
 * engine's own config is strict, so the baseline travels in the command, not in a config key.
 */

function baselineFromEnv(): string[] {
  try {
    const list: unknown = JSON.parse(
      Buffer.from(process.env.GX_BASELINE_FAILURES ?? '', 'base64').toString(
        'utf8',
      ),
    );
    return Array.isArray(list) ? list.map(String) : [];
  } catch {
    return [];
  }
}

function secretsFromEnv(): Record<string, string[]> {
  try {
    const map: unknown = JSON.parse(
      Buffer.from(process.env.GX_BASELINE_SECRETS ?? '', 'base64').toString('utf8'),
    );
    return map && typeof map === 'object' ? (map as Record<string, string[]>) : {};
  } catch {
    return {};
  }
}

function main(): void {
  const dash = process.argv.indexOf('--');
  const command = dash >= 0 ? process.argv.slice(dash + 1).join(' ') : '';
  if (!command) {
    process.stderr.write('baseline-gate: no command\n');
    process.exit(2);
  }
  const baseline = baselineFromEnv();
  let output = '';
  const child = spawn('bash', ['-lc', command], {
    stdio: ['inherit', 'pipe', 'pipe'],
  });
  const tee = (stream: NodeJS.WriteStream) => (chunk: Buffer) => {
    stream.write(chunk);
    output += chunk.toString('utf8');
  };
  child.stdout.on('data', tee(process.stdout));
  child.stderr.on('data', tee(process.stderr));
  child.on('error', (err) => {
    process.stderr.write(`${err.message}\n`);
    process.exit(1);
  });
  child.on('close', (code, signal) => {
    if (code === 0) process.exit(0);
    const ids = parseFailingTests(output);
    const failing = ids.length > 0 ? ids : [command];
    const secrets = secretsFromEnv();
    // A command-level entry skipped for a missing secret covers the command only while its output
    // still points at that secret: any other unparsed failure of the command counts as new.
    const known = baseline.filter((name) => {
      const needs = secrets[name] ?? [];
      return ids.length > 0 || needs.length === 0 || needs.some((s) => output.includes(s));
    });
    const outside = signal
      ? failing
      : newFailures(
          failing,
          known.map((name) => ({ name, secrets: [] })),
        );
    if (outside.length === 0) {
      process.stdout.write(
        `\n${failing.length} ${failing.length === 1 ? 'test' : 'tests'} already failed before the run, nothing new fails.\n`,
      );
      process.exit(0);
    }
    process.exit(code ?? 1);
  });
}

main();
