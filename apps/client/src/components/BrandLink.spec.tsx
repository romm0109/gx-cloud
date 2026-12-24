import { screen } from '@testing-library/react';
import { describe, expect, it } from 'vitest';
import { renderWithProviders } from '../test/render';
import { BrandLink } from './BrandLink';

describe('BrandLink', () => {
  it('links home with the accessible name gx Cloud (beta)', async () => {
    renderWithProviders(<BrandLink className="extra" />);
    const link = await screen.findByRole('link', { name: 'gx Cloud (beta)' });
    expect(link).toHaveAttribute('href', '/');
    expect(link).toHaveClass('sc-brand', 'extra');
  });
});
