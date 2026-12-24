import { existsSync } from 'node:fs';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { log } from '../log.js';

/**
 * The sandbox's only way out is the egress proxy (`HTTPS_PROXY`, with the run token as its
 * password). Most package tools read `HTTPS_PROXY`; these settings cover those that don't:
 * Node's own `fetch` (corepack, scripts) reads it only with `NODE_USE_ENV_PROXY`, Yarn 2+ reads
 * `YARN_HTTPS_PROXY`, some tools read only the lowercase name, and Maven and Gradle read their own
 * config files. Set for the runner's children only: the runner reaches its API directly.
 */

/** The variables for `proxyUrl` (empty when there's no proxy). */
export function proxyEnv(
  env: NodeJS.ProcessEnv = process.env,
): Record<string, string> {
  const proxy = env.HTTPS_PROXY ?? env.https_proxy;
  if (!proxy) return {};
  const out: Record<string, string> = {
    HTTPS_PROXY: proxy,
    https_proxy: proxy,
    NODE_USE_ENV_PROXY: '1',
    YARN_HTTPS_PROXY: proxy,
  };
  const noProxy = env.NO_PROXY ?? env.no_proxy;
  if (noProxy) {
    out.NO_PROXY = noProxy;
    out.no_proxy = noProxy;
  }
  return out;
}

interface ProxyParts {
  host: string;
  port: string;
  user: string;
  password: string;
  /** `a|b|c`, Java's format for hosts reached directly. */
  nonProxy: string;
}

function proxyParts(env: NodeJS.ProcessEnv): ProxyParts | null {
  const proxy = env.HTTPS_PROXY ?? env.https_proxy;
  if (!proxy) return null;
  let u: URL;
  try {
    u = new URL(proxy);
  } catch {
    return null;
  }
  const noProxy = (env.NO_PROXY ?? env.no_proxy ?? '')
    .split(',')
    .map((h) => h.trim())
    .filter(Boolean)
    .join('|');
  return {
    host: u.hostname,
    port: u.port || (u.protocol === 'https:' ? '443' : '80'),
    user: decodeURIComponent(u.username),
    password: decodeURIComponent(u.password),
    nonProxy: noProxy,
  };
}

function xml(s: string): string {
  return s
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

/** Marks the files the runner wrote, so it rewrites only its own (a new run token each sandbox). */
const MARK = 'Written by the gx runner';

/** `~/.m2/settings.xml`: Maven's proxy (Maven ignores HTTPS_PROXY). */
export function mavenSettings(p: ProxyParts): string {
  return `<?xml version="1.0" encoding="UTF-8"?>
<!-- ${MARK}: the sandbox reaches package registries through this proxy. -->
<settings xmlns="http://maven.apache.org/SETTINGS/1.2.0">
  <proxies>
    <proxy>
      <id>gx-https</id>
      <active>true</active>
      <protocol>https</protocol>
      <host>${xml(p.host)}</host>
      <port>${xml(p.port)}</port>
      <username>${xml(p.user)}</username>
      <password>${xml(p.password)}</password>
      <nonProxyHosts>${xml(p.nonProxy)}</nonProxyHosts>
    </proxy>
  </proxies>
</settings>
`;
}

/**
 * `~/.gradle/gradle.properties`: Gradle's proxy (Gradle ignores HTTPS_PROXY). Java refuses Basic
 * authentication to a proxy for HTTPS by default; the empty `disabledSchemes` allows it.
 */
export function gradleProperties(p: ProxyParts): string {
  const esc = (s: string) => s.replace(/\\/g, '\\\\').replace(/\n/g, '');
  return `# ${MARK}: the sandbox reaches package registries through this proxy.
systemProp.https.proxyHost=${esc(p.host)}
systemProp.https.proxyPort=${esc(p.port)}
systemProp.https.proxyUser=${esc(p.user)}
systemProp.https.proxyPassword=${esc(p.password)}
systemProp.http.nonProxyHosts=${esc(p.nonProxy)}
systemProp.jdk.http.auth.tunneling.disabledSchemes=
`;
}

async function writeOwn(file: string, text: string): Promise<void> {
  if (existsSync(file)) {
    const current = await readFile(file, 'utf8').catch(() => '');
    // Someone else's file (the user's own setup): leave it.
    if (!current.includes(MARK)) return;
  }
  await mkdir(join(file, '..'), { recursive: true });
  await writeFile(file, text, { mode: 0o600 });
}

/**
 * Sets the proxy variables for the runner's children and writes Maven's and Gradle's proxy
 * settings into HOME. Does nothing without a proxy (a local run).
 */
export async function applyProxySettings(
  env: NodeJS.ProcessEnv = process.env,
  home = env.HOME,
): Promise<void> {
  const vars = proxyEnv(env);
  if (Object.keys(vars).length === 0) return;
  Object.assign(env, vars);
  const p = proxyParts(env);
  if (!p || !home) return;
  try {
    await writeOwn(join(home, '.m2', 'settings.xml'), mavenSettings(p));
    await writeOwn(join(home, '.gradle', 'gradle.properties'), gradleProperties(p));
  } catch (err) {
    log.warn('writing the Maven and Gradle proxy settings failed', { error: String(err) });
  }
}
