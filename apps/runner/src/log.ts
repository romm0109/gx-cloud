import { redact } from '@graph-execution-cloud/shared';

/** The runner's log: one JSON line per entry on stderr, with every known secret value hidden. */

type Level = 'debug' | 'info' | 'warn' | 'error';
const ORDER: Record<Level, number> = {
  debug: 10,
  info: 20,
  warn: 30,
  error: 40,
};

let secrets: string[] = [];
let minLevel: Level =
  (process.env.GX_LOG_LEVEL as Level) in ORDER
    ? (process.env.GX_LOG_LEVEL as Level)
    : 'info';

/** Values hidden from every later log line (the run token, the repos' test secrets). */
export function setLogSecrets(values: string[]): void {
  secrets = values.filter((v) => v.length >= 4);
}

export function setLogLevel(level: Level): void {
  minLevel = level;
}

function write(
  level: Level,
  msg: string,
  data?: Record<string, unknown>,
): void {
  if (ORDER[level] < ORDER[minLevel]) return;
  const line = JSON.stringify({
    time: new Date().toISOString(),
    level,
    msg,
    ...data,
  });
  process.stderr.write(`${secrets.length ? redact(line, secrets) : line}\n`);
}

export const log = {
  debug: (msg: string, data?: Record<string, unknown>) =>
    write('debug', msg, data),
  info: (msg: string, data?: Record<string, unknown>) =>
    write('info', msg, data),
  warn: (msg: string, data?: Record<string, unknown>) =>
    write('warn', msg, data),
  error: (msg: string, data?: Record<string, unknown>) =>
    write('error', msg, data),
};
