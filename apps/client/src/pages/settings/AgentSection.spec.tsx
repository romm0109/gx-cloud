import type { ApiKeyDto } from '@graph-execution-cloud/contracts';
import { screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { mockFetch, renderWithProviders } from '../../test/render';
import { AgentSection } from './Sections';

const FULL_KEY = 'gx_9fJ2kLm7pXy2sD9eHcJ5uQw3rT8vB1nZ4aC6dE0gH2i';
const API_KEY: ApiKeyDto = {
  id: 'key_0193a1b2c3d4e5f60718293a4b5c6d7e',
  name: 'Agent setup',
  prefix: 'gx_9fJ2',
  createdAt: '2026-11-21T10:00:00.000Z',
  lastUsedAt: null,
  expiresAt: null,
  expired: false,
};

/** The Copy button of the field labelled `label`. */
const copyButtonFor = (label: RegExp) =>
  within(screen.getByLabelText(label).closest<HTMLElement>('.copy-field')!).getByRole('button', { name: /copy/i });

afterEach(() => {
  vi.restoreAllMocks();
});

describe('AgentSection', () => {
  it('disables Copy while the MCP snippet shows the placeholder', () => {
    mockFetch({});
    renderWithProviders(<AgentSection />);
    expect(screen.getByLabelText(/MCP server snippet/).textContent).toContain('gx_…');
    expect(copyButtonFor(/MCP server snippet/)).toBeDisabled();
    expect(screen.getByText('Create a key to fill in the command')).toBeInTheDocument();
  });

  it('creates an "Agent setup" key, fills it in, copies it, and forgets it on remount', async () => {
    const fetchMock = mockFetch({
      'GET /api/v1/api-keys': () => ({ status: 200, body: { items: [] } }),
      'POST /api/v1/api-keys': () => ({ status: 201, body: { apiKey: API_KEY, key: FULL_KEY } }),
    });
    const user = userEvent.setup();
    const write = vi.spyOn(navigator.clipboard, 'writeText').mockResolvedValue(undefined);
    const { unmount } = renderWithProviders(<AgentSection />);

    await user.click(screen.getByRole('button', { name: 'Create key & fill in' }));
    expect(await screen.findByText(/Shown once\./)).toBeInTheDocument();
    const snippet = screen.getByLabelText(/MCP server snippet/);
    expect(snippet.textContent).toContain(FULL_KEY);
    expect(snippet.textContent).not.toContain('gx_…');

    const post = fetchMock.mock.calls.find(([, init]) => init?.method === 'POST')!;
    expect(JSON.parse(post[1]!.body as string)).toEqual({ name: 'Agent setup', expiresIn: 'never' });

    const copy = copyButtonFor(/MCP server snippet/);
    expect(copy).toBeEnabled();
    await user.click(copy);
    expect(write).toHaveBeenCalledWith(expect.stringContaining(FULL_KEY));

    unmount();
    renderWithProviders(<AgentSection />);
    expect(screen.getByLabelText(/MCP server snippet/).textContent).toContain('gx_…');
    expect(screen.queryByText(FULL_KEY, { exact: false })).toBeNull();
    expect(copyButtonFor(/MCP server snippet/)).toBeDisabled();
  });

  it('shows a copyable skill install command without a key, for each agent', async () => {
    mockFetch({});
    const user = userEvent.setup();
    const write = vi.spyOn(navigator.clipboard, 'writeText').mockResolvedValue(undefined);
    renderWithProviders(<AgentSection />);

    const claude = screen.getByLabelText(/PRD skill install command/);
    const text = claude.textContent;
    expect(text).toContain('/skills/gx-prd/SKILL.md');
    expect(text).toContain('~/.claude/skills/gx-prd/SKILL.md');
    expect(text).not.toMatch(/gx_|Bearer/);
    const copy = copyButtonFor(/PRD skill install command/);
    expect(copy).toBeEnabled();
    await user.click(copy);
    expect(write).toHaveBeenCalledWith(expect.stringContaining('/skills/gx-prd/SKILL.md'));

    await user.click(screen.getByRole('tab', { name: 'Codex' }));
    const codex = screen.getByLabelText(/PRD skill install command/);
    expect(codex.textContent).toContain('/skills/gx-prd/SKILL.md" -o "$tmp"');
    expect(codex.textContent).toContain('mv "$tmp" ~/.codex/skills/gx-prd/SKILL.md');
  });

  it('falls back to this origin while /meta is pending', () => {
    vi.stubGlobal('fetch', vi.fn(() => new Promise(() => {})));
    renderWithProviders(<AgentSection />);
    const o = window.location.origin;
    expect(screen.getByLabelText(/MCP server snippet/).textContent).toContain(`${o}/mcp`);
    expect(screen.getByLabelText(/PRD skill install command/).textContent).toContain(
      `"${o}/api/v1/skills/gx-prd/SKILL.md"`,
    );
  });

  it('uses the URLs from /meta', async () => {
    mockFetch({
      'GET /api/v1/meta': () => ({
        status: 200,
        body: {
          apiUrl: 'https://api.example.com',
          mcpUrl: 'https://api.example.com/mcp',
          skillsUrl: 'https://api.example.com/api/v1/skills/gx-prd',
        },
      }),
    });
    renderWithProviders(<AgentSection />);
    await waitFor(() =>
      expect(screen.getByLabelText(/MCP server snippet/).textContent).toContain(
        'https://api.example.com/mcp',
      ),
    );
    expect(screen.getByLabelText(/PRD skill install command/).textContent).toContain(
      '"https://api.example.com/api/v1/skills/gx-prd/SKILL.md"',
    );
  });
});
