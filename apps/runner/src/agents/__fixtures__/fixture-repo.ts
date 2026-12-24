import { execFileSync } from 'node:child_process';
import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';

const FILES: Record<string, string> = {
  'package.json': '{"name":"fixture","private":true}\n',
  'README.md': '# Fixture app\n',
  'apps/client/src/pages/run/RunPage.tsx': 'export function RunPage() {\n  return <main>Run</main>;\n}\n',
  'apps/client/src/pages/run/NotesPill.tsx': 'export const NotesPill = () => null;\n',
  'apps/client/src/pages/run/phone.css': 'main { padding: 16px; }\n',
  'apps/client/src/media/export.ts': 'export const exportDemo = () => {};\n',
  'apps/client/src/onboarding/Intro.tsx': 'export const Intro = () => null;\n',
  'apps/server/src/routes/runs.ts': 'export const runs = () => [];\n',
  'apps/server/src/routes/v1.ts': "export const v1 = '/api';\n",
  'apps/server/src/reporting/slice-prs.ts': 'export const reportSlicePrs = () => {};\n',
};

/** A temp git repo shaped like a small client + server app, for the gated real-planner runs. */
export function buildFixtureRepo(dir: string): string {
  const git = (...args: string[]) =>
    execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', '-c', 'commit.gpgsign=false', ...args], {
      cwd: dir,
      encoding: 'utf8',
    }).trim();
  git('init', '-q', '-b', 'main');
  for (const [path, content] of Object.entries(FILES)) {
    mkdirSync(dirname(join(dir, path)), { recursive: true });
    writeFileSync(join(dir, path), content);
  }
  git('add', '.');
  git('commit', '-qm', 'init');
  return dir;
}
