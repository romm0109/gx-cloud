// "Connect your agent" snippets, shared by Settings (§6.8) and Onboarding (§6.2).

import { API_URL } from '../api/client';

export type AgentId = 'claude-code' | 'codex';

export interface AgentSnippet {
  id: AgentId;
  label: string;
  /** Short line shown above the snippet, e.g. which file to edit. */
  intro?: string;
  /** The snippet itself, with the API key filled in. */
  code: (key: string) => string;
  /** One shell command that installs the /gx-prd skill. Never contains a key. */
  install: string;
}

/** The server's URLs, from `GET /api/v1/meta`. */
export interface SnippetUrls {
  apiUrl: string;
  mcpUrl: string;
  skillsUrl: string;
}

/** The MCP endpoint coding agents call: `VITE_MCP_URL`, else next to `VITE_API_URL`, else this origin. */
export const MCP_URL: string =
  import.meta.env.VITE_MCP_URL ?? `${API_URL || window.location.origin}/mcp`;
/** Shown when no real key is available (Settings). */
export const KEY_PLACEHOLDER = 'gx_…';

/** Used while `/meta` loads or fails. */
export function fallbackUrls(): SnippetUrls {
  const apiUrl = API_URL || window.location.origin;
  return {
    apiUrl,
    mcpUrl: MCP_URL,
    skillsUrl: `${apiUrl}/api/v1/skills/gx-prd`,
  };
}

/** Downloads `file` to a temp file, checks it is the gx-prd skill, and only then moves it to `dest`. POSIX sh. */
export function installCommand(
  skillsUrl: string,
  file: string,
  dir: string,
  dest: string,
): string {
  return (
    `tmp=$(mktemp) && curl -fsSL "${skillsUrl}/${file}" -o "$tmp"` +
    ` && head -n1 "$tmp" | grep -qx -- '---' && grep -q 'name: gx-prd' "$tmp"` +
    ` && mkdir -p ${dir} && mv "$tmp" ${dest}` +
    ` || { rm -f "$tmp"; echo "That download isn't the gx-prd skill. Check the URL." >&2; false; }`
  );
}

/** How a run picks its coding agent, shown under the snippets (Settings and Onboarding). */
export const START_RUN_PROVIDER_NOTE =
  '`start_run` takes an optional `provider`, `claude` or `codex`, for the coding agent the run works with. Without it, the run uses your default provider from Settings › Run defaults.';

export function buildAgentSnippets({
  mcpUrl,
  skillsUrl,
}: SnippetUrls): AgentSnippet[] {
  return [
    {
      id: 'claude-code',
      label: 'Claude Code',
      code: (key) =>
        `claude mcp add --transport http gx-cloud ${mcpUrl} --header "Authorization: Bearer ${key}"`,
      install: installCommand(
        skillsUrl,
        'SKILL.md',
        '~/.claude/skills/gx-prd',
        '~/.claude/skills/gx-prd/SKILL.md',
      ),
    },
    {
      id: 'codex',
      label: 'Codex',
      intro: 'Add to `~/.codex/config.toml`',
      code: (key) =>
        `[mcp_servers.gx-cloud]
url = "${mcpUrl}"
http_headers = { "Authorization" = "Bearer ${key}" }`,
      install: installCommand(
        skillsUrl,
        'SKILL.md',
        '~/.codex/skills/gx-prd',
        '~/.codex/skills/gx-prd/SKILL.md',
      ),
    },
  ];
}
