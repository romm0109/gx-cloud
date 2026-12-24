import { readFileSync } from 'node:fs';
import type { FastifyPluginAsync, FastifyReply } from 'fastify';
import type { MetaResponse } from '@graph-execution-cloud/contracts';
import type { Deps } from '../../deps.js';

/**
 * The `/gx-prd` skill (PRD §7.2), public: users install it with `curl`, so there is no login.
 * The file is static and the same for everyone; it holds no user data.
 */

const SKILL_URL = new URL('./skill/SKILL.md', import.meta.url);

/** The skill file as shipped (`src/` in dev and tests, `dist/` after the build copies it). */
export function readSkill(): string {
  return readFileSync(SKILL_URL, 'utf8');
}

/** Splits a leading `---` frontmatter block from the body. */
export function splitFrontmatter(md: string): { frontmatter: Record<string, string>; body: string } {
  const match = /^---\r?\n([\s\S]*?)\r?\n---\r?\n?/.exec(md);
  if (!match) return { frontmatter: {}, body: md };
  const frontmatter: Record<string, string> = {};
  for (const line of match[1].split(/\r?\n/)) {
    const i = line.indexOf(':');
    if (i > 0) frontmatter[line.slice(0, i).trim()] = line.slice(i + 1).trim();
  }
  return { frontmatter, body: md.slice(match[0].length).replace(/^\s+/, '') };
}

export function buildMeta(publicApiUrl: string): MetaResponse {
  const apiUrl = publicApiUrl.replace(/\/+$/, '');
  return { apiUrl, mcpUrl: `${apiUrl}/mcp`, skillsUrl: `${apiUrl}/api/v1/skills/gx-prd` };
}

export const prdSkillRoutes: FastifyPluginAsync<{ deps: Deps }> = async (app, { deps }) => {
  const skill = readSkill();

  const send = (body: string) => (reply: FastifyReply) =>
    reply
      .header('content-type', 'text/markdown; charset=utf-8')
      .header('cache-control', 'public, max-age=300')
      .header('x-content-type-options', 'nosniff')
      .send(body);

  for (const prefix of ['/skills/gx-prd', '/api/v1/skills/gx-prd']) {
    app.get(`${prefix}/SKILL.md`, async (_req, reply) => send(skill)(reply));
  }

  app.get('/api/v1/meta', async (_req, reply) =>
    reply
      .header('cache-control', 'public, max-age=300')
      .send(buildMeta(deps.config.PUBLIC_API_URL)),
  );
};
