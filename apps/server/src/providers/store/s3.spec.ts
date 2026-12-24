import {
  DeleteObjectCommand,
  DeleteObjectsCommand,
  GetObjectCommand,
  ListObjectsV2Command,
  NoSuchKey,
  PutObjectCommand,
  S3Client,
} from '@aws-sdk/client-s3';
import { mockClient } from 'aws-sdk-client-mock';
import { Readable } from 'node:stream';
import { S3ObjectStore } from './s3.js';

const opts = {
  endpoint: 'https://acct123.r2.cloudflarestorage.com',
  bucket: 'gx-test',
  region: 'auto',
  accessKeyId: 'AKIDTEST',
  secretAccessKey: 'secret-test',
};

const s3 = mockClient(S3Client);
let store: S3ObjectStore;

beforeEach(() => {
  s3.reset();
  store = new S3ObjectStore(opts);
});

describe('S3ObjectStore', () => {
  it('puts a buffer with its length', async () => {
    s3.on(PutObjectCommand).resolves({});
    await store.put('runs/r1/bundle.tar', Buffer.from('hello'));
    const calls = s3.commandCalls(PutObjectCommand);
    expect(calls).toHaveLength(1);
    expect(calls[0]!.args[0].input).toMatchObject({
      Bucket: 'gx-test',
      Key: 'runs/r1/bundle.tar',
      ContentLength: 5,
    });
  });

  it('puts a stream', async () => {
    s3.on(PutObjectCommand).resolves({});
    await store.put(
      'runs/r1/log.txt',
      Readable.from([Buffer.from('a'), Buffer.from('b')]),
    );
    const calls = s3.commandCalls(PutObjectCommand);
    expect(calls).toHaveLength(1);
    expect(calls[0]!.args[0].input).toMatchObject({
      Bucket: 'gx-test',
      Key: 'runs/r1/log.txt',
    });
  });

  it('gets an object, or null when it does not exist', async () => {
    s3.on(GetObjectCommand, { Key: 'a/b' }).resolves({
      // The SDK's stream body: only `transformToByteArray` is used.
      Body: {
        transformToByteArray: async () =>
          new Uint8Array(Buffer.from('content')),
      } as never,
    });
    s3.on(GetObjectCommand, { Key: 'a/missing' }).rejects(
      new NoSuchKey({ message: 'nope', $metadata: {} }),
    );
    expect((await store.get('a/b'))?.toString()).toBe('content');
    expect(await store.get('a/missing')).toBeNull();
  });

  it('rethrows other errors from get', async () => {
    s3.on(GetObjectCommand).rejects(new Error('boom'));
    await expect(store.get('a/b')).rejects.toThrow('boom');
  });

  it('deletes one key', async () => {
    s3.on(DeleteObjectCommand).resolves({});
    await store.delete('a/b');
    expect(s3.commandCalls(DeleteObjectCommand)[0]!.args[0].input).toEqual({
      Bucket: 'gx-test',
      Key: 'a/b',
    });
  });

  it('deletes by prefix across pages, in batches of 1000', async () => {
    const keys = Array.from({ length: 2500 }, (_, i) => `runs/r1/f${i}`);
    s3.on(ListObjectsV2Command, { ContinuationToken: undefined }).resolves({
      Contents: keys.slice(0, 1500).map((Key) => ({ Key })),
      IsTruncated: true,
      NextContinuationToken: 't1',
    });
    s3.on(ListObjectsV2Command, { ContinuationToken: 't1' }).resolves({
      Contents: keys.slice(1500).map((Key) => ({ Key })),
      IsTruncated: false,
    });
    s3.on(DeleteObjectsCommand).resolves({});

    await store.deletePrefix('runs/r1/');

    const lists = s3.commandCalls(ListObjectsV2Command);
    expect(lists).toHaveLength(2);
    expect(lists[0]!.args[0].input).toMatchObject({
      Bucket: 'gx-test',
      Prefix: 'runs/r1/',
    });
    const deletes = s3
      .commandCalls(DeleteObjectsCommand)
      .map((c) => c.args[0].input.Delete!.Objects!.map((o) => o.Key));
    expect(deletes.map((d) => d.length)).toEqual([1000, 1000, 500]);
    expect(deletes.flat()).toEqual(keys);
  });

  it('does nothing for an empty prefix listing, and refuses an empty prefix', async () => {
    s3.on(ListObjectsV2Command).resolves({ IsTruncated: false });
    await store.deletePrefix('runs/none/');
    expect(s3.commandCalls(DeleteObjectsCommand)).toHaveLength(0);
    await expect(store.deletePrefix('')).rejects.toThrow();
  });

  it('fails when a batch delete reports errors', async () => {
    s3.on(ListObjectsV2Command).resolves({ Contents: [{ Key: 'p/a' }] });
    s3.on(DeleteObjectsCommand).resolves({
      Errors: [{ Key: 'p/a', Code: 'AccessDenied' }],
    });
    await expect(store.deletePrefix('p/')).rejects.toThrow(/AccessDenied/);
  });

  it('presigns PUT and GET path-style URLs on the endpoint, expiring after the TTL', async () => {
    const put = new URL(await store.presignPut('runs/r1/bundle.tar', 600));
    expect(put.origin).toBe('https://acct123.r2.cloudflarestorage.com');
    expect(put.pathname).toBe('/gx-test/runs/r1/bundle.tar');
    expect(put.searchParams.get('X-Amz-Expires')).toBe('600');
    expect(put.searchParams.get('X-Amz-Signature')).toMatch(/^[0-9a-f]{64}$/);

    const get = new URL(await store.presignGet('runs/r1/bundle.tar', 60));
    expect(get.pathname).toBe('/gx-test/runs/r1/bundle.tar');
    expect(get.searchParams.get('X-Amz-Expires')).toBe('60');
    expect(get.searchParams.get('X-Amz-Signature')).not.toBe(
      put.searchParams.get('X-Amz-Signature'),
    );
  });

  it('refuses keys that could escape', async () => {
    await expect(store.presignGet('../x', 60)).rejects.toThrow(
      /Invalid storage key/,
    );
    await expect(store.put('/abs', Buffer.from(''))).rejects.toThrow(
      /Invalid storage key/,
    );
  });

  it('reports the endpoint host for the sandbox allowOut', () => {
    expect(store.hosts()).toEqual(['acct123.r2.cloudflarestorage.com']);
  });
});

describe('S3ObjectStore on AWS (no endpoint, no keys)', () => {
  const aws = { bucket: 'gx-test', region: 'eu-west-1' };

  it('uses the region and the default credential chain', async () => {
    const store = new S3ObjectStore(aws);
    expect(await store.client.config.region()).toBe('eu-west-1');
    expect(store.client.config.forcePathStyle).toBeFalsy();
  });

  it('presigns URLs on the regional endpoint and allows its hosts', async () => {
    // The default chain reads these from the environment (on ECS, the task role).
    vi.stubEnv('AWS_ACCESS_KEY_ID', 'AKIDENV');
    vi.stubEnv('AWS_SECRET_ACCESS_KEY', 'secret-env');
    try {
      const store = new S3ObjectStore(aws);
      const put = new URL(await store.presignPut('runs/r1/bundle.tar', 600));
      expect(put.hostname.endsWith('s3.eu-west-1.amazonaws.com')).toBe(true);
      expect(put.searchParams.get('X-Amz-Credential')).toMatch(/^AKIDENV\//);
      expect(store.hosts()).toContain(put.hostname);
      expect(store.hosts()).toContain('s3.eu-west-1.amazonaws.com');
    } finally {
      vi.unstubAllEnvs();
    }
  });
});
