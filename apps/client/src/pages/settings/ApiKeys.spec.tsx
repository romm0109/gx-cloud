import type { ApiKeyDto } from '@graph-execution-cloud/contracts';
import { screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { mockFetch, renderWithProviders } from '../../test/render';
import { ApiKeysSection } from './Sections';

const KEY_A: ApiKeyDto = {
  id: 'key_0193a1b2c3d4e5f60718293a4b5c6d7e',
  name: 'MacBook · Claude Code',
  prefix: 'gx_7Kp2',
  createdAt: '2026-11-02T10:00:00.000Z',
  lastUsedAt: null,
  expiresAt: null,
  expired: false,
};
const KEY_B: ApiKeyDto = {
  id: 'key_0193a1b2c3d4e5f60718293a4b5c6d7f',
  name: 'Old laptop · Codex',
  prefix: 'gx_Zq9a',
  createdAt: '2026-08-01T10:00:00.000Z',
  lastUsedAt: '2026-08-20T10:00:00.000Z',
  expiresAt: '2026-10-30T10:00:00.000Z',
  expired: true,
};
const FULL_KEY = 'gx_9fJ2kLm7pXy2sD9eHcJ5uQw3rT8vB1nZ4aC6dE0gH2i';

describe('ApiKeysSection', () => {
  it('lists the keys, marking an expired one with the text "Expired" and a Delete action', async () => {
    mockFetch({
      'GET /api/v1/api-keys': () => ({
        status: 200,
        body: { items: [KEY_A, KEY_B] },
      }),
    });
    renderWithProviders(<ApiKeysSection />);

    const rowA = (await screen.findByText(KEY_A.name)).closest('tr')!;
    expect(within(rowA).getByText('gx_7Kp2…')).toBeInTheDocument();
    expect(within(rowA).getAllByText('Never')).toHaveLength(2); // last used and expires
    expect(
      within(rowA).getByRole('button', { name: `Revoke ${KEY_A.name}` }),
    ).toBeInTheDocument();

    const rowB = screen.getByText(KEY_B.name).closest('tr')!;
    expect(within(rowB).getByText('Expired')).toBeInTheDocument();
    expect(
      within(rowB).getByRole('button', { name: `Delete ${KEY_B.name}` }),
    ).toBeInTheDocument();
    expect(screen.queryByText('Expired', { selector: 'td' })).toBeNull();
  });

  it('creates a key with a 30-day expiry and shows the returned key once', async () => {
    let items: ApiKeyDto[] = [];
    const fetchMock = mockFetch({
      'GET /api/v1/api-keys': () => ({ status: 200, body: { items } }),
      'POST /api/v1/api-keys': () => {
        const apiKey = {
          ...KEY_A,
          name: 'Work laptop',
          expiresAt: '2026-12-19T12:00:00.000Z',
        };
        items = [apiKey];
        return { status: 201, body: { apiKey, key: FULL_KEY } };
      },
    });
    const user = userEvent.setup();
    renderWithProviders(<ApiKeysSection />);
    expect(await screen.findByText(/No keys yet/)).toBeInTheDocument();

    await user.click(screen.getByRole('button', { name: 'Create key' }));
    const dialog = screen.getByRole('dialog');
    await user.type(within(dialog).getByLabelText('Name'), 'Work laptop');
    await user.selectOptions(within(dialog).getByLabelText('Expires'), '30d');
    await user.click(
      within(dialog).getByRole('button', { name: 'Create key' }),
    );

    expect(await within(dialog).findByText(/Shown once\./)).toBeInTheDocument();
    expect(within(dialog).getByDisplayValue(FULL_KEY)).toBeInTheDocument();

    const post = fetchMock.mock.calls.find(
      ([, init]) => init?.method === 'POST',
    )!;
    expect(JSON.parse(post[1]!.body as string)).toEqual({
      name: 'Work laptop',
      expiresIn: '30d',
    });

    // The list refreshes; it shows only the prefix, never the full key.
    await user.click(
      within(dialog).getByRole('button', { name: "I've copied it" }),
    );
    expect(await screen.findByText('Work laptop')).toBeInTheDocument();
    expect(screen.queryByDisplayValue(FULL_KEY)).toBeNull();
    expect(screen.queryByText(FULL_KEY)).toBeNull();
  });

  it('shows an API error in the dialog', async () => {
    mockFetch({
      'GET /api/v1/api-keys': () => ({ status: 200, body: { items: [] } }),
      'POST /api/v1/api-keys': () => ({
        status: 409,
        body: {
          error: {
            code: 'api_key_limit',
            message:
              'You can have at most 10 API keys. Revoke one you no longer use.',
          },
        },
      }),
    });
    const user = userEvent.setup();
    renderWithProviders(<ApiKeysSection />);
    await screen.findByText(/No keys yet/);
    await user.click(screen.getByRole('button', { name: 'Create key' }));
    const dialog = screen.getByRole('dialog');
    await user.type(within(dialog).getByLabelText('Name'), 'One more');
    await user.click(
      within(dialog).getByRole('button', { name: 'Create key' }),
    );
    expect(await within(dialog).findByText(/at most 10 API keys/)).toHaveClass(
      'field-error',
    );
  });

  it('revokes a key after confirming', async () => {
    let items: ApiKeyDto[] = [KEY_A];
    const fetchMock = mockFetch({
      'GET /api/v1/api-keys': () => ({ status: 200, body: { items } }),
      [`DELETE /api/v1/api-keys/${KEY_A.id}`]: () => {
        items = [];
        return { status: 204 };
      },
    });
    const user = userEvent.setup();
    renderWithProviders(<ApiKeysSection />);
    await user.click(
      await screen.findByRole('button', { name: `Revoke ${KEY_A.name}` }),
    );
    await user.click(screen.getByRole('button', { name: 'Revoke key' }));
    expect(await screen.findByText(/No keys yet/)).toBeInTheDocument();
    await waitFor(() =>
      expect(
        fetchMock.mock.calls.some(([, init]) => init?.method === 'DELETE'),
      ).toBe(true),
    );
  });
});
