import { CODEX_ENV, cliEnv } from './cli-process.js';

it('passes the variables the server names in GX_PASS_ENV, but not another provider’s or an unnamed one', () => {
  const env = {
    PATH: '/bin',
    GX_PASS_ENV: 'npm_config_registry,ANTHROPIC_X',
    npm_config_registry: 'https://npm.corp/',
    ANTHROPIC_X: 'x',
    SECRET: 's',
  };
  expect(cliEnv(CODEX_ENV, 'ANTHROPIC_', { env })).toEqual({
    PATH: '/bin',
    npm_config_registry: 'https://npm.corp/',
  });
});
