import { existsSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { parse as parseToml } from 'smol-toml';
import { CONFIG_KEYS } from '../src/config.js';
import { MIGRATIONS_FOLDER } from '@graph-execution-cloud/db';

/** Checks the deployment files (docs/deployment.md) without Docker or the network. */

const root = resolve(import.meta.dirname, '../../..');
const read = (p: string) => readFileSync(resolve(root, p), 'utf8');

/** Removes `//` and `/* *\/` comments outside strings, then parses the JSON. */
function parseJsonc(text: string): unknown {
  let out = '';
  for (let i = 0; i < text.length; i++) {
    const c = text[i]!;
    if (c === '"') {
      let j = i + 1;
      while (j < text.length && text[j] !== '"') j += text[j] === '\\' ? 2 : 1;
      out += text.slice(i, j + 1);
      i = j;
    } else if (c === '/' && text[i + 1] === '/') {
      while (i < text.length && text[i] !== '\n') i++;
      out += '\n';
    } else if (c === '/' && text[i + 1] === '*') {
      i = text.indexOf('*/', i + 2) + 1;
    } else {
      out += c;
    }
  }
  return JSON.parse(out);
}

interface FlyService {
  internal_port: number;
  protocol?: string;
  ports?: Array<{ port: number; handlers?: string[] }>;
}
interface FlyToml {
  app: string;
  kill_timeout?: string;
  build: { dockerfile: string };
  deploy: { release_command: string };
  env: Record<string, string>;
  processes?: unknown;
  http_service: {
    internal_port: number;
    force_https: boolean;
    auto_stop_machines: string | boolean;
    min_machines_running: number;
    checks: Array<{ path: string; interval: string; timeout: string }>;
  };
  services: FlyService[];
}

describe('deploy/fly/fly.toml', () => {
  const text = read('deploy/fly/fly.toml');
  const fly = parseToml(text) as unknown as FlyToml;

  it('migrates in the release command, not on start', () => {
    expect(fly.deploy.release_command).toMatch(/^node dist\/migrate\.js$/);
    expect(fly.env.MIGRATE_ON_START).toBe('false');
  });

  it('runs one ROLE=all group with production providers', () => {
    expect(fly.processes).toBeUndefined();
    expect(fly.env).toMatchObject({
      ROLE: 'all',
      PORT: '3000',
      TRUST_PROXY: 'fly',
      EGRESS_PORT: '8080',
      EGRESS_PROXY_PORT: '8081',
      SANDBOX_PROVIDER: 'docker',
      OBJECT_STORE: 's3',
      EMAIL_MODE: 'resend',
      GITHUB_MODE: 'real',
      ENGINE: 'real',
    });
    expect(fly.kill_timeout).toBe('30s');
  });

  it('serves the API on 3000 with a /health check and keeps a machine running', () => {
    expect(fly.http_service.internal_port).toBe(3000);
    expect(fly.http_service.force_https).toBe(true);
    expect(fly.http_service.auto_stop_machines).toBe('off');
    expect(fly.http_service.min_machines_running).toBeGreaterThanOrEqual(1);
    expect(fly.http_service.checks.map((c) => c.path)).toContain('/health');
  });

  it('exposes the gateway on 8080 and 8081 behind TLS', () => {
    const byPort = new Map(fly.services.map((s) => [s.internal_port, s]));
    expect(byPort.get(8080)?.ports).toEqual([
      { port: 8443, handlers: ['tls', 'http'] },
    ]);
    expect(byPort.get(8081)?.ports).toEqual([
      { port: 8444, handlers: ['tls'] },
    ]);
  });

  it('builds the server Dockerfile and shows the later split in comments', () => {
    expect(existsSync(resolve(root, 'deploy/fly', fly.build.dockerfile))).toBe(
      true,
    );
    for (const role of ['api', 'worker', 'egress']) {
      expect(text).toMatch(
        new RegExp(
          `^#\\s*${role}\\s*=\\s*"env ROLE=${role} node dist/main.js"`,
          'm',
        ),
      );
    }
    expect(text).toMatch(/^#\s*\[processes\]/m);
    expect(text).toMatch(/^#\s*processes = \["egress"\]/m);
  });
});

describe('apps/client/wrangler.jsonc', () => {
  it('serves dist as a single-page app', () => {
    const w = parseJsonc(read('apps/client/wrangler.jsonc')) as {
      name: string;
      compatibility_date: string;
      assets: { directory: string; not_found_handling: string };
    };
    expect(w.name).toBeTruthy();
    expect(w.compatibility_date).toMatch(/^\d{4}-\d{2}-\d{2}$/);
    expect(w.assets).toEqual({
      directory: './dist',
      not_found_handling: 'single-page-application',
    });
  });

  it('has a deploy script that builds first', () => {
    const pkg = JSON.parse(read('apps/client/package.json')) as {
      scripts: Record<string, string>;
      devDependencies: Record<string, string>;
    };
    expect(pkg.scripts.deploy).toBe('pnpm build && wrangler deploy');
    expect(pkg.devDependencies.wrangler).toBeTruthy();
  });

  it('strips comments but not // inside strings', () => {
    expect(parseJsonc('{ // c\n "a": "http://x", /* b */ "b": 1 }')).toEqual({
      a: 'http://x',
      b: 1,
    });
  });
});

describe('apps/server/Dockerfile', () => {
  const docker = read('apps/server/Dockerfile');

  it('installs git, runs as the non-root gx user and starts dist/main.js', () => {
    expect(docker).toMatch(
      /apt-get install -y --no-install-recommends[^\n]*\bgit\b/,
    );
    expect(docker).toMatch(/^USER gx$/m);
    expect(docker).toMatch(/^CMD \["node", "dist\/main\.js"\]$/m);
    expect(docker).toMatch(/^EXPOSE 3000 8080 8081$/m);
    expect(docker).toMatch(/^ENV NODE_ENV=production$/m);
  });

  it('installs the Docker CLI for the docker sandbox provider', () => {
    expect(docker).toMatch(
      /apt-get install -y --no-install-recommends[^\n]*\b(docker\.io|docker-ce-cli|docker-cli)\b/,
    );
  });

  it('copies paths that exist in the repo', () => {
    const copies = [...docker.matchAll(/^COPY (?!--from)(.+)$/gm)].map((m) =>
      m[1]!.trim().split(/\s+/).slice(0, -1),
    );
    expect(copies.length).toBeGreaterThan(0);
    for (const src of copies.flat())
      expect(existsSync(resolve(root, src)), src).toBe(true);
    // Every workspace package's manifest is copied before the install.
    for (const dir of [
      'apps/client',
      'apps/runner',
      'apps/server',
      'packages/contracts',
      'packages/db',
      'packages/shared',
      'packages/testing',
    ]) {
      expect(docker).toContain(`COPY ${dir}/package.json ${dir}/`);
    }
  });

  it('puts the migrations where migrate() reads them', () => {
    // MIGRATIONS_FOLDER is `<db package>/migrations`; the image copies packages/db/migrations there.
    expect(MIGRATIONS_FOLDER.replaceAll('\\', '/')).toMatch(
      /packages\/db\/migrations$|@graph-execution-cloud\/db\/migrations$/,
    );
    expect(existsSync(resolve(root, 'packages/db/migrations'))).toBe(true);
    expect(docker).toContain('packages/db/migrations');
  });

  it('runs dist/migrate.js and dist/main.js, which the build produces', () => {
    // apps/server/tsconfig.app.json compiles src/ to dist/.
    expect(existsSync(resolve(root, 'apps/server/src/migrate.ts'))).toBe(true);
    expect(existsSync(resolve(root, 'apps/server/src/main.ts'))).toBe(true);
  });
});

describe('apps/client/Dockerfile', () => {
  it('copies paths that exist and runs without root', () => {
    const docker = read('apps/client/Dockerfile');
    const copies = [...docker.matchAll(/^COPY (?!--from)(.+)$/gm)].flatMap((m) =>
      m[1]!.trim().split(/\s+/).slice(0, -1),
    );
    for (const src of copies) expect(existsSync(resolve(root, src)), src).toBe(true);
    expect(docker).toMatch(/^FROM nginxinc\/nginx-unprivileged:/m);
  });
});

describe('.dockerignore', () => {
  it('keeps node_modules, dist, .data and .env* out', () => {
    const lines = read('.dockerignore')
      .split('\n')
      .map((l) => l.trim());
    for (const p of [
      'node_modules',
      '**/node_modules',
      '**/dist',
      '.data',
      '.git',
      '.nx',
      '*.log',
      '.env*',
    ]) {
      expect(lines).toContain(p);
    }
  });
});

describe('docs/deployment.md', () => {
  const doc = read('docs/deployment.md');

  it('documents every config variable', () => {
    expect(CONFIG_KEYS.length).toBeGreaterThan(30);
    const missing = CONFIG_KEYS.filter(
      (k) => !new RegExp(`\`${k}\``).test(doc),
    );
    expect(missing).toEqual([]);
  });

  it('marks the secrets', () => {
    const secrets = [
      'DATABASE_URL',
      'JWT_SECRET',
      'MASTER_KEYS',
      'RESEND_API_KEY',
      'GITHUB_CLIENT_SECRET',
      'S3_SECRET_ACCESS_KEY',
      'VAPID_PRIVATE_KEY',
    ];
    for (const s of secrets) {
      const row = doc.split('\n').find((l) => l.startsWith(`| \`${s}\` |`));
      expect(row, s).toBeDefined();
      expect(row!.trim().endsWith('| **secret** |'), s).toBe(true);
    }
  });

  it('lists the client build variables and the GitHub callback route', () => {
    expect(doc).toContain('`VITE_API_URL`');
    expect(doc).toContain('/api/v1/github/callback');
    expect(read('apps/server/src/modules/github/routes.ts')).toContain(
      "'/github/callback'",
    );
  });

  it('describes the OpenShift setup and its deploys', () => {
    expect(doc).toContain('deploy/openshift/README.md');
    expect(doc).toContain('pnpm deploy:openshift');
    expect(doc).toContain('deploy-dashboard.yml');
    expect(existsSync(resolve(root, '.github/workflows/deploy-dashboard.yml'))).toBe(true);
  });

  it('keeps the Fly.io setup under a legacy heading', () => {
    expect(doc).toMatch(/^#+ .*Fly\.io \(legacy\)/m);
  });
});
