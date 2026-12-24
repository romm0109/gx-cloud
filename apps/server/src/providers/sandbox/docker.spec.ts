import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DockerSandboxProvider, type DockerExec } from './docker.js';

/** A stand-in for the docker CLI: containers by name, and every call. */
function fakeDocker() {
  const containers = new Map<
    string,
    { status: string; labels: Record<string, string>; logs: string }
  >();
  const calls: { args: string[]; env?: Record<string, string> }[] = [];
  const missing = (name: string) =>
    new Error(`docker failed: Error: No such container: ${name}`);
  const exec: DockerExec = async (args, env) => {
    calls.push({ args, env });
    const [cmd, ...rest] = args;
    const last = rest.at(-1)!;
    switch (cmd) {
      case 'run': {
        const name = rest[rest.indexOf('--name') + 1]!;
        const labels: Record<string, string> = {};
        rest.forEach((a, i) => {
          if (a === '--label') {
            const [k, v] = rest[i + 1]!.split('=');
            labels[k!] = v!;
          }
        });
        containers.set(name, {
          status: 'running',
          labels,
          logs: 'runner said hello\n',
        });
        return 'abc123\n';
      }
      case 'inspect': {
        const c = containers.get(last);
        if (!c) throw missing(last);
        return `${c.status}\n`;
      }
      case 'pause':
      case 'unpause': {
        const c = containers.get(last)!;
        c.status = cmd === 'pause' ? 'paused' : 'running';
        return '';
      }
      case 'logs': {
        const c = containers.get(last);
        if (!c) throw missing(last);
        return c.logs;
      }
      case 'rm':
        if (!containers.delete(last)) throw missing(last);
        return '';
      case 'ps':
        return [...containers]
          .map(
            ([n, c]) =>
              // A container made before the job labels has none: empty fields.
              `${n}\t${c.labels.gx_run_id}\t${c.labels.gx_generation}\t${c.labels.gx_job ?? ''}\t${c.labels.gx_slice ?? ''}`,
          )
          .join('\n');
      default:
        throw new Error(`unexpected docker ${cmd}`);
    }
  };
  return { exec, containers, calls };
}

const RUN = '0190a000-0000-7000-8000-000000000001';
const spec = (generation = 1) => ({
  runId: RUN,
  generation,
  env: {
    GX_RUN_TOKEN: 'gxr_secret_token',
    GX_API_URL: 'http://localhost:4200',
    GX_GIT_URL: 'http://127.0.0.1:8080/git',
    HTTPS_PROXY: 'http://gx:gxr_secret_token@localhost:8081',
    ENGINE: 'real',
  },
  allowOut: ['localhost'],
  maxLifetimeSeconds: 172_800,
  resources: { cpu: 2048, memoryMb: 4096, diskGb: 20 },
});

let logDir: string;
beforeEach(() => {
  logDir = mkdtempSync(join(tmpdir(), 'gx-docker-logs-'));
});
afterEach(() => rmSync(logDir, { recursive: true, force: true }));

describe('DockerSandboxProvider', () => {
  it('runs the image as the sandbox user, labelled with the run, and points localhost at the host', async () => {
    const d = fakeDocker();
    const provider = new DockerSandboxProvider({
      image: 'gx-runner:dev',
      logDir,
      exec: d.exec,
    });
    const { providerId, logRef } = await provider.create(spec());
    expect(providerId).toBe(`gx-${RUN}-g1`);
    expect(logRef).toBe(join(logDir, `gx-${RUN}-g1.log`));

    const { args, env } = d.calls[0]!;
    expect(args.slice(0, 3)).toEqual(['run', '--detach', '--name']);
    expect(args).toEqual(
      expect.arrayContaining([
        '--label',
        `gx_run_id=${RUN}`,
        '--label',
        'gx_generation=1',
        '--label',
        'gx_job=main',
      ]),
    );
    expect(args).toEqual(
      expect.arrayContaining([
        '--user',
        'user',
        '--add-host',
        'host.docker.internal:host-gateway',
      ]),
    );
    expect(args.slice(-4)).toEqual([
      'gx-runner:dev',
      'sh',
      '-c',
      'exec timeout --signal=TERM --kill-after=60 172800 node /opt/gx/runner/main.js',
    ]);
    // The token reaches the container through the environment, never the command line.
    expect(args.join(' ')).not.toContain('gxr_secret_token');
    expect(env).toEqual({
      GX_WORKDIR: '/home/user/work',
      GX_RUN_TOKEN: 'gxr_secret_token',
      GX_API_URL: 'http://host.docker.internal:4200',
      GX_GIT_URL: 'http://host.docker.internal:8080/git',
      HTTPS_PROXY: 'http://gx:gxr_secret_token@localhost:8081'.replace(
        'localhost',
        'host.docker.internal',
      ),
      ENGINE: 'real',
    });
  });

  it('finds, pauses, resumes and lists containers, and treats a missing one as missing', async () => {
    const d = fakeDocker();
    const provider = new DockerSandboxProvider({
      image: 'img',
      logDir,
      exec: d.exec,
    });
    const { providerId } = await provider.create(spec());
    expect(await provider.findByTags(RUN, 1)).toEqual({
      providerId,
      state: 'running',
    });
    expect(await provider.findByTags(RUN, 2)).toBeNull();

    await provider.pause(providerId);
    expect(await provider.state(providerId)).toBe('paused');
    await provider.resume(providerId);
    expect(await provider.state(providerId)).toBe('running');

    d.containers.get(providerId)!.status = 'exited';
    expect(await provider.state(providerId)).toBe('stopped');
    const slice = await provider.create({ ...spec(), job: 'slice', slot: 'slice-uuid-1' });
    d.containers.set('gx-old-g1', {
      status: 'running',
      labels: { gx_run_id: 'old', gx_generation: '1' },
      logs: '',
    });
    expect(await provider.list()).toEqual([
      { providerId, runId: RUN, generation: 1, job: 'main', sliceId: null },
      {
        providerId: slice.providerId,
        runId: RUN,
        generation: 1,
        job: 'slice',
        sliceId: 'slice-uuid-1',
      },
      { providerId: 'gx-old-g1', runId: 'old', generation: 1, job: null, sliceId: null },
    ]);
  });

  it('keeps the runner log when it destroys a container, and a second destroy is fine', async () => {
    const d = fakeDocker();
    const provider = new DockerSandboxProvider({
      image: 'img',
      logDir,
      exec: d.exec,
    });
    const { providerId } = await provider.create(spec());
    await provider.destroy(providerId);
    expect(d.containers.has(providerId)).toBe(false);
    expect(readFileSync(join(logDir, `${providerId}.log`), 'utf8')).toBe(
      'runner said hello\n',
    );
    await expect(provider.destroy(providerId)).resolves.toBeUndefined();
    expect(await provider.state(providerId)).toBe('missing');
  });

  it('says how to build the image when it is missing', async () => {
    const exec: DockerExec = async () => {
      throw new Error(
        "docker run failed: Unable to find image 'gx-runner:dev' locally",
      );
    };
    const provider = new DockerSandboxProvider({
      image: 'gx-runner:dev',
      logDir,
      exec,
    });
    await expect(provider.create(spec())).rejects.toThrow(
      'Build it with `pnpm sandbox:image`',
    );
  });

  it('treats another provider’s sandbox as missing and never touches containers that aren’t its own', async () => {
    const d = fakeDocker();
    const provider = new DockerSandboxProvider({
      image: 'img',
      logDir,
      exec: d.exec,
    });
    const localId = `${RUN}-g1`;
    expect(await provider.state(localId)).toBe('missing');
    await expect(provider.destroy(localId)).resolves.toBeUndefined();
    await provider.pause('some-other-container');
    expect(d.calls).toEqual([]);
  });
});
