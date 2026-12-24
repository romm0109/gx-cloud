import { useEffect, useRef } from 'react';
import { act, render, screen, within, fireEvent } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { createMemoryRouter, RouterProvider } from 'react-router';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { mockFetch, renderWithProviders } from '../test/render';
import { AppShell } from './AppShell';
import { resetControlsSide } from '../layout/controlsSide';

type Listener = () => void;
const PHONE = '(max-width: 599px)';
const RAIL = '(min-width: 600px) and (pointer: coarse)';

function stubMedia(on: string[]) {
  const state = { on, listeners: new Set<Listener>() };
  vi.stubGlobal('matchMedia', (q: string) => ({
    get matches() {
      return state.on.includes(q);
    },
    media: q,
    addEventListener: (_: string, l: Listener) => state.listeners.add(l),
    removeEventListener: (_: string, l: Listener) => state.listeners.delete(l),
  }));
  return {
    state,
    set(next: string[]) {
      act(() => {
        state.on = next;
        state.listeners.forEach((l) => l());
      });
    },
  };
}

afterEach(() => {
  vi.unstubAllGlobals();
  localStorage.clear();
  resetControlsSide();
  delete document.documentElement.dataset.controls;
});

const routes = {
  'GET /api/v1/notifications': () => ({
    status: 200,
    body: { items: [], unreadCount: 3 },
  }),
};

describe('AppShell', () => {
  it('does not open the tab you are already on again', () => {
    stubMedia([]);
    mockFetch(routes);
    const router = createMemoryRouter(
      [{ path: '*', element: <AppShell /> }],
      { initialEntries: ['/runs'] },
    );
    render(
      <QueryClientProvider client={new QueryClient()}>
        <RouterProvider router={router} />
      </QueryClientProvider>,
    );
    const key = router.state.location.key;
    fireEvent.click(screen.getByRole('link', { name: 'Runs' }));
    expect(router.state.location.key).toBe(key);
  });

  it('shows the gx logo in the top-left brand, drawn from theme variables', () => {
    stubMedia([]);
    mockFetch({});
    renderWithProviders(<AppShell />);
    const brand = screen.getByRole('link', { name: /gx Cloud/ });
    const logo = within(brand).getByTestId('gx-logo');
    expect(logo.tagName.toLowerCase()).toBe('svg');
    expect(logo.querySelectorAll('circle')).toHaveLength(3);
    expect(logo.querySelector('rect')?.getAttribute('fill')).toBe('var(--logo-bg)');
  });

  it('desktop: keeps today’s top bar', () => {
    stubMedia([]);
    mockFetch(routes);
    renderWithProviders(<AppShell />);
    const nav = screen.getByRole('navigation', { name: 'Main' });
    for (const n of ['Runs', 'Usage', 'Settings'])
      expect(within(nav).getByRole('link', { name: n })).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Log out' })).toBeTruthy();
    expect(screen.getByRole('banner')).toBeTruthy();
  });

  it('phone: tab bar of destinations, a bell that opens the notification center, and a More sheet', async () => {
    stubMedia([PHONE]);
    mockFetch(routes);
    renderWithProviders(<AppShell />);
    const nav = screen.getByRole('navigation', { name: 'Main' });
    const tabs = within(nav).getAllByRole('link').map((a) => a.textContent);
    expect(tabs).toEqual(['Runs', 'Usage', 'Settings']);
    const bell = within(screen.getByRole('banner')).getByRole('button', { name: /Notifications/ });
    expect(bell).toHaveAttribute('aria-expanded', 'false');
    fireEvent.click(bell);
    expect(bell).toHaveAttribute('aria-expanded', 'true');
    expect(screen.getByRole('link', { name: /See all/ })).toHaveAttribute('href', '/notifications');
    fireEvent.click(screen.getByRole('button', { name: 'More' }));
    const sheet = screen.getByRole('dialog', { name: 'More' });
    expect(within(sheet).getByRole('button', { name: 'Log out' })).toBeTruthy();
    fireEvent.keyDown(document, { key: 'Escape' });
    expect(screen.queryByRole('dialog')).toBeNull();
  });

  it('phone: hides the tab bar while a field has focus', () => {
    stubMedia([PHONE]);
    mockFetch(routes);
    const { container } = renderWithProviders(<AppShell />);
    const input = document.createElement('input');
    document.body.appendChild(input);
    act(() => input.focus());
    expect(container.querySelector('.shell')?.getAttribute('data-keyboard')).toBe('up');
    act(() => input.blur());
    expect(container.querySelector('.shell')?.getAttribute('data-keyboard')).toBeNull();
    input.remove();
  });

  it('rail: a rail nav and no top header; controls side follows the setting', () => {
    stubMedia([RAIL]);
    localStorage.setItem('gx-controls-side', 'left');
    mockFetch(routes);
    const { container } = renderWithProviders(<AppShell />);
    expect(screen.queryByRole('banner')).toBeNull();
    const nav = screen.getByRole('navigation', { name: 'Main' });
    expect(nav.classList.contains('shell-rail')).toBe(true);
    expect(within(nav).getAllByRole('link', { name: /Runs|Usage|Settings/ }).map((a) => a.textContent))
      .toEqual(['Runs', 'Usage', 'Settings']);
    expect(within(nav).queryByText('Needs you')).toBeNull();
    expect(within(nav).getByRole('button', { name: /^Notifications/ })).toBeTruthy();
    expect(container.querySelector('.shell')?.getAttribute('data-controls')).toBe('left');
    expect(screen.getByRole('button', { name: 'More' })).toBeTruthy();
  });

  it('keeps the outlet mounted across mode changes', () => {
    const media = stubMedia([PHONE]);
    mockFetch(routes);
    let mounts = 0;
    const ids: number[] = [];
    function Child() {
      const id = useRef(Math.random());
      ids.push(id.current);
      useEffect(() => {
        mounts++;
      }, []);
      return <p>child</p>;
    }
    const router = createMemoryRouter(
      [{ element: <AppShell />, children: [{ path: '/', element: <Child /> }] }],
      { initialEntries: ['/'] },
    );
    render(
      <QueryClientProvider client={new QueryClient()}>
        <RouterProvider router={router} />
      </QueryClientProvider>,
    );
    media.set([RAIL]);
    expect(screen.getByRole('navigation', { name: 'Main' }).className).toContain('shell-rail');
    media.set([]);
    media.set([PHONE]);
    expect(mounts).toBe(1);
    expect(new Set(ids).size).toBe(1);
  });
});
