import { parseCliArgs } from './cli-args.js';

const options = {
  email: { type: 'string' },
  hours: { type: 'string' },
  reason: { type: 'string' },
} as const;

describe('parseCliArgs', () => {
  it('reads a negative number written as a separate argument (--hours -2)', () => {
    expect(
      parseCliArgs(
        ['--', '--email', 'a@b.c', '--hours', '-2', '--reason', 'correction'],
        options,
      ),
    ).toEqual({ email: 'a@b.c', hours: '-2', reason: 'correction' });
  });

  it('reads --hours=-2 and negative decimals', () => {
    expect(parseCliArgs(['--hours=-2'], options)).toEqual({ hours: '-2' });
    expect(parseCliArgs(['--hours', '-0.5'], options)).toEqual({
      hours: '-0.5',
    });
    expect(parseCliArgs(['--hours', '-.5'], options)).toEqual({ hours: '-.5' });
  });

  it('reads positive values and drops only a leading --', () => {
    expect(
      parseCliArgs(['--', '--email', 'a@b.c', '--hours', '5'], options),
    ).toEqual({
      email: 'a@b.c',
      hours: '5',
    });
  });

  it('still rejects an option used as a value and unknown options', () => {
    expect(() => parseCliArgs(['--email', '--hours', '5'], options)).toThrow();
    expect(() => parseCliArgs(['--nope', 'x'], options)).toThrow();
  });
});
