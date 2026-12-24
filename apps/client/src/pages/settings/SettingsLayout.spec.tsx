import { screen } from '@testing-library/react';
import { afterEach } from 'vitest';
import { RAIL_QUERY, TWO_COLUMN_QUERY } from '../../layout/breakpoints';
import { stubMedia } from '../../test/actions';
import { mockFetch, renderWithProviders } from '../../test/render';
import { SettingsPage } from './Settings';

afterEach(() => vi.unstubAllGlobals());

const render = (route = '/') => {
  mockFetch({});
  renderWithProviders(<SettingsPage />, { route });
  return screen.getByRole('navigation', { name: 'Settings' });
};

describe('SettingsPage layout', () => {
  it('renders a vertical section nav in two-column rail mode', () => {
    stubMedia([RAIL_QUERY, TWO_COLUMN_QUERY]);
    const nav = render();
    expect(nav).toHaveAttribute('data-orientation', 'vertical');
    expect(nav).toHaveClass('fold-content');
    expect(screen.getByRole('link', { name: 'Appearance' })).toBeInTheDocument();
  });

  it('opens with a malformed # in the address', () => {
    stubMedia([]);
    expect(render('/#%')).toBeInTheDocument();
  });

  it('keeps the horizontal nav below two columns', () => {
    stubMedia([RAIL_QUERY]);
    expect(render()).toHaveAttribute('data-orientation', 'horizontal');
  });
});
