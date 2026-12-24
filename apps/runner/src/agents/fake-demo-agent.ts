import { existsSync } from 'node:fs';
import { appendFile, mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import type { DemoManifest } from '@graph-execution-cloud/contracts';
import { git } from '../git.js';
import type { FakeScenario } from './scenario.js';
import {
  DEMO_FILE,
  DemoAgentError,
  type DemoAgent,
  type DemoInput,
  type TrackedSpawn,
} from './types.js';

/** What the fake agent writes in `.gx/demo.md`: the same text every time, so a rerun changes nothing. */
export function fakeDemoFile(fullName: string): string {
  return [
    `# How gx starts ${fullName}`,
    '',
    '- Start: `npm run dev`, then wait until http://localhost:3000/health answers 200.',
    '- Log in as the test user `demo@example.com`; the password is the `DEMO_PASSWORD` test secret.',
    '- Payments are mocked with a stub server on port 4010.',
    '',
  ].join('\n');
}

function abortableSleep(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    if (signal.aborted) return resolve();
    const timer = setTimeout(resolve, ms);
    signal.addEventListener('abort', () => (clearTimeout(timer), resolve()), {
      once: true,
    });
  });
}

/**
 * Deterministic demo agent, scripted by the scenario's `demo` (see `FakeDemo`; a slice's demo
 * with `demo.slices[<seq>]` over it). Without one it finds nothing to show. `sleep.pid` in the work folder holds the pid of the `timeout` scenario's
 * process, for tests.
 */
export class FakeDemoAgent implements DemoAgent {
  /** `generation`: the demo sandbox's attempt, for the scenario's `demoFails`. */
  constructor(
    private readonly scenario: FakeScenario | null = null,
    private readonly generation = 1,
  ) {}

  async record(
    input: DemoInput,
    opts: { workDir: string; signal: AbortSignal; spawn: TrackedSpawn },
  ): Promise<DemoManifest> {
    if (this.generation <= (this.scenario?.demoFails ?? 0))
      throw new DemoAgentError('agent_failed', 'fake demo failure');
    const base = this.scenario?.demo;
    // A slice's demo (a sliced run): the scenario's demo with that slice's changes.
    const demo =
      base && input.slice
        ? { ...base, ...(base.slices?.[String(input.slice.seq)] ?? {}) }
        : base;
    if (!demo)
      throw new DemoAgentError(
        'nothing_to_show',
        'The change has no UI, API or command to show.',
      );
    const result = demo.result ?? 'recorded';

    for (const repo of input.repos) {
      const mode =
        demo.demoFile ??
        (existsSync(join(repo.dir, DEMO_FILE)) ? 'keep' : 'write');
      if (mode === 'write') {
        await mkdir(join(repo.dir, '.gx'), { recursive: true });
        await writeFile(join(repo.dir, DEMO_FILE), fakeDemoFile(repo.fullName));
      }
    }
    const first = input.repos[0];
    if (demo.editAppFile && first) {
      const tracked = (await git(['ls-files'], { cwd: first.dir }))
        .split('\n')
        .find((f) => f && !f.startsWith('.gx/'));
      if (tracked)
        await appendFile(
          join(first.dir, tracked),
          '\n// changed by the demo agent\n',
        );
      await writeFile(
        join(first.dir, 'demo-scratch.txt'),
        'scratch notes of the demo agent\n',
      );
    }

    if (demo.seconds) await abortableSleep(demo.seconds * 1000, opts.signal);

    switch (result) {
      case 'app_not_started':
        throw new DemoAgentError(
          'app_not_started',
          '`npm run dev` exited: port 3000 in use',
        );
      case 'agent_failed':
        throw new DemoAgentError(
          'agent_failed',
          'The demo agent stopped without a manifest.',
        );
      case 'nothing_to_show':
        throw new DemoAgentError(
          'nothing_to_show',
          'The change has no UI, API or command to show.',
        );
      case 'timeout': {
        const child = opts.spawn('sleep', ['600'], { cwd: opts.workDir });
        await writeFile(join(opts.workDir, 'sleep.pid'), String(child.pid));
        await new Promise<void>((resolve) => {
          if (opts.signal.aborted) return resolve();
          opts.signal.addEventListener('abort', () => resolve(), {
            once: true,
          });
        });
        throw new DemoAgentError('agent_failed', 'Stopped.');
      }
      default:
        break;
    }

    const secret =
      input.repos
        .flatMap((r) => Object.values(r.secrets))
        .find((v) => v.length >= 6) ?? null;
    const manifest: DemoManifest = {
      plan: `${input.slice ? `Slice ${input.slice.seq} (${input.slice.title}). ` : ''}Show ${input.tasks.map((t) => t.title).join(', ') || 'the change'}: the new endpoint and the migration.`,
      videos: [],
      api: [],
      cli: [],
      mocked: demo.mocked ?? [],
      problems: demo.problems ?? [],
    };
    if (demo.ui || result === 'secret_in_video') {
      const flows = typeof demo.ui === 'number' ? demo.ui : 1;
      for (let n = 1; n <= flows; n++) {
        const file = `flow-${n}.webm`;
        await writeFile(join(opts.workDir, file), 'fake webm bytes');
        const seen =
          result === 'secret_in_video' && secret
            ? `Signed in as demo@example.com\nAPI key: ${secret}\n`
            : 'Settings\nAPI keys\nAdd key\n';
        await writeFile(join(opts.workDir, `${file}.ocr.txt`), seen);
        manifest.videos.push({
          title:
            n === 1
              ? 'Add an API key from Settings'
              : `Add an API key from Settings (flow ${n})`,
          file,
        });
      }
    }
    if (demo.api ?? true) {
      manifest.api.push({
        title: 'Create an API key',
        request: {
          method: 'POST',
          url: 'http://localhost:3000/api/keys',
          headers: {
            Authorization: `Bearer ${secret ?? 'demo-session-token'}`,
            cookie: 'session=abc123',
            'content-type': 'application/json',
          },
          body: JSON.stringify({ name: 'CI', echo: secret }),
        },
        response: {
          status: 201,
          headers: {
            'content-type': 'application/json',
            'Set-Cookie': 'session=def456; HttpOnly',
          },
          body: JSON.stringify({
            id: 'key_1',
            name: 'CI',
            token: secret ?? 'gx_k_1',
          }),
        },
      });
    }
    if (demo.cli ?? true) {
      manifest.cli.push({
        title: 'Run the migration',
        command: 'npm run migrate',
        output: 'Applied 0002_api_keys\nDone in 0.4s',
      });
    }
    return manifest;
  }
}
