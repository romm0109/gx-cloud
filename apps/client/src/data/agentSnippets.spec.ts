import { spawn, spawnSync } from 'node:child_process';
import { mkdtempSync, existsSync, readFileSync, readdirSync, rmSync } from 'node:fs';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { buildAgentSnippets } from './agentSnippets';

const hasSh = spawnSync('sh', ['-c', 'true']).status === 0;
const SKILL = '---\nname: gx-prd\ndescription: x\n---\n\n# gx PRD\n';
let body = SKILL;
let server: Server;
let base = '';

beforeAll(async () => {
  server = createServer((_req, res) => res.end(body));
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});
afterAll(() => {
  server.close();
});

describe.skipIf(!hasSh)('skill install command', () => {
  const run = (which: 0 | 1, home: string, tmp: string) => {
    const cmd = buildAgentSnippets({ apiUrl: base, mcpUrl: `${base}/mcp`, skillsUrl: base })[which]!
      .install;
    return new Promise<{ status: number | null; stderr: string }>((resolve) => {
      const child = spawn('sh', ['-c', cmd], {
        env: { ...process.env, HOME: home, TMPDIR: tmp },
      });
      let stderr = '';
      child.stderr.on('data', (d) => (stderr += d));
      child.on('close', (status) => resolve({ status, stderr }));
    });
  };

  for (const [i, dest] of [
    [0, '.claude/skills/gx-prd/SKILL.md'],
    [1, '.codex/skills/gx-prd/SKILL.md'],
  ] as const) {
    it(`saves the real skill (${dest})`, async () => {
      const dir = mkdtempSync(join(tmpdir(), 'gx-'));
      const tmp = mkdtempSync(join(tmpdir(), 'gx-tmp-'));
      body = SKILL;
      const r = await run(i, dir, tmp);
      expect(r.status).toBe(0);
      expect(readFileSync(join(dir, dest), 'utf8')).toBe(SKILL);
      expect(readdirSync(tmp)).toEqual([]);
      rmSync(dir, { recursive: true });
      rmSync(tmp, { recursive: true });
    });

    it(`refuses html (${dest})`, async () => {
      const dir = mkdtempSync(join(tmpdir(), 'gx-'));
      const tmp = mkdtempSync(join(tmpdir(), 'gx-tmp-'));
      body = '<!doctype html>\n<html></html>\n';
      const r = await run(i, dir, tmp);
      expect(r.status).not.toBe(0);
      expect(r.stderr).toContain("That download isn't the gx-prd skill. Check the URL.");
      expect(existsSync(join(dir, dest))).toBe(false);
      expect(readdirSync(tmp)).toEqual([]);
      rmSync(dir, { recursive: true });
      rmSync(tmp, { recursive: true });
    });
  }
});
