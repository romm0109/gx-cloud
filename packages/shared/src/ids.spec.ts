import { fromApiId, InvalidIdError, toApiId } from './ids.js';

const uuid = '0190a3b2-7c4d-7e8f-9a0b-1c2d3e4f5a6b';

describe('api ids', () => {
  it('adds the prefix and strips dashes', () => {
    expect(toApiId('run', uuid)).toBe('run_0190a3b27c4d7e8f9a0b1c2d3e4f5a6b');
    expect(toApiId('q', uuid.toUpperCase())).toBe(
      'q_0190a3b27c4d7e8f9a0b1c2d3e4f5a6b',
    );
  });

  it('round-trips', () => {
    expect(fromApiId('usr', toApiId('usr', uuid))).toBe(uuid);
  });

  it('rejects a wrong prefix or format', () => {
    expect(() => fromApiId('run', toApiId('q', uuid))).toThrow(InvalidIdError);
    expect(() => fromApiId('run', 'run_123')).toThrow(InvalidIdError);
    expect(() =>
      fromApiId('run', 'run_0190A3B27C4D7E8F9A0B1C2D3E4F5A6B'),
    ).toThrow(InvalidIdError);
    expect(() =>
      fromApiId('run', 'run_0190a3b27c4d7e8f9a0b1c2d3e4f5a6bxx'),
    ).toThrow(InvalidIdError);
  });
});
