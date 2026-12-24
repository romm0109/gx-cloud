import type { FastifyPluginAsync } from 'fastify';
import type { Readable } from 'node:stream';
import type { Deps } from '../deps.js';
import {
  FsObjectStore,
  isValidStorageKey,
  verifyStorageSignature,
} from '../providers/store/index.js';
import { AppError } from './errors.js';

const badSignature = () =>
  new AppError(
    403,
    'bad_signature',
    'This link is invalid or has expired. Ask for a new one.',
  );

const CONTENT_TYPES: Record<string, string> = {
  mp4: 'video/mp4',
  gif: 'image/gif',
  json: 'application/json',
};

/** The type a browser needs to play or show the file; anything else is plain bytes. */
export function contentTypeOf(key: string): string {
  const ext = key.slice(key.lastIndexOf('.') + 1).toLowerCase();
  return CONTENT_TYPES[ext] ?? 'application/octet-stream';
}

/**
 * One `bytes=` range of a `Range` header, inclusive. Null: no header or one this doesn't handle
 * (several ranges), so the whole file is sent.
 */
export function parseRange(
  header: string | undefined,
  size: number,
): { start: number; end: number } | 'unsatisfiable' | null {
  const m = header?.match(/^bytes=(\d*)-(\d*)$/);
  if (!m || (m[1] === '' && m[2] === '')) return null;
  let start: number;
  let end: number;
  if (m[1] === '') {
    // `bytes=-N`: the last N bytes.
    start = Math.max(0, size - Number(m[2]));
    end = size - 1;
  } else {
    start = Number(m[1]);
    end = m[2] === '' ? size - 1 : Math.min(Number(m[2]), size - 1);
  }
  if (start >= size || start > end) return 'unsatisfiable';
  return { start, end };
}

/** `GET` and `PUT /storage/*` for presigned `FsObjectStore` URLs. */
export const storageRoutes: FastifyPluginAsync<{
  deps: Deps;
  store: FsObjectStore;
}> = async (app, { deps, store }) => {
  // Bodies are streamed straight to disk, whatever their type.
  app.removeAllContentTypeParsers();
  app.addContentTypeParser('*', (_req, payload, done) => done(null, payload));

  const check = (
    key: string,
    method: 'GET' | 'PUT',
    query: Record<string, string | undefined>,
  ) => {
    if (!isValidStorageKey(key) || query.method !== method)
      throw badSignature();
    if (
      !verifyStorageSignature(
        key,
        method,
        query.exp ?? '',
        query.sig ?? '',
        store.signingKey,
        deps.clock.now(),
      )
    ) {
      throw badSignature();
    }
  };

  app.get<{ Params: { '*': string }; Querystring: Record<string, string> }>(
    '/storage/*',
    async (req, reply) => {
      const key = req.params['*'];
      check(key, 'GET', req.query);
      const size = await store.size(key);
      if (size === null)
        throw new AppError(404, 'not_found', 'This file doesn’t exist.');
      reply
        .header('content-type', contentTypeOf(key))
        .header('accept-ranges', 'bytes');
      // A video player asks for byte ranges (Safari won't play without them).
      const range = parseRange(req.headers.range, size);
      if (range === 'unsatisfiable')
        return reply
          .code(416)
          .header('content-range', `bytes */${size}`)
          .send();
      const file = await store.open(key, range ?? undefined);
      if (!file)
        throw new AppError(404, 'not_found', 'This file doesn’t exist.');
      if (!range) return reply.header('content-length', size).send(file.stream);
      return reply
        .code(206)
        .header('content-range', `bytes ${range.start}-${range.end}/${size}`)
        .header('content-length', range.end - range.start + 1)
        .send(file.stream);
    },
  );

  app.put<{ Params: { '*': string }; Querystring: Record<string, string> }>(
    '/storage/*',
    async (req, reply) => {
      const key = req.params['*'];
      check(key, 'PUT', req.query);
      const body = (req.body as Readable | Buffer | undefined) ?? req.raw;
      await store.put(key, body);
      return reply.status(204).send();
    },
  );
};
