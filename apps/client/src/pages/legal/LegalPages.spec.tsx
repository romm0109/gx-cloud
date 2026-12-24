import { screen } from '@testing-library/react';
import { renderWithProviders } from '../../test/render';
import { PrivacyPage, TermsPage } from './LegalPages';

describe('legal pages', () => {
  it.each([
    ['terms', TermsPage],
    ['privacy', PrivacyPage],
  ])('%s shows the contact address as a mailto link', (_name, Page) => {
    renderWithProviders(<Page />);
    const links = screen.getAllByRole('link', {
      name: 'graphexecution@gmail.com',
    });
    expect(links[0]).toHaveAttribute('href', 'mailto:graphexecution@gmail.com');
  });
});
