import { grantHours } from '../src/modules/usage/grant-hours.js';
import { parse, runScript } from './run-deps.js';

const USAGE =
  'Usage: grant-hours --email <email> --hours <number, may be negative> [--reason <text>]';

const v = parse({
  email: { type: 'string' },
  hours: { type: 'string' },
  reason: { type: 'string' },
});
const hours = Number(v.hours);
if (!v.email || v.hours === undefined || !Number.isFinite(hours) || hours === 0) {
  console.error(USAGE);
  process.exit(1);
}
await runScript(async (deps) =>
  (await grantHours(deps, { email: v.email!, hours, reason: v.reason ?? null })).text,
);
