import {
  ConfigError,
  corsOrigins,
  generateOidcJwksJson,
  GITHUB_DEV_CLIENT_ID,
  GITHUB_DEV_CLIENT_SECRET,
  loadConfig,
  splitList,
} from './config.js';
import { HttpAnthropicClient } from './providers/anthropic/index.js';
import { startFakeAnthropic } from '@graph-execution-cloud/testing';
import { randomToken, sha256 } from './lib/crypto.js';
import type { JWK } from 'jose';

/** The real engine, GitHub and email, which production requires. */
const REAL = {
  ENGINE: 'real',
  GITHUB_MODE: 'real',
  GITHUB_CLIENT_ID: 'Iv1.prod-client',
  GITHUB_CLIENT_SECRET: 'prod-client-secret',
  EMAIL_MODE: 'resend',
  RESEND_API_KEY: 're_test',
};

describe('config', () => {
  it('applies the defaults', () => {
    const c = loadConfig({ NODE_ENV: 'test' });
    expect(c).toMatchObject({
      ROLE: 'all',
      PORT: 3000,
      EMAIL_MODE: 'console',
      GITHUB_MODE: 'fake',
      EGRESS_PORT: 8080,
    });
    expect(c.MASTER_KEYS.get(1)).toHaveLength(32);
    expect(c.JWT_SECRET.length).toBeGreaterThanOrEqual(32);
  });

  it('defaults Google to fake and refuses real mode without real values', () => {
    expect(loadConfig({ NODE_ENV: 'test' }).GOOGLE_MODE).toBe('fake');
    expect(() => loadConfig({ NODE_ENV: 'test', GOOGLE_MODE: 'real' })).toThrow(
      /GOOGLE_CLIENT_ID/,
    );
    expect(() =>
      loadConfig({
        NODE_ENV: 'test',
        GOOGLE_MODE: 'real',
        GOOGLE_CLIENT_ID: 'id',
      }),
    ).toThrow(/GOOGLE_CLIENT_SECRET/);
    expect(
      loadConfig({
        NODE_ENV: 'test',
        GOOGLE_MODE: 'real',
        GOOGLE_CLIENT_ID: 'id',
        GOOGLE_CLIENT_SECRET: 'secret',
      }).GOOGLE_MODE,
    ).toBe('real');
  });

  it('refuses GOOGLE_MODE=fake in production', () => {
    const prod = {
      ...REAL,
      NODE_ENV: 'production',
      JWT_SECRET: 'x'.repeat(32),
      MASTER_KEYS: JSON.stringify({ 1: Buffer.alloc(32).toString('base64') }),
      OIDC_JWKS: generateOidcJwksJson(),
      ALLOW_UNSAFE_SANDBOXES: 'true',
    };
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      expect(() => loadConfig(prod)).toThrow(/GOOGLE_MODE=fake/);
      expect(loadConfig({ ...prod, GOOGLE_MODE: 'off' }).GOOGLE_MODE).toBe('off');
    } finally {
      warn.mockRestore();
    }
  });

  describe('production guard', () => {
    /** A production environment with nothing fake: it loads. */
    const good = {
      ...REAL,
      NODE_ENV: 'production',
      GOOGLE_MODE: 'off',
      JWT_SECRET: 'x'.repeat(32),
      MASTER_KEYS: JSON.stringify({ 1: Buffer.alloc(32).toString('base64') }),
      OIDC_JWKS: generateOidcJwksJson(),
      SANDBOX_PROVIDER: 'ecs',
      ECS_CLUSTER: 'gx-sandboxes',
      ECS_SANDBOX_TASK_DEFINITION: 'gx-sandbox',
      ECS_SANDBOX_SUBNETS: 'subnet-a',
      ECS_SANDBOX_SECURITY_GROUPS: 'sg-1',
      AWS_REGION: 'us-east-1',
    };
    const message = (env: Record<string, string | undefined>): string => {
      try {
        loadConfig(env);
      } catch (e) {
        expect(e).toBeInstanceOf(ConfigError);
        return (e as ConfigError).message;
      }
      throw new Error('loadConfig did not throw');
    };

    it('loads when nothing falls back to a fake', () => {
      const c = loadConfig(good);
      expect(c).toMatchObject({
        ENGINE: 'real',
        GITHUB_MODE: 'real',
        EMAIL_MODE: 'resend',
      });
    });

    it('refuses the defaults, naming every fake or missing setting at once', () => {
      const msg = message({ NODE_ENV: 'production' });
      expect(msg.split('\n')[0]).toBe(
        'Refusing to start in production (NODE_ENV=production): 10 settings would fall back to fakes or development defaults.',
      );
      for (const part of [
        'JWT_SECRET is required',
        'MASTER_KEYS is required',
        'OIDC_JWKS must be set',
        'ENGINE=fake',
        'GITHUB_MODE=fake',
        'GITHUB_CLIENT_ID is the development value',
        'GITHUB_CLIENT_SECRET is the development value',
        'EMAIL_MODE=console',
        'GOOGLE_MODE=fake',
        'SANDBOX_PROVIDER=local',
      ])
        expect(msg).toContain(`  - ${part}`);
    });

    it.each([
      ['ENGINE', 'fake', 'ENGINE=fake runs fake agents'],
      ['GITHUB_MODE', 'fake', 'GITHUB_MODE=fake talks to a fake GitHub'],
      ['GITHUB_CLIENT_ID', GITHUB_DEV_CLIENT_ID, 'GITHUB_CLIENT_ID is the development value'],
      ['GITHUB_CLIENT_ID', undefined, 'GITHUB_CLIENT_ID is the development value'],
      ['GITHUB_CLIENT_SECRET', GITHUB_DEV_CLIENT_SECRET, 'GITHUB_CLIENT_SECRET is the development value'],
      ['GITHUB_CLIENT_SECRET', '', 'GITHUB_CLIENT_SECRET is the development value'],
      ['EMAIL_MODE', 'console', 'EMAIL_MODE=console writes emails to a local file'],
      ['EMAIL_MODE', undefined, 'EMAIL_MODE=console writes emails to a local file'],
      ['EGRESS_ALLOW_PRIVATE', 'true', 'EGRESS_ALLOW_PRIVATE=true lets sandboxes reach private addresses'],
    ])('refuses %s=%s', (key, value, expected) => {
      const msg = message({ ...good, [key]: value });
      expect(msg).toContain('1 setting would fall back');
      expect(msg).toContain(`  - ${expected}`);
    });

    it('loads EMAIL_MODE=console with ALLOW_CONSOLE_EMAIL=true and warns about it', () => {
      const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
      try {
        const env = { ...good, EMAIL_MODE: 'console' };
        expect(loadConfig({ ...env, ALLOW_CONSOLE_EMAIL: 'true' }).EMAIL_MODE).toBe('console');
        const emails = warn.mock.calls
          .map((args) => String(args[0]))
          .filter((m) => m.includes('ALLOW_CONSOLE_EMAIL=true'));
        expect(emails).toHaveLength(1);
        expect(emails[0]).toContain('.data/outbox.jsonl');
        expect(message({ ...env, ALLOW_CONSOLE_EMAIL: 'false' })).toContain('  - EMAIL_MODE=console');
      } finally {
        warn.mockRestore();
      }
    });

    it('lets ALLOW_CONSOLE_EMAIL excuse nothing but the email mode', () => {
      const msg = message({ ...good, EMAIL_MODE: 'console', ALLOW_CONSOLE_EMAIL: 'true', GOOGLE_MODE: 'fake' });
      expect(msg).toContain('1 setting would fall back');
      expect(msg).toContain('  - GOOGLE_MODE=fake');
    });

    it('checks none of it outside production', () => {
      const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
      try {
        for (const NODE_ENV of ['development', 'test']) {
          const c = loadConfig({ NODE_ENV, EGRESS_ALLOW_PRIVATE: 'true' });
          expect(c).toMatchObject({
            ENGINE: 'fake',
            GITHUB_MODE: 'fake',
            GITHUB_CLIENT_ID: GITHUB_DEV_CLIENT_ID,
            EMAIL_MODE: 'console',
          });
        }
      } finally {
        warn.mockRestore();
      }
    });
  });

  it('trusts no proxy by default, and takes TRUST_PROXY=fly or aws-alb', () => {
    const trust = (v?: string) =>
      loadConfig({ NODE_ENV: 'test', TRUST_PROXY: v }).TRUST_PROXY;
    expect(trust()).toBeUndefined();
    expect(trust('')).toBeUndefined();
    expect(trust('false')).toBeUndefined();
    expect(trust('fly')).toBe('fly');
    expect(trust('aws-alb')).toBe('aws-alb');
    // `true` would trust every X-Forwarded-For entry, which clients write.
    expect(() => trust('true')).toThrow(/TRUST_PROXY/);
  });

  it('requires JWT_SECRET and MASTER_KEYS in production', () => {
    expect(() =>
      loadConfig({
        ...REAL,
        NODE_ENV: 'production',
        MASTER_KEYS: JSON.stringify({ 1: Buffer.alloc(32).toString('base64') }),
      }),
    ).toThrow(/JWT_SECRET/);
    expect(() =>
      loadConfig({ ...REAL, NODE_ENV: 'production', GOOGLE_MODE: 'off', JWT_SECRET: 'x'.repeat(32) }),
    ).toThrow(/MASTER_KEYS/);
  });

  describe('OIDC_JWKS', () => {
    const prodBase = {
      ...REAL,
      NODE_ENV: 'production',
      GOOGLE_MODE: 'off',
      JWT_SECRET: 'x'.repeat(32),
      MASTER_KEYS: JSON.stringify({ 1: Buffer.alloc(32).toString('base64') }),
      ALLOW_UNSAFE_SANDBOXES: 'true',
    };
    beforeEach(() => {
      vi.spyOn(console, 'warn').mockImplementation(() => {});
    });
    afterEach(() => {
      vi.restoreAllMocks();
    });

    it('is required in production', () => {
      expect(() => loadConfig(prodBase)).toThrow(
        /OIDC_JWKS must be set: a private JWKS as JSON\./,
      );
    });

    it('rejects invalid JSON and an empty key list', () => {
      const msg =
        'OIDC_JWKS must be a JSON object like {"keys":[…]} with at least one private key.';
      expect(() => loadConfig({ ...prodBase, OIDC_JWKS: 'not json' })).toThrow(
        new ConfigError(msg),
      );
      expect(() =>
        loadConfig({ ...prodBase, OIDC_JWKS: '{"keys":[]}' }),
      ).toThrow(new ConfigError(msg));
      expect(() => loadConfig({ NODE_ENV: 'test', OIDC_JWKS: '{}' })).toThrow(
        new ConfigError(msg),
      );
    });

    it('accepts a generated JWKS in production', () => {
      const raw = generateOidcJwksJson();
      const c = loadConfig({ ...prodBase, OIDC_JWKS: raw });
      expect(c.OIDC_JWKS).toEqual(JSON.parse(raw));
    });

    it('generates one private RS256 key when unset outside production', () => {
      const c = loadConfig({ NODE_ENV: 'test' });
      expect(c.OIDC_JWKS.keys).toHaveLength(1);
      const [key] = c.OIDC_JWKS.keys as JWK[];
      expect(key).toMatchObject({ kty: 'RSA', alg: 'RS256', use: 'sig' });
      expect(key!.kid).toEqual(expect.any(String));
      expect(key!.d).toEqual(expect.any(String));
    });
  });

  it('rejects SANDBOX_PROVIDER=e2b', () => {
    expect(() =>
      loadConfig({ NODE_ENV: 'test', SANDBOX_PROVIDER: 'e2b' }),
    ).toThrow(/SANDBOX_PROVIDER/);
  });

  describe('DOCKER_HOST', () => {
    const prodDocker = {
      ...REAL,
      NODE_ENV: 'production',
      GOOGLE_MODE: 'off',
      JWT_SECRET: 'x'.repeat(32),
      MASTER_KEYS: JSON.stringify({ 1: Buffer.alloc(32).toString('base64') }),
      OIDC_JWKS: generateOidcJwksJson(),
      SANDBOX_PROVIDER: 'docker',
      ALLOW_UNSAFE_SANDBOXES: 'true',
    };
    beforeEach(() => {
      vi.spyOn(console, 'warn').mockImplementation(() => {});
    });
    afterEach(() => {
      vi.restoreAllMocks();
    });

    it('is required in production with SANDBOX_PROVIDER=docker', () => {
      expect(() => loadConfig(prodDocker)).toThrow(
        /DOCKER_HOST is required when SANDBOX_PROVIDER=docker \(the self-hosted Docker host\)\./,
      );
    });

    it('loads in production when set', () => {
      const c = loadConfig({
        ...prodDocker,
        DOCKER_HOST: 'tcp://docker.internal:2376',
      });
      expect(c.SANDBOX_PROVIDER).toBe('docker');
      expect(c.DOCKER_HOST).toBe('tcp://docker.internal:2376');
    });

    it('is optional outside production', () => {
      const c = loadConfig({
        NODE_ENV: 'development',
        SANDBOX_PROVIDER: 'docker',
      });
      expect(c.SANDBOX_PROVIDER).toBe('docker');
      expect(c.DOCKER_HOST).toBeUndefined();
    });
  });

  describe('sandbox capabilities in production', () => {
    const prod = {
      ...REAL,
      NODE_ENV: 'production',
      GOOGLE_MODE: 'off',
      JWT_SECRET: 'x'.repeat(32),
      MASTER_KEYS: JSON.stringify({ 1: Buffer.alloc(32).toString('base64') }),
      OIDC_JWKS: generateOidcJwksJson(),
    };
    const prodDocker = {
      ...prod,
      SANDBOX_PROVIDER: 'docker',
      DOCKER_HOST: 'tcp://docker.internal:2376',
    };

    it('refuses docker, naming every missing capability (it enforces the lifetime)', () => {
      let err: unknown;
      try {
        loadConfig(prodDocker);
      } catch (e) {
        err = e;
      }
      expect(err).toBeInstanceOf(ConfigError);
      const msg = (err as ConfigError).message;
      expect(msg).toContain('isolation');
      expect(msg).toContain('enforcesEgress');
      expect(msg).toMatch(/requires: isolation, enforcesEgress \(/);
      expect(msg).toContain('ALLOW_UNSAFE_SANDBOXES');
    });

    it('refuses local', () => {
      expect(() => loadConfig({ ...prod, SANDBOX_PROVIDER: 'local' })).toThrow(
        ConfigError,
      );
      expect(() => loadConfig(prod)).toThrow(/isolation/);
    });

    it('loads with ALLOW_UNSAFE_SANDBOXES=true and warns about it', () => {
      const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
      try {
        const c = loadConfig({ ...prodDocker, ALLOW_UNSAFE_SANDBOXES: 'true' });
        expect(c.SANDBOX_PROVIDER).toBe('docker');
        expect(c.ALLOW_UNSAFE_SANDBOXES).toBe(true);
        const unsafe = warn.mock.calls
          .map((args) => String(args[0]))
          .filter((m) => m.includes('unsafe sandboxes'));
        expect(unsafe).toHaveLength(1);
        expect(unsafe[0]).toContain('isolation');
        expect(unsafe[0]).toContain('enforcesEgress');
      } finally {
        warn.mockRestore();
      }
    });

    it('is not checked outside production', () => {
      expect(
        loadConfig({ NODE_ENV: 'test', SANDBOX_PROVIDER: 'docker' })
          .ALLOW_UNSAFE_SANDBOXES,
      ).toBe(false);
    });
  });

  describe('CLAUDE_CODE_OAUTH_TOKEN', () => {
    it('is taken outside production and refused in production', () => {
      expect(
        loadConfig({ NODE_ENV: 'development', CLAUDE_CODE_OAUTH_TOKEN: 'sk-ant-oat01-x' })
          .CLAUDE_CODE_OAUTH_TOKEN,
      ).toBe('sk-ant-oat01-x');
      const prod = {
        ...REAL,
        NODE_ENV: 'production',
        GOOGLE_MODE: 'off',
        JWT_SECRET: 'x'.repeat(32),
        MASTER_KEYS: JSON.stringify({ 1: Buffer.alloc(32).toString('base64') }),
        OIDC_JWKS: generateOidcJwksJson(),
        ALLOW_UNSAFE_SANDBOXES: 'true',
      };
      const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
      try {
        expect(() =>
          loadConfig({ ...prod, CLAUDE_CODE_OAUTH_TOKEN: 'sk-ant-oat01-x' }),
        ).toThrow(/CLAUDE_CODE_OAUTH_TOKEN/);
      } finally {
        warn.mockRestore();
      }
    });
  });

  describe('LOCAL_SANDBOX_PAUSE', () => {
    it('defaults to freeze and takes none outside production', () => {
      expect(loadConfig({ NODE_ENV: 'test' }).LOCAL_SANDBOX_PAUSE).toBe('freeze');
      expect(
        loadConfig({ NODE_ENV: 'development', LOCAL_SANDBOX_PAUSE: 'none' })
          .LOCAL_SANDBOX_PAUSE,
      ).toBe('none');
      expect(() =>
        loadConfig({ NODE_ENV: 'test', LOCAL_SANDBOX_PAUSE: 'maybe' }),
      ).toThrow(/LOCAL_SANDBOX_PAUSE/);
    });

    it('refuses none in production', () => {
      const prod = {
        ...REAL,
        NODE_ENV: 'production',
        GOOGLE_MODE: 'off',
        JWT_SECRET: 'x'.repeat(32),
        MASTER_KEYS: JSON.stringify({ 1: Buffer.alloc(32).toString('base64') }),
        OIDC_JWKS: generateOidcJwksJson(),
        ALLOW_UNSAFE_SANDBOXES: 'true',
      };
      const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
      try {
        expect(() => loadConfig({ ...prod, LOCAL_SANDBOX_PAUSE: 'none' })).toThrow(
          ConfigError,
        );
        expect(() => loadConfig({ ...prod, LOCAL_SANDBOX_PAUSE: 'none' })).toThrow(
          /LOCAL_SANDBOX_PAUSE=none/,
        );
        expect(loadConfig(prod).LOCAL_SANDBOX_PAUSE).toBe('freeze');
      } finally {
        warn.mockRestore();
      }
    });
  });

  describe('SANDBOX_PROVIDER=ecs', () => {
    const ecsVars = {
      ECS_CLUSTER: 'gx-sandboxes',
      ECS_SANDBOX_TASK_DEFINITION: 'gx-sandbox',
      ECS_SANDBOX_SUBNETS: 'subnet-a,subnet-b',
      ECS_SANDBOX_SECURITY_GROUPS: 'sg-1',
      AWS_REGION: 'eu-west-1',
    };

    it.each(Object.keys(ecsVars))('names a missing %s', (key) => {
      const env = { NODE_ENV: 'test', SANDBOX_PROVIDER: 'ecs', ...ecsVars };
      delete (env as Record<string, string>)[key];
      expect(() => loadConfig(env)).toThrow(
        new ConfigError(`${key} is required when SANDBOX_PROVIDER=ecs.`),
      );
    });

    it('names every missing one at once', () => {
      let err: unknown;
      try {
        loadConfig({ NODE_ENV: 'test', SANDBOX_PROVIDER: 'ecs' });
      } catch (e) {
        err = e;
      }
      expect(err).toBeInstanceOf(ConfigError);
      for (const key of Object.keys(ecsVars))
        expect((err as ConfigError).message).toContain(key);
    });

    it('treats an empty list as missing', () => {
      expect(() =>
        loadConfig({
          NODE_ENV: 'test',
          SANDBOX_PROVIDER: 'ecs',
          ...ecsVars,
          ECS_SANDBOX_SUBNETS: ' , ',
        }),
      ).toThrow(/ECS_SANDBOX_SUBNETS/);
    });

    it('loads in production without ALLOW_UNSAFE_SANDBOXES', () => {
      const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
      try {
        const c = loadConfig({
          ...REAL,
          NODE_ENV: 'production',
          GOOGLE_MODE: 'off',
          JWT_SECRET: 'x'.repeat(32),
          MASTER_KEYS: JSON.stringify({
            1: Buffer.alloc(32).toString('base64'),
          }),
          OIDC_JWKS: generateOidcJwksJson(),
          SANDBOX_PROVIDER: 'ecs',
          ...ecsVars,
        });
        expect(c.SANDBOX_PROVIDER).toBe('ecs');
        expect(c.ALLOW_UNSAFE_SANDBOXES).toBe(false);
        expect(splitList(c.ECS_SANDBOX_SUBNETS)).toEqual([
          'subnet-a',
          'subnet-b',
        ]);
        expect(
          warn.mock.calls.some((args) =>
            String(args[0]).includes('unsafe sandboxes'),
          ),
        ).toBe(false);
      } finally {
        warn.mockRestore();
      }
    });
  });

  it('sizes sandboxes 2048 CPU, 4096 MB and 20 GB by default, slices 4096 CPU and 16384 MB, disk 20–200', () => {
    const c = loadConfig({ NODE_ENV: 'test' });
    expect(c).toMatchObject({
      SANDBOX_CPU: 2048,
      SANDBOX_MEMORY_MB: 4096,
      SLICE_SANDBOX_CPU: 4096,
      SLICE_SANDBOX_MEMORY_MB: 16384,
      SANDBOX_DISK_GB: 20,
    });
    expect(
      loadConfig({ NODE_ENV: 'test', SANDBOX_DISK_GB: '200' }).SANDBOX_DISK_GB,
    ).toBe(200);
    expect(() =>
      loadConfig({ NODE_ENV: 'test', SANDBOX_DISK_GB: '19' }),
    ).toThrow(/SANDBOX_DISK_GB/);
    expect(() =>
      loadConfig({ NODE_ENV: 'test', SANDBOX_DISK_GB: '201' }),
    ).toThrow(/SANDBOX_DISK_GB/);
  });

  describe('OBJECT_STORE=s3', () => {
    const r2 = {
      NODE_ENV: 'test',
      OBJECT_STORE: 's3',
      S3_ENDPOINT: 'https://acct.r2.cloudflarestorage.com',
      S3_BUCKET: 'b',
      S3_ACCESS_KEY_ID: 'k',
      S3_SECRET_ACCESS_KEY: 's',
    };
    const aws = {
      NODE_ENV: 'test',
      OBJECT_STORE: 's3',
      S3_BUCKET: 'b',
      S3_REGION: 'eu-west-1',
    };

    it('loads R2: an endpoint and both keys', () => {
      expect(loadConfig(r2)).toMatchObject({
        S3_ENDPOINT: 'https://acct.r2.cloudflarestorage.com',
        S3_REGION: 'auto',
        S3_BUCKET: 'b',
      });
    });

    it('requires S3_BUCKET', () => {
      expect(() => loadConfig({ ...aws, S3_BUCKET: undefined })).toThrow(
        new ConfigError('S3_BUCKET is required when OBJECT_STORE=s3.'),
      );
    });

    it('loads AWS S3 without an endpoint or keys (the task role)', () => {
      const c = loadConfig(aws);
      expect(c.S3_ENDPOINT).toBeUndefined();
      expect(c.S3_ACCESS_KEY_ID).toBeUndefined();
      expect(c.S3_SECRET_ACCESS_KEY).toBeUndefined();
      expect(c.S3_REGION).toBe('eu-west-1');
    });

    it('refuses one key without the other', () => {
      for (const env of [
        { ...aws, S3_ACCESS_KEY_ID: 'k' },
        { ...aws, S3_SECRET_ACCESS_KEY: 's' },
        { ...r2, S3_ACCESS_KEY_ID: undefined },
        { ...r2, S3_SECRET_ACCESS_KEY: undefined },
      ]) {
        expect(() => loadConfig(env)).toThrow(ConfigError);
        expect(() => loadConfig(env)).toThrow(
          /S3_ACCESS_KEY_ID and S3_SECRET_ACCESS_KEY go together/,
        );
      }
      expect(loadConfig({ ...aws, S3_ACCESS_KEY_ID: 'k', S3_SECRET_ACCESS_KEY: 's' })).toMatchObject({
        S3_ACCESS_KEY_ID: 'k',
        S3_SECRET_ACCESS_KEY: 's',
      });
      expect(loadConfig({ ...r2, S3_ACCESS_KEY_ID: undefined, S3_SECRET_ACCESS_KEY: undefined }).S3_ENDPOINT).toBe(
        'https://acct.r2.cloudflarestorage.com',
      );
    });

    it('refuses S3_REGION=auto without an endpoint', () => {
      for (const env of [
        { ...aws, S3_REGION: undefined },
        { ...aws, S3_REGION: 'auto' },
      ]) {
        expect(() => loadConfig(env)).toThrow(ConfigError);
        expect(() => loadConfig(env)).toThrow(/Set S3_REGION/);
      }
    });
  });

  it('loads the internal plain-HTTP gateway URLs in production', () => {
    const c = loadConfig({
      ...REAL,
      NODE_ENV: 'production',
      GOOGLE_MODE: 'off',
      JWT_SECRET: 'x'.repeat(32),
      MASTER_KEYS: JSON.stringify({ 1: Buffer.alloc(32).toString('base64') }),
      OIDC_JWKS: generateOidcJwksJson(),
      SANDBOX_PROVIDER: 'ecs',
      ECS_CLUSTER: 'gx-sandboxes',
      ECS_SANDBOX_TASK_DEFINITION: 'gx-sandbox',
      ECS_SANDBOX_SUBNETS: 'subnet-a',
      ECS_SANDBOX_SECURITY_GROUPS: 'sg-1',
      AWS_REGION: 'eu-west-1',
      EGRESS_PUBLIC_URL: 'http://gateway.production.gx.internal:8080',
      EGRESS_PROXY_PUBLIC_URL: 'http://gateway.production.gx.internal:8081',
    });
    expect(c.EGRESS_PUBLIC_URL).toBe('http://gateway.production.gx.internal:8080');
    expect(c.EGRESS_PROXY_PUBLIC_URL).toBe('http://gateway.production.gx.internal:8081');
  });

  it('parses MIGRATE_ON_START as a real boolean', () => {
    expect(loadConfig({ NODE_ENV: 'test' }).MIGRATE_ON_START).toBe(true);
    expect(
      loadConfig({ NODE_ENV: 'test', MIGRATE_ON_START: 'false' })
        .MIGRATE_ON_START,
    ).toBe(false);
    expect(
      loadConfig({ NODE_ENV: 'test', MIGRATE_ON_START: '0' }).MIGRATE_ON_START,
    ).toBe(false);
    expect(
      loadConfig({ NODE_ENV: 'test', MIGRATE_ON_START: 'true' })
        .MIGRATE_ON_START,
    ).toBe(true);
  });

  it('keeps Codex off by default and points OPENAI_API_URL at OpenAI', () => {
    const c = loadConfig({ NODE_ENV: 'test' });
    expect(c.FEATURE_CODEX).toBe(false);
    expect(c.OPENAI_API_URL).toBe('https://api.openai.com/v1');
    expect(
      loadConfig({ NODE_ENV: 'test', FEATURE_CODEX: 'true' }).FEATURE_CODEX,
    ).toBe(true);
    expect(
      loadConfig({ NODE_ENV: 'test', FEATURE_CODEX: '1' }).FEATURE_CODEX,
    ).toBe(true);
    expect(
      loadConfig({
        NODE_ENV: 'test',
        OPENAI_API_URL: 'http://127.0.0.1:4102/v1',
      }).OPENAI_API_URL,
    ).toBe('http://127.0.0.1:4102/v1');
    expect(() =>
      loadConfig({ NODE_ENV: 'test', FEATURE_CODEX: 'yes' }),
    ).toThrow(ConfigError);
    expect(() =>
      loadConfig({ NODE_ENV: 'test', OPENAI_API_URL: 'nope' }),
    ).toThrow(ConfigError);
  });

  it('allows APP_URL plus CORS_ORIGINS', () => {
    expect(
      corsOrigins({ APP_URL: 'https://app.gx.example/', CORS_ORIGINS: '' }),
    ).toEqual(['https://app.gx.example']);
    expect(
      corsOrigins({
        APP_URL: 'https://app.gx.example',
        CORS_ORIGINS: 'https://a.example, https://app.gx.example',
      }),
    ).toEqual(['https://app.gx.example', 'https://a.example']);
  });

  it('rejects a bad master key or role', () => {
    expect(() =>
      loadConfig({ NODE_ENV: 'test', MASTER_KEYS: '{"1":"c2hvcnQ="}' }),
    ).toThrow(ConfigError);
    expect(() => loadConfig({ NODE_ENV: 'test', ROLE: 'nope' })).toThrow(
      /ROLE/,
    );
  });
});

describe('crypto helpers', () => {
  it('sha256 and randomToken', () => {
    expect(sha256('a').toString('hex')).toBe(
      'ca978112ca1bbdcafac231b39a23dc4da786eff8147c4e72b9807785afee48bb',
    );
    const t = randomToken();
    expect(t).toMatch(/^[0-9A-Za-z]{43}$/);
    expect(randomToken()).not.toBe(t);
  });
});

describe('HttpAnthropicClient', () => {
  it('checks keys against the fake', async () => {
    const fake = await startFakeAnthropic();
    try {
      const c = new HttpAnthropicClient({ ANTHROPIC_API_URL: fake.url });
      expect(await c.checkKey('sk-ant-valid-x')).toBe('valid');
      expect(await c.checkKey('sk-ant-other')).toBe('invalid');
    } finally {
      await fake.close();
    }
  });
});
