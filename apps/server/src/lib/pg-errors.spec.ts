import { describeError, isTransientPgError, pgErrorOf } from './pg-errors.js';

const pg = (code: string, message = 'pg says no', extra: object = {}) =>
  Object.assign(new Error(message), { code, ...extra });
const wrapped = (cause: unknown) =>
  new Error('Failed query: select 1', { cause });

describe('pgErrorOf', () => {
  it('finds the Postgres error on the error itself or up its cause chain', () => {
    expect(pgErrorOf(pg('23505'))).toMatchObject({ code: '23505' });
    expect(pgErrorOf(wrapped(pg('40P01', 'deadlock detected')))).toEqual({
      code: '40P01',
      message: 'deadlock detected',
    });
    expect(pgErrorOf(wrapped(wrapped(pg('55P03'))))).toMatchObject({
      code: '55P03',
    });
  });

  it('ignores errors without a Postgres code (a node error code is not one)', () => {
    expect(pgErrorOf(new Error('boom'))).toBeNull();
    expect(
      pgErrorOf(Object.assign(new Error('reset'), { code: 'ECONNRESET' })),
    ).toBeNull();
    expect(pgErrorOf(undefined)).toBeNull();
  });
});

describe('isTransientPgError', () => {
  it.each([
    '40001',
    '40P01',
    '55P03',
    '57014',
    '53300',
    '57P01',
    '08006',
    '08003',
  ])('%s is temporary', (code) =>
    expect(isTransientPgError(wrapped(pg(code)))).toBe(true),
  );

  it.each(['23505', '23514', '42P01', '22P02'])('%s is not', (code) =>
    expect(isTransientPgError(wrapped(pg(code)))).toBe(false),
  );

  it('an error with no Postgres error behind it is not', () => {
    expect(isTransientPgError(new Error('boom'))).toBe(false);
  });
});

describe('describeError', () => {
  it('adds the Postgres code, message and detail to the wrapper’s message', () => {
    expect(
      describeError(
        wrapped(
          pg('23505', 'duplicate key', {
            detail: 'Key (id)=(1) already exists.',
          }),
        ),
      ),
    ).toBe(
      'Failed query: select 1 [postgres 23505: duplicate key (Key (id)=(1) already exists.)]',
    );
  });

  it('leaves a plain error, or a Postgres error thrown as is, unchanged', () => {
    expect(describeError(new Error('boom'))).toBe('boom');
    expect(describeError(pg('23505', 'duplicate key'))).toBe('duplicate key');
    expect(describeError('text')).toBe('text');
  });
});
