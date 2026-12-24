import { screen } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { renderWithProviders } from '../../test/render';
import { LandingPage } from './LandingPage';

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

describe('LandingPage', () => {
  it('has one h1 and the section headings in order', () => {
    renderWithProviders(<LandingPage />);
    const h1 = screen.getAllByRole('heading', { level: 1 });
    expect(h1).toHaveLength(1);
    expect(h1[0]).toHaveAccessibleName('Hand off the spec. Come back to a PR.');
    const h2 = screen.getAllByRole('heading', { level: 2 });
    const titles = [
      "AI agents can write code. They can't finish a big feature alone.",
      'One sentence to your agent. One PR per repo.',
      'Built on graph-execution.',
      'Your next feature is one sentence away.',
    ];
    expect(h2).toHaveLength(titles.length);
    titles.forEach((title, i) => expect(h2[i]).toHaveAccessibleName(title));
    expect(screen.getAllByRole('heading', { level: 3 }).map((h) => h.textContent)).toEqual([
      'One sentence to your agent.',
      'It becomes a task graph.',
      'Agents build it in a sandbox.',
      'Only the real decisions reach you.',
      'Tested before anyone reads it.',
      'Reviewed against your standards.',
      'You get pull requests.',
    ]);
  });

  it('says what the trial gives, without prices', () => {
    renderWithProviders(<LandingPage />);
    expect(
      screen.getByText('Start with 10 free working hours.'),
    ).toBeInTheDocument();
    expect(document.body.textContent).not.toMatch(/\$\d/);
  });

  it('links to sign up, log in and the open-source project', () => {
    renderWithProviders(<LandingPage />);
    const getStarted = screen.getAllByRole('link', { name: 'Get started' });
    expect(getStarted).toHaveLength(3);
    for (const l of getStarted) expect(l).toHaveAttribute('href', '/signup');
    const logIn = screen.getAllByRole('link', { name: 'Log in' });
    expect(logIn.length).toBeGreaterThan(0);
    for (const l of logIn) expect(l).toHaveAttribute('href', '/login');

    const gh = screen.getByRole('link', { name: 'View on GitHub' });
    expect(gh).toHaveAttribute('href', 'https://github.com/romm0109/graph-execution');
    expect(gh).toHaveAttribute('target', '_blank');
    expect(gh).toHaveAttribute('rel', 'noopener noreferrer');
    const npm = screen.getByRole('link', { name: 'graph-execution on npm' });
    expect(npm).toHaveAttribute('href', 'https://www.npmjs.com/package/graph-execution');
    expect(npm).toHaveAttribute('target', '_blank');
    expect(npm).toHaveAttribute('rel', 'noopener noreferrer');

    expect(screen.getByRole('link', { name: 'How it works' })).toHaveAttribute('href', '#how');
    expect(document.getElementById('how')).not.toBeNull();
    expect(screen.queryByRole('navigation', { name: 'Main' })).not.toBeInTheDocument();
  });

  it('shows a logged-in visitor their account and sends every call to action into the app', () => {
    renderWithProviders(
      <LandingPage
        me={{
          id: 'usr_1',
          email: 'maya@acme.dev',
          emailVerified: true,
          approval: 'approved',
          timezone: null,
          hasPassword: true,
          google: null,
          createdAt: '2026-11-19T12:00:00.000Z',
        }}
      />,
    );
    expect(screen.getByText('maya@acme.dev')).toBeInTheDocument();
    expect(screen.queryByRole('link', { name: 'Log in' })).not.toBeInTheDocument();
    expect(screen.queryByRole('link', { name: 'Sign up' })).not.toBeInTheDocument();
    expect(screen.queryByRole('link', { name: 'Get started' })).not.toBeInTheDocument();
    const toRuns = screen.getAllByRole('link', { name: /^(Go to runs|Your runs)$/ });
    expect(toRuns).toHaveLength(4);
    for (const l of toRuns) expect(l).toHaveAttribute('href', '/home');
  });

  it('sets the title and forces dark while mounted', () => {
    document.title = 'before';
    document.documentElement.dataset.theme = 'light';
    const { unmount } = renderWithProviders(<LandingPage />);
    expect(document.title).toBe('gx Cloud: from PRD to pull requests');
    expect(document.documentElement.dataset.theme).toBe('dark');
    unmount();
    expect(document.title).toBe('before');
    expect(document.documentElement.dataset.theme).toBe('light');
    delete document.documentElement.dataset.theme;
  });

  it('shows everything at once with reduced motion and starts no timers', () => {
    vi.stubGlobal('matchMedia', (q: string) => ({
      matches: q === '(prefers-reduced-motion: reduce)',
      media: q,
      addEventListener: () => undefined,
      removeEventListener: () => undefined,
    }));
    vi.useFakeTimers({ toFake: ['setTimeout', 'setInterval', 'requestAnimationFrame'] });
    const raf = vi.spyOn(window, 'requestAnimationFrame');
    const { container } = renderWithProviders(<LandingPage />);
    const scenes = container.querySelectorAll('.ls-scene');
    expect(scenes).toHaveLength(4);
    for (const el of scenes) expect(el).toHaveClass('is-on');
    expect(container.querySelector('.ls-op')).toHaveAttribute('data-phase', 'hero');
    expect(screen.queryByRole('button', { name: /skip/i })).toBeNull();
    expect(container.querySelector('[data-node="pr"]')).toHaveAttribute('data-state', 'done');
    expect(document.querySelector('.lf')).toBeNull();
    expect(vi.getTimerCount()).toBe(0);
    expect(raf).not.toHaveBeenCalled();
    expect(container.querySelectorAll('.wt-list > li')).toHaveLength(7);
  });
});
