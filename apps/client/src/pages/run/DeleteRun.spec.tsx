import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { createMemoryRouter, RouterProvider } from 'react-router';
import type { Run } from '../../data/types';
import { mockFetch } from '../../test/render';
import { DeleteRunConfirm } from './DeleteRun';

const RUN_ID = 'run_0192f0000000700000000000000000d5';

const run: Run = {
  id: RUN_ID,
  title: 'Add audit log',
  status: 'done',
  repos: [{ name: 'acme/api', base: 'main' }],
  branch: `gx/${RUN_ID}`,
  autonomy: 'ask',
  subscription: false,
  startedAt: 'Today, 09:41',
  compute: { usedMin: 10, counting: false },
  tasks: [],
  decisions: [],
  prs: [],
  questionIds: [],
};

function setup(onClose = vi.fn()) {
  const queryClient = new QueryClient({
    defaultOptions: { queries: { retry: false }, mutations: { retry: false } },
  });
  const invalidate = vi.spyOn(queryClient, 'invalidateQueries');
  const router = createMemoryRouter(
    [
      {
        path: '/runs/:runId',
        element: <DeleteRunConfirm run={run} real onClose={onClose} />,
      },
      { path: '/runs', element: <p>Runs list</p> },
    ],
    { initialEntries: [`/runs/${RUN_ID}`] },
  );
  render(
    <QueryClientProvider client={queryClient}>
      <RouterProvider router={router} />
    </QueryClientProvider>,
  );
  return { router, invalidate, onClose };
}

describe('DeleteRunConfirm', () => {
  it('asks in the page, then deletes through the API and goes to /runs', async () => {
    const fetch = mockFetch({
      [`DELETE /api/v1/runs/${RUN_ID}`]: () => ({ status: 204 }),
    });
    const { router, invalidate } = setup();
    expect(screen.getByRole('alertdialog')).toHaveTextContent(
      'Delete this run and its history? Pull requests on GitHub stay as they are.',
    );
    expect(screen.getByRole('button', { name: 'Keep it' })).toBeInTheDocument();

    fireEvent.click(screen.getByRole('button', { name: 'Delete run' }));
    expect(await screen.findByText('Runs list')).toBeInTheDocument();
    expect(router.state.location.pathname).toBe('/runs');
    expect(fetch).toHaveBeenCalledTimes(1);
    expect((fetch.mock.calls[0]![1] as RequestInit).method).toBe('DELETE');
    expect(invalidate).toHaveBeenCalledWith({ queryKey: ['runs'] });
  });

  it('renders as a bottom sheet in phone mode and still deletes', async () => {
    vi.stubGlobal('matchMedia', (q: string) => ({
      matches: q === '(max-width: 599px)',
      media: q,
      addEventListener: () => undefined,
      removeEventListener: () => undefined,
    }));
    const fetch = mockFetch({
      [`DELETE /api/v1/runs/${RUN_ID}`]: () => ({ status: 204 }),
    });
    const { router } = setup();
    const dialog = screen.getByRole('alertdialog');
    expect(dialog.closest('.modal')).toHaveAttribute('data-sheet', 'true');
    fireEvent.click(screen.getByRole('button', { name: 'Delete run' }));
    expect(await screen.findByText('Runs list')).toBeInTheDocument();
    expect(router.state.location.pathname).toBe('/runs');
    expect(fetch).toHaveBeenCalledTimes(1);
    vi.unstubAllGlobals();
  });

  it('shows the server’s error and stays', async () => {
    mockFetch({
      [`DELETE /api/v1/runs/${RUN_ID}`]: () => ({
        status: 409,
        body: {
          error: {
            code: 'run_active',
            message:
              'This run is still active. Cancel it first, then delete it.',
          },
        },
      }),
    });
    const { router } = setup();
    fireEvent.click(screen.getByRole('button', { name: 'Delete run' }));
    expect(await screen.findByRole('alert')).toHaveTextContent(
      'This run is still active.',
    );
    expect(router.state.location.pathname).toBe(`/runs/${RUN_ID}`);
  });

  it('Keep it closes without calling the API', async () => {
    const fetch = mockFetch({});
    const { onClose } = setup();
    fireEvent.click(screen.getByRole('button', { name: 'Keep it' }));
    await waitFor(() => expect(onClose).toHaveBeenCalled());
    expect(fetch).not.toHaveBeenCalled();
  });
});
