import { readFileSync } from 'node:fs';
import { repoConfig, tempDir, testContext } from './test/helpers.js';
import { TranscriptWriter } from './transcripts.js';

const SECRET = 'whsec_transcript_secret_987';

describe('TranscriptWriter', () => {
  let t: ReturnType<typeof tempDir>;
  beforeEach(() => {
    vi.spyOn(process.stderr, 'write').mockImplementation(() => true);
    t = tempDir();
  });
  afterEach(() => {
    t.cleanup();
    vi.restoreAllMocks();
  });

  it('appends redacted JSON lines and uploads them', async () => {
    const { ctx, events, uploads } = testContext({
      workdir: t.dir,
      repos: [repoConfig({ secrets: { HOOK: SECRET } })],
    });
    const w = new TranscriptWriter(ctx);
    await w.append('1', { kind: 'shell', text: `$ curl -H "key: ${SECRET}"` });
    await w.append('1', { kind: 'tool', text: 'Edit a.ts', added: 3 });
    expect(readFileSync(`${t.dir}/transcripts/1.jsonl`, 'utf8')).toBe(
      '{"kind":"shell","text":"$ curl -H \\"key: ••••\\""}\n{"kind":"tool","text":"Edit a.ts","added":3}\n',
    );
    expect(w.dirtyTasks()).toEqual(['1']);

    expect(await w.upload('1')).toBe(true);
    expect(uploads).toHaveLength(1);
    expect(uploads[0]!.input).toEqual({
      kind: 'transcript',
      engineTaskId: '1',
    });
    expect(uploads[0]!.body).not.toContain(SECRET);
    expect(events).toEqual([
      {
        type: 'task_transcript',
        engineTaskId: '1',
        key: 'runs/test/transcripts/1',
      },
    ]);
    expect(w.isDirty('1')).toBe(false);
  });

  it('keeps each line’s source, and uploads in the running, validating and merging states only', async () => {
    const { ctx, uploads } = testContext({
      workdir: t.dir,
      repos: [repoConfig()],
    });
    const w = new TranscriptWriter(ctx);
    await w.append('1', { kind: 'agent', text: 'a', source: 'Coder' });
    expect(readFileSync(`${t.dir}/transcripts/1.jsonl`, 'utf8')).toBe(
      '{"kind":"agent","text":"a","source":"Coder"}\n',
    );
    for (const state of ['running', 'validating', 'merging']) {
      await w.append('1', { kind: 'agent', text: state });
      w.uploadLive(() => state);
      await w.upload('1');
      expect(uploads.length).toBeGreaterThan(0);
    }
    uploads.length = 0;
    await w.append('1', { kind: 'agent', text: 'x' });
    w.uploadLive(() => 'merged');
    w.uploadLive(() => undefined);
    await w.upload('2');
    expect(uploads).toHaveLength(0);
    w.uploadLive(() => 'validating');
    await vi.waitFor(() => expect(uploads).toHaveLength(1));
    await w.append('1', { kind: 'agent', text: 'y' });
    w.uploadLive(() => 'merging');
    await vi.waitFor(() => expect(uploads).toHaveLength(2));
  });

  it('uploads nothing for a task without a transcript, and retries a failed upload later', async () => {
    const { ctx, events } = testContext({
      workdir: t.dir,
      repos: [repoConfig()],
    });
    const w = new TranscriptWriter(ctx);
    expect(await w.upload('9')).toBe(false);
    await w.append('2', { kind: 'agent', text: 'Hi' });
    vi.spyOn(ctx.api, 'upload').mockRejectedValueOnce(new Error('network'));
    expect(await w.upload('2')).toBe(false);
    expect(w.isDirty('2')).toBe(true);
    expect(events).toEqual([]);
  });
});
