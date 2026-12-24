import { screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import type { Run } from '../../data/types';
import { renderWithProviders } from '../../test/render';
import { BaselineBadge } from './BaselineBadge';

const run = (repos: Run['repos']): Run => ({
  id: 'run_0192f0000000700000000000000000d4',
  title: 'Add audit log',
  status: 'running',
  repos,
  branch: 'gx/x',
  autonomy: 'ask',
  subscription: false,
  startedAt: 'Today, 09:41',
  compute: { usedMin: 10, counting: false },
  tasks: [],
  decisions: [],
  prs: [],
  questionIds: [],
});

describe('BaselineBadge', () => {
  it('is a badge with the count; its popover lists the tests and the secret that would enable one', async () => {
    renderWithProviders(
      <BaselineBadge
        run={run([
          {
            name: 'acme/api',
            base: 'main',
            baselineFailures: [
              { name: 'auth.spec', secrets: [] },
              { name: 'npm test', secrets: ['STRIPE_TEST_KEY'] },
            ],
          },
        ])}
      />,
    );
    expect(screen.queryByText('auth.spec')).toBeNull();
    await userEvent.click(
      screen.getByRole('button', { name: 'Already failing tests · 2' }),
    );
    const dialog = screen.getByRole('dialog', { name: 'Already failing tests' });
    expect(dialog).toHaveTextContent('auth.spec');
    expect(dialog).toHaveTextContent('npm test · needs STRIPE_TEST_KEY');
  });

  it('shows nothing without baseline failures', () => {
    const { container } = renderWithProviders(
      <BaselineBadge run={run([{ name: 'acme/api', base: 'main' }])} />,
    );
    expect(container).toBeEmptyDOMElement();
  });
});
