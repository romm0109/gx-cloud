import { openshiftCapabilities, SANDBOX_CAPABILITIES } from './providers/sandbox/index.js';
import { runStops, warnUnsafeSandboxes } from './main.js';

describe('warnUnsafeSandboxes', () => {
  const deps = (over: { NODE_ENV: string; ALLOW_UNSAFE_SANDBOXES: boolean }, provider: 'docker' | 'kata') => {
    const warn = vi.fn();
    return {
      warn,
      deps: {
        config: { ...over, SANDBOX_PROVIDER: provider },
        sandboxes: { capabilities: provider === 'kata' ? openshiftCapabilities('kata') : SANDBOX_CAPABILITIES[provider] },
        logger: { warn },
      } as unknown as Parameters<typeof warnUnsafeSandboxes>[0],
    };
  };

  it('logs a structured warning naming the missing capabilities in production with the override', () => {
    const { warn, deps: d } = deps({ NODE_ENV: 'production', ALLOW_UNSAFE_SANDBOXES: true }, 'docker');
    warnUnsafeSandboxes(d);
    expect(warn).toHaveBeenCalledTimes(1);
    expect(warn).toHaveBeenCalledWith(
      expect.objectContaining({ provider: 'docker', missing: ['isolation', 'enforcesEgress'] }),
      'ALLOW_UNSAFE_SANDBOXES=true: running with unsafe sandboxes',
    );
  });

  it('logs nothing for a safe provider or outside production', () => {
    const safe = deps({ NODE_ENV: 'production', ALLOW_UNSAFE_SANDBOXES: true }, 'kata');
    warnUnsafeSandboxes(safe.deps);
    const dev = deps({ NODE_ENV: 'development', ALLOW_UNSAFE_SANDBOXES: true }, 'docker');
    warnUnsafeSandboxes(dev.deps);
    expect(safe.warn).not.toHaveBeenCalled();
    expect(dev.warn).not.toHaveBeenCalled();
  });
});

describe('runStops', () => {
  const fakeLogger = () => {
    const lines: string[] = [];
    const logger = {
      info: vi.fn((_obj: unknown, msg: string) => lines.push(msg)),
      warn: vi.fn(),
      error: vi.fn((_obj: unknown, msg: string) => lines.push(`error: ${msg}`)),
    } as unknown as Parameters<typeof runStops>[1];
    return { lines, logger };
  };

  it('logs each role around its stop, in order', async () => {
    const { lines, logger } = fakeLogger();
    const order: string[] = [];
    const named = (role: string) => ({
      role,
      stop: async () => {
        order.push(role);
      },
    });
    await runStops([named('egress'), named('worker'), named('api')], logger);
    expect(order).toEqual(['egress', 'worker', 'api']);
    expect(lines).toEqual([
      'stopping egress',
      'egress stopped',
      'stopping worker',
      'worker stopped',
      'stopping api',
      'api stopped',
    ]);
  });

  it('logs a failing stop and goes on with the next', async () => {
    const { lines, logger } = fakeLogger();
    const api = vi.fn(async () => {});
    await runStops(
      [
        { role: 'worker', stop: () => Promise.reject(new Error('boom')) },
        { role: 'api', stop: api },
      ],
      logger,
    );
    expect(api).toHaveBeenCalledTimes(1);
    expect(lines).toEqual([
      'stopping worker',
      'error: error while stopping',
      'stopping api',
      'api stopped',
    ]);
  });
});
