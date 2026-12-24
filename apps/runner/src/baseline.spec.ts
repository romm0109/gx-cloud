import { mergeBaseline, newFailures, parseFailingTests } from './baseline.js';

describe('parseFailingTests', () => {
  it('reads vitest, jest, pytest and go failures', () => {
    const out = [
      ' FAIL  src/a.spec.ts > login 12ms',
      'FAIL src/b.test.ts',
      'FAILED tests/test_x.py::test_y - AssertionError',
      '--- FAIL: TestZ (0.00s)',
      ' ✓ fine',
    ].join('\n');
    expect(parseFailingTests(out)).toEqual(
      [
        'src/a.spec.ts > login',
        'src/b.test.ts',
        'tests/test_x.py::test_y',
        'TestZ',
      ].sort(),
    );
  });

  it('is empty when nothing is recognised', () => {
    expect(parseFailingTests('boom\nit broke')).toEqual([]);
  });
});

describe('newFailures and mergeBaseline', () => {
  it('keeps only failures outside the baseline', () => {
    expect(
      newFailures(['a', 'b'], [{ name: 'a', secrets: [] }]),
    ).toEqual(['b']);
  });

  it('merges by name', () => {
    expect(
      mergeBaseline([
        { name: 'a', secrets: ['X'] },
        { name: 'a', secrets: ['Y'] },
      ]),
    ).toEqual([{ name: 'a', secrets: ['X', 'Y'] }]);
  });
});
