import { screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { mockFetch, renderWithProviders } from '../../test/render';
import { SignupReviewPage } from './Approval';

const bodies = (fetchMock: ReturnType<typeof mockFetch>) =>
  fetchMock.mock.calls.map((c) =>
    JSON.parse(String((c[1] as RequestInit).body)),
  );

function renderReview(route = '/signup-review?token=tok-1234567890') {
  return renderWithProviders(<SignupReviewPage />, {
    route,
    path: '/signup-review',
  });
}

describe('SignupReviewPage', () => {
  it('shows who asked, then approves', async () => {
    const fetchMock = mockFetch({
      'POST /api/v1/auth/signup-review': (init) => {
        const body = JSON.parse(String(init.body));
        return {
          status: 200,
          body: {
            email: 'new@acme.dev',
            approval: body.decision === 'approve' ? 'approved' : 'pending',
          },
        };
      },
    });
    renderReview();
    expect(
      await screen.findByText(/is waiting for your approval/),
    ).toBeInTheDocument();
    expect(screen.getByText('new@acme.dev')).toBeInTheDocument();

    await userEvent.click(screen.getByRole('button', { name: 'Approve' }));
    expect(await screen.findByText(/is approved/)).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Approve' })).toBeNull();
    expect(screen.getByRole('button', { name: 'Reject' })).toBeInTheDocument();
    expect(bodies(fetchMock)).toEqual([
      { token: 'tok-1234567890' },
      { token: 'tok-1234567890', decision: 'approve' },
    ]);
  });

  it('shows the error of an expired link', async () => {
    mockFetch({
      'POST /api/v1/auth/signup-review': () => ({
        status: 400,
        body: {
          error: { code: 'link_expired', message: 'This review link expired.' },
        },
      }),
    });
    renderReview();
    expect(await screen.findByRole('alert')).toHaveTextContent(
      'This review link expired.',
    );
  });

  it('says the link is not valid without a token, and sends nothing', async () => {
    const fetchMock = mockFetch({});
    renderReview('/signup-review');
    expect(await screen.findByRole('alert')).toHaveTextContent(
      'This review link is not valid.',
    );
    expect(fetchMock).not.toHaveBeenCalled();
  });
});
