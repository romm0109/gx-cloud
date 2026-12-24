import { agentToken, keepRunTokenFromChildren, parseEnv, sandboxTokens } from './env.js';

const base = {
  GX_RUN_ID: 'run_1',
  GX_GENERATION: '1',
  GX_RUN_TOKEN: 'gxr_run',
  GX_API_URL: 'http://api.test',
  GX_WORKDIR: '/work',
  GX_GIT_URL: 'http://egress.test/git',
};

describe('the sandbox’s two tokens', () => {
  it('gives the agents GX_AGENT_TOKEN, and both tokens are hidden', () => {
    const env = parseEnv({ ...base, GX_AGENT_TOKEN: 'gxa_agent' });
    expect(agentToken(env)).toBe('gxa_agent');
    expect(sandboxTokens(env)).toEqual(['gxr_run', 'gxa_agent']);
  });

  it('falls back to the run token when an older server sends no agent token', () => {
    const env = parseEnv(base);
    expect(agentToken(env)).toBe('gxr_run');
    expect(sandboxTokens(env)).toEqual(['gxr_run']);
  });

  it('takes the run token out of what child processes inherit, and keeps the agents’ token', () => {
    const processEnv: Record<string, string | undefined> = {
      ...base,
      GX_AGENT_TOKEN: 'gxa_agent',
      HTTPS_PROXY: 'http://gx:gxa_agent@egress.test:8081',
    };
    const env = parseEnv(processEnv);
    keepRunTokenFromChildren(processEnv);
    expect(processEnv.GX_RUN_TOKEN).toBeUndefined();
    expect(JSON.stringify(processEnv)).not.toContain('gxr_run');
    expect(processEnv.GX_AGENT_TOKEN).toBe('gxa_agent');
    // The runner keeps its own copy.
    expect(env.GX_RUN_TOKEN).toBe('gxr_run');
  });
});
