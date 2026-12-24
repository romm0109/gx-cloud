import { mkdtemp, readdir, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Writable } from 'node:stream';
import { createServerLogger } from './logger.js';

/** A stdout stand-in that keeps what was written. */
function memoryStdout() {
  const lines: string[] = [];
  const stream = new Writable({
    write(chunk, _enc, done) {
      lines.push(...String(chunk).split('\n').filter(Boolean));
      done();
    },
  });
  return { stream, lines };
}

let dir: string;
beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'gx-logs-'));
});
afterEach(async () => {
  await rm(dir, { recursive: true, force: true });
});

describe('createServerLogger', () => {
  it('writes JSON lines to stdout and to a dated file in the log folder, with secrets redacted', async () => {
    const out = memoryStdout();
    const logger = await createServerLogger('info', { dir, keepDays: 14 }, out.stream);
    logger.info({ runId: 'r1', commands: [{ payload: { code: 'SECRET-CODE' } }] }, 'runner command sent');
    logger.info({ runId: 'r1', eventType: 'run.sign_in_url', data: { userCode: 'ABCD-1234', url: 'https://x' } }, 'run event');

    let name = '';
    await vi.waitFor(async () => {
      const files = await readdir(dir);
      name = files.find((f) => f.startsWith('server.')) ?? '';
      expect(name).toMatch(/^server\.\d{4}-\d{2}-\d{2}\.\d+\.log$/);
      expect((await readFile(join(dir, name), 'utf8')).trim().split('\n')).toHaveLength(2);
    });
    const fileLines = (await readFile(join(dir, name), 'utf8'))
      .trim()
      .split('\n')
      .map((l) => JSON.parse(l) as Record<string, unknown>);
    expect(fileLines.map((l) => l.msg)).toEqual(['runner command sent', 'run event']);
    const text = JSON.stringify(fileLines);
    expect(text).not.toContain('SECRET-CODE');
    expect(text).not.toContain('ABCD-1234');
    expect(fileLines[0]).toMatchObject({ commands: [{ payload: { code: '[redacted]' } }] });
    expect(out.lines.map((l) => (JSON.parse(l) as { msg: string }).msg)).toEqual([
      'runner command sent',
      'run event',
    ]);
  });

  it('without a log folder writes to stdout only', async () => {
    const out = memoryStdout();
    const logger = await createServerLogger('info', { dir: '' }, out.stream);
    logger.info('hello');
    expect(out.lines).toHaveLength(1);
    expect(await readdir(dir)).toEqual([]);
  });
});
