import { screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { beforeEach, describe, expect, it } from 'vitest';
import { resetControlsSide } from '../../layout/controlsSide';
import { renderWithProviders } from '../../test/render';
import { ThemeProvider } from '../../theme';
import { AppearanceSection } from './Sections';

beforeEach(() => {
  localStorage.clear();
  resetControlsSide();
});

describe('AppearanceSection', () => {
  it('saves the controls side', async () => {
    renderWithProviders(
      <ThemeProvider>
        <AppearanceSection />
      </ThemeProvider>,
    );
    expect(screen.getByRole('button', { name: 'Right' })).toHaveAttribute(
      'aria-pressed',
      'true',
    );
    await userEvent.click(screen.getByRole('button', { name: 'Left' }));
    expect(localStorage.getItem('gx-controls-side')).toBe('left');
    expect(screen.getByRole('button', { name: 'Left' })).toHaveAttribute(
      'aria-pressed',
      'true',
    );
  });

  it('saves the theme', async () => {
    renderWithProviders(
      <ThemeProvider>
        <AppearanceSection />
      </ThemeProvider>,
    );
    await userEvent.click(screen.getByRole('button', { name: 'Dark' }));
    expect(localStorage.getItem('gx-theme')).toBe('dark');
  });
});
