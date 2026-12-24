import { mkdtempSync, mkdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { applyProxySettings, proxyEnv } from './proxy-env.js';

const PROXY = 'http://gx:t%40k@10.0.0.5:3128';

describe('proxyEnv', () => {
  it('is empty without a proxy', () => {
    expect(proxyEnv({})).toEqual({});
  });

  it('gives every name tools read the proxy from', () => {
    expect(proxyEnv({ HTTPS_PROXY: PROXY, NO_PROXY: 'api.internal' })).toEqual({
      HTTPS_PROXY: PROXY,
      https_proxy: PROXY,
      NODE_USE_ENV_PROXY: '1',
      YARN_HTTPS_PROXY: PROXY,
      NO_PROXY: 'api.internal',
      no_proxy: 'api.internal',
    });
  });
});

describe('applyProxySettings', () => {
  const dirs: string[] = [];
  afterEach(() => {
    for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
  });
  const home = () => {
    const d = mkdtempSync(join(tmpdir(), 'gx-home-'));
    dirs.push(d);
    return d;
  };

  it('does nothing without a proxy', async () => {
    const env: NodeJS.ProcessEnv = {};
    const h = home();
    await applyProxySettings(env, h);
    expect(env).toEqual({});
    expect(() => statSync(join(h, '.m2'))).toThrow();
  });

  it('sets the variables and writes Maven’s and Gradle’s settings', async () => {
    const env: NodeJS.ProcessEnv = { HTTPS_PROXY: PROXY, NO_PROXY: 'a.internal,b.internal' };
    const h = home();
    await applyProxySettings(env, h);
    expect(env.NODE_USE_ENV_PROXY).toBe('1');
    const maven = readFileSync(join(h, '.m2', 'settings.xml'), 'utf8');
    expect(maven).toContain('<host>10.0.0.5</host>');
    expect(maven).toContain('<port>3128</port>');
    expect(maven).toContain('<password>t@k</password>');
    expect(maven).toContain('<nonProxyHosts>a.internal|b.internal</nonProxyHosts>');
    const gradle = readFileSync(join(h, '.gradle', 'gradle.properties'), 'utf8');
    expect(gradle).toContain('systemProp.https.proxyUser=gx\n');
    expect(gradle).toContain('systemProp.https.proxyPassword=t@k\n');
    expect(gradle).toContain('systemProp.jdk.http.auth.tunneling.disabledSchemes=\n');
    expect(statSync(join(h, '.m2', 'settings.xml')).mode & 0o777).toBe(0o600);
  });

  it('rewrites its own files with the new token, and leaves the user’s alone', async () => {
    const h = home();
    await applyProxySettings({ HTTPS_PROXY: 'http://gx:old@p:1' }, h);
    mkdirSync(join(h, '.gradle'), { recursive: true });
    writeFileSync(join(h, '.gradle', 'gradle.properties'), 'org.gradle.jvmargs=-Xmx2g\n');
    await applyProxySettings({ HTTPS_PROXY: 'http://gx:new@p:1' }, h);
    expect(readFileSync(join(h, '.m2', 'settings.xml'), 'utf8')).toContain('<password>new</password>');
    expect(readFileSync(join(h, '.gradle', 'gradle.properties'), 'utf8')).toBe('org.gradle.jvmargs=-Xmx2g\n');
  });
});
