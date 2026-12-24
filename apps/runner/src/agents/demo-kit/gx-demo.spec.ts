import { execFile } from 'node:child_process';
import { copyFileSync, mkdtempSync, rmSync } from 'node:fs';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { DemoManifest } from '@graph-execution-cloud/contracts';

const run = promisify(execFile);
const KIT = new URL('./gx-demo.mjs', import.meta.url);

// `record` needs Playwright's Chromium (baked into the sandbox image); the rest is tested here.
describe('gx-demo.mjs', () => {
  let dir: string;
  let server: Server;
  let url: string;
  const kit = (...args: string[]) =>
    run(process.execPath, [join(dir, 'gx-demo.mjs'), ...args], { cwd: dir });

  beforeEach(async () => {
    dir = mkdtempSync(join(tmpdir(), 'gx-demo-'));
    copyFileSync(KIT, join(dir, 'gx-demo.mjs'));
    server = createServer((req, res) => {
      let body = '';
      req.on('data', (d) => (body += d));
      req.on('end', () => {
        res.setHeader('content-type', 'application/json');
        res.setHeader('x-request-id', 'req_1');
        res.end(
          JSON.stringify({
            method: req.method,
            auth: req.headers.authorization ?? null,
            body,
          }),
        );
      });
    });
    await new Promise<void>((done) => server.listen(0, '127.0.0.1', done));
    url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  });
  afterEach(async () => {
    await new Promise((done) => server.close(done));
    rmSync(dir, { recursive: true, force: true });
  });

  it('waits for a URL that answers, and fails on one that never does', async () => {
    await expect(kit('wait', url, '--timeout', '5')).resolves.toMatchObject({
      stdout: expect.stringContaining('answered 200'),
    });
    await expect(
      kit('wait', 'http://127.0.0.1:1', '--timeout', '1'),
    ).rejects.toMatchObject({
      stderr: expect.stringContaining('did not answer'),
    });
  });

  it('keeps API and CLI examples and prints them as a valid manifest', async () => {
    await kit(
      'api',
      '--title',
      'Create a key',
      '-X',
      'POST',
      '-H',
      'Authorization: Bearer t0k',
      '--json',
      '{"name":"CI"}',
      `${url}/api/keys`,
    );
    await kit('api', '--title', 'List keys', `${url}/api/keys`);
    // The same title replaces the earlier example.
    await kit(
      'api',
      '--title',
      'List keys',
      '-H',
      'accept: application/json',
      `${url}/api/keys`,
    );
    await kit('cli', '--title', 'Say hi', '--', 'echo', 'hi');
    await kit('cli', '--title', 'Fail', '--', 'echo out; exit 3');
    const { stdout } = await kit(
      'manifest',
      '--plan',
      'Show keys.',
      '--mocked',
      'Stripe: a stub',
      '--problem',
      'One',
      '--problem',
      'Two',
    );

    const m = DemoManifest.parse(JSON.parse(stdout));
    expect(m.plan).toBe('Show keys.');
    expect(m.videos).toEqual([]);
    expect(m.api.map((a) => a.title)).toEqual(['Create a key', 'List keys']);
    expect(m.api[0]).toMatchObject({
      request: {
        method: 'POST',
        url: `${url}/api/keys`,
        headers: {
          authorization: 'Bearer t0k',
          'content-type': 'application/json',
        },
        body: '{"name":"CI"}',
      },
      response: {
        status: 200,
        headers: {
          'content-type': 'application/json',
          'x-request-id': 'req_1',
        },
      },
    });
    expect(JSON.parse(m.api[0]!.response.body!)).toEqual({
      method: 'POST',
      auth: 'Bearer t0k',
      body: '{"name":"CI"}',
    });
    // Noisy headers are left out.
    expect(m.api[0]!.response.headers).not.toHaveProperty('date');
    expect(m.api[1]!.request).toMatchObject({
      method: 'GET',
      headers: { accept: 'application/json' },
      body: null,
    });
    expect(m.cli).toEqual([
      { title: 'Say hi', command: 'echo hi', output: 'hi' },
      {
        title: 'Fail',
        command: 'echo out; exit 3',
        output: 'out\n\n(exit code 3)',
      },
    ]);
    expect(m.mocked).toEqual(['Stripe: a stub']);
    expect(m.problems).toEqual(['One', 'Two']);
  });

  it('says what is missing', async () => {
    await expect(kit('api', `${url}/x`)).rejects.toMatchObject({
      stderr: expect.stringContaining('give --title'),
    });
    await expect(kit('nope')).rejects.toMatchObject({
      stderr: expect.stringContaining('usage'),
    });
  });
});
