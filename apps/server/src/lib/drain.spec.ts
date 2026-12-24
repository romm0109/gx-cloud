import { drainAll, onDrain, resetDrain } from './drain.js';

afterEach(() => resetDrain());

describe('drain', () => {
  it('calls each registered closer once', () => {
    const a = vi.fn();
    const b = vi.fn();
    onDrain(a);
    onDrain(b);
    expect(drainAll()).toBe(2);
    expect(drainAll()).toBe(0);
    expect(a).toHaveBeenCalledTimes(1);
    expect(b).toHaveBeenCalledTimes(1);
  });

  it('skips unregistered closers', () => {
    const a = vi.fn();
    const b = vi.fn();
    const off = onDrain(a);
    onDrain(b);
    off();
    expect(drainAll()).toBe(1);
    expect(a).not.toHaveBeenCalled();
    expect(b).toHaveBeenCalledTimes(1);
  });

  it('keeps going when a closer throws', () => {
    const a = vi.fn(() => {
      throw new Error('boom');
    });
    const b = vi.fn();
    onDrain(a);
    onDrain(b);
    expect(drainAll()).toBe(2);
    expect(b).toHaveBeenCalledTimes(1);
  });

  it('calls a closer registered after drainAll at once', () => {
    drainAll();
    const a = vi.fn();
    const off = onDrain(a);
    expect(a).toHaveBeenCalledTimes(1);
    off();
    expect(drainAll()).toBe(0);
  });

  it('resetDrain forgets closers and the draining state', () => {
    const a = vi.fn();
    onDrain(a);
    drainAll();
    resetDrain();
    const b = vi.fn();
    onDrain(b);
    expect(b).not.toHaveBeenCalled();
    resetDrain();
    expect(drainAll()).toBe(0);
    expect(b).not.toHaveBeenCalled();
  });
});
