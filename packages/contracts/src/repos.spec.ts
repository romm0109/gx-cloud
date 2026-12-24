import { validateAllowedHost, validateSecretName } from './repos.js';

const TEN = Array.from({ length: 10 }, (_, i) => `h${i}.acme.dev`);

describe('validateAllowedHost', () => {
  it.each([
    ['npm.acme.dev', []],
    ['registry.acme.dev:8443', []],
    ['NPM.Acme.Dev', []],
    ['a.acme.dev', TEN.slice(0, 9)],
  ])('accepts %s', (host, existing) => {
    expect(validateAllowedHost(host, existing)).toBeNull();
  });

  it.each([
    ['*.acme.dev', [], 'Use an exact hostname, like npm.acme.dev.'],
    [
      'https://x.dev',
      [],
      'Enter just the hostname, without https:// or a path.',
    ],
    ['x.dev/path', [], 'Enter just the hostname, without https:// or a path.'],
    ['localhost', [], "Internal and local addresses can't be allowed."],
    ['10.0.0.1', [], "Internal and local addresses can't be allowed."],
    ['[::1]', [], "Internal and local addresses can't be allowed."],
    ['db.internal', [], "Internal and local addresses can't be allowed."],
    ['printer.local', [], "Internal and local addresses can't be allowed."],
    [
      'metadata.google.internal',
      [],
      "Internal and local addresses can't be allowed.",
    ],
    ['169.254.169.254', [], "Internal and local addresses can't be allowed."],
    ['x.dev:0', [], 'Use an exact hostname, like npm.acme.dev.'],
    ['x.dev:70000', [], 'Use an exact hostname, like npm.acme.dev.'],
    ['intranet', [], 'Use an exact hostname, like npm.acme.dev.'],
    ['', [], 'Use an exact hostname, like npm.acme.dev.'],
    ['npm.acme.dev', ['npm.acme.dev'], 'npm.acme.dev is already on the list.'],
    [
      'NPM.acme.dev:443',
      ['npm.acme.dev'],
      'npm.acme.dev:443 is already on the list.',
    ],
    ['eleventh.acme.dev', TEN, 'You can add at most 10 hosts.'],
  ])('refuses %s', (host, existing, message) => {
    expect(validateAllowedHost(host, existing)).toBe(message);
  });

  it('refuses our own hosts and their subdomains', () => {
    const own = ['app.gx.dev', 'egress.gx.dev'];
    expect(validateAllowedHost('app.gx.dev', [], own)).toBe(
      "Internal and local addresses can't be allowed.",
    );
    expect(validateAllowedHost('x.egress.gx.dev:443', [], own)).toBe(
      "Internal and local addresses can't be allowed.",
    );
    expect(validateAllowedHost('other.gx.dev', [], own)).toBeNull();
  });
});

describe('validateSecretName', () => {
  it('accepts STRIPE_TEST_KEY and _PRIVATE', () => {
    expect(validateSecretName('STRIPE_TEST_KEY')).toBeNull();
    expect(validateSecretName('_PRIVATE')).toBeNull();
  });

  it.each([
    [
      'stripe',
      'Use capital letters, numbers and underscores, like SENTRY_DSN.',
    ],
    ['1KEY', 'Use capital letters, numbers and underscores, like SENTRY_DSN.'],
    ['', 'Use capital letters, numbers and underscores, like SENTRY_DSN.'],
    ['PATH', 'PATH is reserved. Pick another name.'],
    ['GH_TOKEN', 'GH_TOKEN is reserved. Pick another name.'],
    ['GX_TOKEN', 'GX_TOKEN is reserved. Pick another name.'],
  ])('refuses %s', (name, message) => {
    expect(validateSecretName(name)).toBe(message);
  });
});
