import type { FastifyInstance } from 'fastify';
import { createTestDeps, type TestDeps } from '../../../test/helpers.js';
import { buildApp } from '../../app.js';
import { REQUIRED_SECTIONS } from './headings.js';
import { readSkill, splitFrontmatter } from './routes.js';

let deps: TestDeps;
let app: FastifyInstance;

beforeAll(async () => {
  deps = await createTestDeps();
  app = await buildApp(deps);
  await app.ready();
});

afterAll(async () => {
  await app?.close();
  await deps?.close();
});

describe('the gx-prd skill file', () => {
  const skill = readSkill();

  it('has gx-prd frontmatter with a description', () => {
    const { frontmatter } = splitFrontmatter(skill);
    expect(frontmatter.name).toBe('gx-prd');
    expect(frontmatter.description?.length).toBeGreaterThan(20);
  });

  it('names every required heading the gate checks', () => {
    for (const s of REQUIRED_SECTIONS) expect(skill).toMatch(new RegExp(`^## ${s}$`, 'm'));
  });

  it('tells the agent to ask with AskUserQuestion', () => {
    expect(skill).toContain('AskUserQuestion');
    expect(skill).toContain('start_run');
  });
});

describe('GET /skills/gx-prd/*', () => {
  it.each(['/skills/gx-prd/SKILL.md'])('%s is public markdown, cached 5 min', async (url) => {
    const res = await app.inject({ method: 'GET', url });
    expect(res.statusCode).toBe(200);
    expect(res.headers['content-type']).toBe('text/markdown; charset=utf-8');
    expect(res.headers['cache-control']).toBe('public, max-age=300');
    expect(res.headers['set-cookie']).toBeUndefined();
    for (const s of REQUIRED_SECTIONS) expect(res.body).toContain(`## ${s}`);
    expect(res.body).toContain('AskUserQuestion');
  });

  it('serves SKILL.md as the file', async () => {
    const res = await app.inject({ method: 'GET', url: '/skills/gx-prd/SKILL.md' });
    expect(res.body).toBe(readSkill());
  });

  it('ignores a bad session cookie', async () => {
    const res = await app.inject({
      method: 'GET',
      url: '/skills/gx-prd/SKILL.md',
      headers: { cookie: 'gx_session=nonsense', authorization: 'Bearer nonsense' },
    });
    expect(res.statusCode).toBe(200);
  });
});

describe('GET /api/v1/skills/gx-prd/*', () => {
  it.each(['SKILL.md'])('%s is markdown with gx-prd frontmatter', async (file) => {
    const res = await app.inject({ method: 'GET', url: `/api/v1/skills/gx-prd/${file}` });
    expect(res.statusCode).toBe(200);
    expect(res.headers['content-type']).toBe('text/markdown; charset=utf-8');
    expect(res.body.startsWith('---')).toBe(true);
    expect(res.body).toContain('name: gx-prd');
  });
});

describe('GET /api/v1/meta', () => {
  it('returns the three URLs, public and cached', async () => {
    const res = await app.inject({ method: 'GET', url: '/api/v1/meta' });
    expect(res.statusCode).toBe(200);
    expect(res.headers['cache-control']).toBe('public, max-age=300');
    expect(res.json()).toEqual({
      apiUrl: 'http://api.test',
      mcpUrl: 'http://api.test/mcp',
      skillsUrl: 'http://api.test/api/v1/skills/gx-prd',
    });
  });

  it('strips a trailing slash from PUBLIC_API_URL', async () => {
    const d = await createTestDeps({ config: { PUBLIC_API_URL: 'https://api.example.com/' } });
    const a = await buildApp(d);
    try {
      const res = await a.inject({ method: 'GET', url: '/api/v1/meta' });
      expect(res.json()).toEqual({
        apiUrl: 'https://api.example.com',
        mcpUrl: 'https://api.example.com/mcp',
        skillsUrl: 'https://api.example.com/api/v1/skills/gx-prd',
      });
    } finally {
      await a.close();
      await d.close();
    }
  });
});
