import { isIP } from 'node:net';
import type { Provider } from '@graph-execution-cloud/contracts';
import {
  repos,
  runRepos,
  runs,
  type Db,
  type Tx,
} from '@graph-execution-cloud/db';
import { eq } from 'drizzle-orm';

/** Package registries every run may reach (port 443). */
export const DEFAULT_HOSTS = [
  'registry.npmjs.org',
  'registry.yarnpkg.com',
  'pypi.org',
  'files.pythonhosted.org',
  'crates.io',
  'index.crates.io',
  'static.crates.io',
  'proxy.golang.org',
  'sum.golang.org',
  'repo.maven.apache.org',
  'repo1.maven.org',
  // Gradle: the wrapper's distributions (services redirects to downloads) and the plugin portal.
  'services.gradle.org',
  'downloads.gradle.org',
  'plugins.gradle.org',
  'plugins-artifacts.gradle.org',
  'rubygems.org',
  'index.rubygems.org',
  'repo.packagist.org',
  // Node versions the image doesn't have (mise), and Yarn 2+ releases (corepack).
  'nodejs.org',
  'repo.yarnpkg.com',
  // The Rust toolchains a repo's rust-toolchain.toml pins (rustup).
  'static.rust-lang.org',
] as const;

/**
 * Each provider's API and sign-in hosts, for its subscription runs only (port 443). A run gets
 * only its own provider's hosts.
 */
export const SUBSCRIPTION_HOSTS = {
  claude: [
    'api.anthropic.com',
    'claude.ai',
    'claude.com',
    'platform.claude.com',
    'console.anthropic.com',
  ],
  codex: ['auth.openai.com', 'chatgpt.com', 'api.openai.com'],
} as const satisfies Record<Provider, readonly string[]>;

/**
 * The allowlist of a sandbox of the run: `DEFAULT_HOSTS`, its provider's `SUBSCRIPTION_HOSTS` in
 * subscription mode for the main sandbox only (it holds the login; slice and demo sandboxes reach
 * Claude through the login relay, R6), and every extra allowed host of the run's repos. Entries
 * are `host` or `host:port`.
 */
export async function allowedHostsForRun(
  db: Db | Tx,
  runId: string,
  job: string = 'main',
): Promise<string[]> {
  const [run] = await db
    .select({ accessMode: runs.accessMode, provider: runs.provider })
    .from(runs)
    .where(eq(runs.id, runId))
    .limit(1);
  if (!run) return [];
  const rows = await db
    .select({ allowedHosts: repos.allowedHosts })
    .from(runRepos)
    .innerJoin(repos, eq(repos.id, runRepos.repoId))
    .where(eq(runRepos.runId, runId));
  const list: string[] = [...DEFAULT_HOSTS];
  if (run.accessMode === 'subscription' && job === 'main')
    list.push(...SUBSCRIPTION_HOSTS[run.provider]);
  for (const r of rows) list.push(...r.allowedHosts);
  return [...new Set(list.map((h) => h.trim().toLowerCase()).filter(Boolean))];
}

function parseEntry(entry: string): { host: string; port: number } | null {
  const e = entry.trim().toLowerCase();
  const m = /^([^:\s]+)(?::(\d{1,5}))?$/.exec(e);
  if (!m) return null;
  return { host: m[1]!, port: m[2] ? Number(m[2]) : 443 };
}

/** Exact, lowercase match on host and port (443 when an entry has no port). */
export function isAllowed(
  host: string,
  port: number,
  list: readonly string[],
): boolean {
  const h = host.trim().toLowerCase().replace(/\.$/, '');
  return list.some((entry) => {
    const p = parseEntry(entry);
    return p !== null && p.host === h && p.port === port;
  });
}

function ipv4ToInt(ip: string): number {
  return (
    ip.split('.').reduce((acc, part) => (acc << 8) + Number(part), 0) >>> 0
  );
}

const V4_BLOCKS: Array<[string, number]> = [
  ['0.0.0.0', 8], // "this network", including 0.0.0.0
  ['10.0.0.0', 8],
  ['100.64.0.0', 10], // CGNAT
  ['127.0.0.0', 8],
  ['169.254.0.0', 16], // link-local, including 169.254.169.254 (cloud metadata)
  ['172.16.0.0', 12],
  ['192.168.0.0', 16],
];

function inV4Block(ip: string): boolean {
  const n = ipv4ToInt(ip);
  return V4_BLOCKS.some(([base, bits]) => {
    const mask = bits === 0 ? 0 : (~0 << (32 - bits)) >>> 0;
    return (n & mask) === (ipv4ToInt(base) & mask);
  });
}

/** Expands an IPv6 address to its 8 16-bit groups. */
function ipv6Groups(ip: string): number[] | null {
  let addr = ip.split('%')[0]!.toLowerCase();
  // A trailing embedded IPv4 (::ffff:1.2.3.4).
  const v4 = /(\d+\.\d+\.\d+\.\d+)$/.exec(addr);
  if (v4) {
    const n = ipv4ToInt(v4[1]!);
    addr =
      addr.slice(0, -v4[1]!.length) +
      `${(n >>> 16).toString(16)}:${(n & 0xffff).toString(16)}`;
  }
  const [head, tail] = addr.split('::') as [string, string | undefined];
  const h = head ? head.split(':') : [];
  const t = tail ? tail.split(':') : [];
  if (addr.includes('::')) {
    const fill = 8 - h.length - t.length;
    if (fill < 0) return null;
    return [...h, ...Array<string>(fill).fill('0'), ...t].map((g) =>
      parseInt(g, 16),
    );
  }
  return h.length === 8 ? h.map((g) => parseInt(g, 16)) : null;
}

/**
 * Loopback, private, link-local (the cloud metadata address), CGNAT and unspecified addresses,
 * IPv4 and IPv6 (`::1`, `::`, `fc00::/7`, `fe80::/10`, and IPv4-mapped addresses of those).
 */
export function isPrivateAddress(ip: string): boolean {
  const family = isIP(ip.split('%')[0]!);
  if (family === 4) return inV4Block(ip);
  if (family !== 6) return true; // not an address at all: refuse
  const g = ipv6Groups(ip);
  if (!g || g.length !== 8 || g.some((x) => Number.isNaN(x))) return true;
  if (g.every((x) => x === 0)) return true; // ::
  if (g.slice(0, 7).every((x) => x === 0) && g[7] === 1) return true; // ::1
  if ((g[0]! & 0xfe00) === 0xfc00) return true; // fc00::/7
  if ((g[0]! & 0xffc0) === 0xfe80) return true; // fe80::/10
  // IPv4-mapped (::ffff:a.b.c.d) and IPv4-compatible (::a.b.c.d)
  if (g.slice(0, 5).every((x) => x === 0) && (g[5] === 0xffff || g[5] === 0)) {
    const v4 = `${g[6]! >> 8}.${g[6]! & 255}.${g[7]! >> 8}.${g[7]! & 255}`;
    return inV4Block(v4);
  }
  return false;
}
