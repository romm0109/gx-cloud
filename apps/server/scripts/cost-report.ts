import { costReport, costReportForRun } from '../src/modules/usage/cost-report.js';
import { parse, runScript } from './run-deps.js';

const v = parse({ days: { type: 'string' }, run: { type: 'string' } });
const days = v.days === undefined ? 30 : Number(v.days);
if (!Number.isInteger(days) || days < 1) {
  console.error('Usage: cost-report [--days <n>] [--run <run_id>]');
  process.exit(1);
}
await runScript(async ({ config, db, clock }) => {
  const opts = { now: clock.now(), sandboxHourUsd: config.SANDBOX_HOUR_USD };
  return v.run
    ? (await costReportForRun(db, v.run, opts)).text
    : (await costReport(db, { ...opts, days })).text;
});
