import { useQuery } from '@tanstack/react-query';
import { screen } from '@testing-library/react';
import { useParams } from 'react-router';
import { apiFetch } from '../api/client';
import { mockFetch, renderWithProviders } from './render';

function Hello() {
  const { runId } = useParams();
  const q = useQuery({
    queryKey: ['runs', runId],
    queryFn: () => apiFetch<{ title: string }>(`/api/v1/runs/${runId}`),
  });
  return <p>{q.data ? q.data.title : 'loading'}</p>;
}

describe('renderWithProviders', () => {
  it('renders a route with a query client', async () => {
    mockFetch({
      'GET /api/v1/runs/run_1': () => ({
        status: 200,
        body: { title: 'Export CSV' },
      }),
    });
    renderWithProviders(<Hello />, {
      route: '/runs/run_1',
      path: '/runs/:runId',
    });
    expect(await screen.findByText('Export CSV')).toBeInTheDocument();
  });
});
