import { readdirSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { parseEnv } from 'node:util';
import { parseAllDocuments } from 'yaml';
import {
  CONFIG_KEYS,
  generateMasterKeysJson,
  generateOidcJwksJson,
  loadConfig,
} from '../src/config.js';
import { SHUTDOWN_DEADLINE_MS } from '../src/main.js';

/** Checks deploy/openshift without a cluster. `pnpm infra:check` checks that it renders. */

const root = resolve(import.meta.dirname, '../../..');
const read = (p: string) => readFileSync(resolve(root, p), 'utf8');

/* eslint-disable @typescript-eslint/no-explicit-any -- manifests are plain YAML */
const load = (dir: string): any[] =>
  readdirSync(resolve(root, dir))
    .filter((f) => f.endsWith('.yaml') && f !== 'kustomization.yaml')
    .flatMap((f) =>
      parseAllDocuments(read(`${dir}/${f}`)).map((d) => d.toJS()),
    );

const setup = load('deploy/openshift/setup');
const app = load('deploy/openshift/app');
const find = (docs: any[], kind: string, name: string): any => {
  const doc = docs.find((d) => d.kind === kind && d.metadata.name === name);
  expect(doc, `${kind} ${name}`).toBeDefined();
  return doc;
};

const env = {
  ...parseEnv(read('deploy/openshift/app/server.env')),
  ...parseEnv(read('deploy/openshift/app/config.env')),
} as Record<string, string>;

describe('settings', () => {
  it('are all server settings, and none is a secret', () => {
    expect(
      Object.keys(env).filter((k) => !(CONFIG_KEYS as string[]).includes(k)),
    ).toEqual([]);
    for (const k of [
      'DATABASE_URL',
      'JWT_SECRET',
      'MASTER_KEYS',
      'OIDC_JWKS',
      'GITHUB_CLIENT_SECRET',
      'RESEND_API_KEY',
    ])
      expect(env).not.toHaveProperty(k);
  });

  it('start a production server together with the secrets', () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      const config = loadConfig({
        ...env,
        DATABASE_URL: 'postgres://gx:pw@gx-postgres.gx.svc:5432/gx',
        JWT_SECRET: 'x'.repeat(32),
        MASTER_KEYS: generateMasterKeysJson(1),
        OIDC_JWKS: generateOidcJwksJson(),
        GITHUB_CLIENT_SECRET: 'x',
        RESEND_API_KEY: 're_x',
      });
      expect(config).toMatchObject({
        NODE_ENV: 'production',
        ENGINE: 'real',
        SANDBOX_PROVIDER: 'openshift',
        TRUST_PROXY: 'openshift',
        MIGRATE_ON_START: false,
      });
    } finally {
      warn.mockRestore();
    }
  });
});

describe('sandbox project', () => {
  const ns = env.OPENSHIFT_SANDBOX_NAMESPACE!;

  it('is where the server starts pods, with a service account that has no role', () => {
    find(setup, 'Namespace', ns);
    const sa = find(setup, 'ServiceAccount', 'gx-sandbox');
    expect(sa.metadata.namespace).toBe(ns);
    expect(sa.automountServiceAccountToken).toBe(false);
    const bound = setup.filter(
      (d) =>
        d.kind === 'RoleBinding' &&
        d.subjects.some((s: any) => s.name === 'gx-sandbox'),
    );
    expect(bound).toEqual([]);
  });

  it('lets the server manage pods there and nothing else', () => {
    const role = find(setup, 'Role', 'gx-sandbox-manager');
    expect(role.metadata.namespace).toBe(ns);
    expect(role.rules).toEqual([
      {
        apiGroups: [''],
        resources: ['pods'],
        verbs: ['create', 'get', 'list', 'delete'],
      },
      { apiGroups: [''], resources: ['pods/log'], verbs: ['get'] },
    ]);
    expect(setup.filter((d) => d.kind === 'ClusterRoleBinding')).toEqual([]);
  });

  it('blocks all traffic except to the server and DNS', () => {
    const policies = setup.filter((d) => d.kind === 'NetworkPolicy');
    expect(policies.every((p) => p.metadata.namespace === ns)).toBe(true);
    // Both cover every pod of the project.
    expect(policies.map((p) => p.spec.podSelector)).toEqual([{}, {}]);
    expect(find(setup, 'NetworkPolicy', 'deny-all').spec).toEqual({
      podSelector: {},
      policyTypes: ['Ingress', 'Egress'],
    });
    const { egress } = find(
      setup,
      'NetworkPolicy',
      'allow-server-and-dns',
    ).spec;
    expect(egress.map((r: any) => r.to)).toEqual([
      [
        {
          namespaceSelector: {
            matchLabels: { 'kubernetes.io/metadata.name': 'gx' },
          },
          podSelector: { matchLabels: { app: 'gx-server' } },
        },
      ],
      [
        {
          namespaceSelector: {
            matchLabels: { 'kubernetes.io/metadata.name': 'openshift-dns' },
          },
        },
      ],
    ]);
    expect(egress[0].ports.map((p: any) => p.port)).toEqual([3000, 8080, 8081]);
  });

  it('uses an image that any user of group 0 can run', () => {
    const image = read('apps/runner/docker/runner.Dockerfile');
    expect(image).not.toMatch(/useradd (?!--uid 1000 --gid 0 )/);
    expect(image).toMatch(/chmod -R g=u "\$MISE_DATA_DIR"/);
    expect(image).toContain('chmod -R g=u /home/user');
  });
});

describe('every container', () => {
  const containers = app
    .filter((d) => d.spec?.template)
    .map((d) => [d.metadata.name, d.spec.template.spec.containers[0]] as const);
  const cpu = (v: string) =>
    v.endsWith('m') ? Number(v.slice(0, -1)) : Number(v) * 1000;

  it('has the limits strict clusters ask for: memory as requested, CPU at most 4 times', () => {
    expect(containers.map(([n]) => n).sort()).toEqual([
      'gx-dashboard',
      'gx-migrate',
      'gx-postgres',
      'gx-server',
    ]);
    for (const [name, c] of containers) {
      const { requests, limits } = c.resources;
      expect(limits.memory, name).toBe(requests.memory);
      expect(cpu(limits.cpu), name).toBeLessThanOrEqual(4 * cpu(requests.cpu));
      expect(c.securityContext.runAsUser, name).toBeUndefined();
    }
  });
});

describe('app', () => {
  it('never runs two servers, and gives one time to stop', () => {
    const { spec } = find(app, 'Deployment', 'gx-server');
    expect(spec.replicas).toBe(1);
    expect(spec.strategy).toEqual({ type: 'Recreate' });
    expect(spec.template.spec.serviceAccountName).toBe('gx-server');
    expect(
      spec.template.spec.terminationGracePeriodSeconds * 1000,
    ).toBeGreaterThan(SHUTDOWN_DEADLINE_MS);
  });

  it('keeps the server’s files on its volume', () => {
    const [c] = find(app, 'Deployment', 'gx-server').spec.template.spec
      .containers;
    const [{ mountPath }] = c.volumeMounts;
    for (const k of ['STORAGE_DIR', 'SANDBOX_ROOT', 'EMAIL_OUTBOX_FILE'])
      expect(env[k], k).toMatch(new RegExp(`^${mountPath}/`));
  });

  it('sends the server every path the dev server does, except the runner’s', () => {
    const dev = [
      ...read('apps/client/vite.config.ts').matchAll(/^ {6}'(\/[^']+)': \{/gm),
    ].map((m) => m[1]);
    expect(dev).toContain('/api');
    const routes = app.filter((d) => d.kind === 'Route');
    const toServer = routes.filter((r) => r.spec.to.name === 'gx-gateway');
    expect(toServer.map((r) => r.spec.path).sort()).toEqual(
      [...dev.filter((p) => p !== '/runner'), '/health'].sort(),
    );
    for (const r of toServer)
      expect(
        r.metadata.annotations[
          'haproxy.router.openshift.io/set-forwarded-headers'
        ],
      ).toBe('replace');
    for (const r of routes) expect(r.spec.tls.termination).toBe('edge');
  });

  it('lets only the server and the migrations reach Postgres', () => {
    expect(find(app, 'NetworkPolicy', 'deny-ingress').spec.podSelector).toEqual(
      {},
    );
    const [rule] = find(app, 'NetworkPolicy', 'postgres').spec.ingress;
    expect(rule.from[0].podSelector.matchExpressions[0].values).toEqual([
      'gx-server',
      'gx-migrate',
    ]);
  });

  it('is deployed migrations first: only the server waits for them', () => {
    const serve = app.filter(
      (d) => d.metadata.labels?.['gx-phase'] === 'serve',
    );
    expect(serve.map((d) => d.metadata.name)).toEqual(['gx-server']);
    const script = read('deploy/scripts/deploy-openshift.sh');
    const at = [
      "-l 'gx-phase!=serve'",
      "the migrations didn't finish",
      '-l gx-phase=serve',
    ].map((s) => script.indexOf(s));
    expect(at.every((i) => i > 0)).toBe(true);
    expect([...at].sort((a, b) => a - b)).toEqual(at);
  });
});

describe('GitHub workflows', () => {
  const dir = '.github/workflows';
  const workflows = readdirSync(resolve(root, dir)).map((name) => {
    const text = read(`${dir}/${name}`);
    const [doc] = parseAllDocuments(text).map((d) => d.toJS() as any);
    return { name, text, doc };
  });
  const byName = (name: string) => workflows.find((w) => w.name === name)!;

  it('runs CI on pull requests and pushes to main, with every check', () => {
    const { doc } = byName('ci.yml');
    expect(Object.keys(doc.on).sort()).toEqual(['pull_request', 'push']);
    expect(doc.on.push.branches).toEqual(['main']);
    const runs = Object.values<any>(doc.jobs).flatMap((j) =>
      j.steps.map((s: any) => s.run ?? ''),
    );
    for (const cmd of [
      /^pnpm typecheck\b/m,
      /^pnpm lint\b/m,
      /^pnpm test\b/m,
      /check-infra\.sh|pnpm infra:check/,
    ])
      expect(
        runs.some((r) => cmd.test(r)),
        String(cmd),
      ).toBe(true);
  });

  it('deploys only by hand, from main, in the production environment', () => {
    const { doc } = byName('deploy-dashboard.yml');
    expect(Object.keys(doc.on)).toEqual(['workflow_dispatch']);
    for (const { name, doc: d } of workflows)
      for (const [id, job] of Object.entries<any>(d.jobs))
        if (JSON.stringify(job.steps).includes('pnpm deploy:')) {
          expect(name).toBe('deploy-dashboard.yml');
          expect(job.environment, id).toBe('production');
          expect(JSON.stringify(job), id).toContain(
            "github.ref != 'refs/heads/main'",
          );
        }
  });

  it('never runs the owner’s end-to-end suite, bypasses the cache or holds a cloud key', () => {
    for (const { name, text, doc } of workflows) {
      for (const bad of [
        /apps\/e2e/,
        /pnpm e2e/,
        /GX_E2E/,
        /--skip-nx-cache/,
        /AWS_|AKIA[0-9A-Z]{16}/,
      ])
        expect(text, `${name}: ${bad}`).not.toMatch(bad);
      // Playwright only for the dashboard's layout specs.
      for (const [id, job] of Object.entries<any>(doc.jobs))
        if (/playwright/i.test(JSON.stringify(job)))
          expect(`${name} ${id}`).toBe('ci.yml layout');
    }
  });
});
