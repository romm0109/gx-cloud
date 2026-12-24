import { useState } from 'react';
import { act, fireEvent, render, screen, within } from '@testing-library/react';
import { createMemoryRouter, Outlet, RouterProvider } from 'react-router';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { AppShell } from '../components/AppShell';
import { resetControlsSide } from './controlsSide';
import { usePageActions, type PageAction } from './PageActions';
import { mockFetch } from '../test/render';

const PHONE = '(max-width: 599px)';
const RAIL = '(min-width: 600px) and (pointer: coarse)';

function stubMedia(on: string[]) {
  vi.stubGlobal('matchMedia', (q: string) => ({
    matches: on.includes(q),
    media: q,
    addEventListener: () => undefined,
    removeEventListener: () => undefined,
  }));
}

afterEach(() => {
  vi.unstubAllGlobals();
  localStorage.clear();
  resetControlsSide();
  delete document.documentElement.dataset.controls;
  vi.restoreAllMocks();
});

let mounts = 0;
function Page({ initial, onSelect }: { initial: PageAction[]; onSelect?: () => void }) {
  const [disabled, setDisabled] = useState(false);
  const [show, setShow] = useState(true);
  usePageActions(
    show
      ? initial.map((a, i) => ({ ...a, disabled: i === 0 ? disabled : a.disabled, onSelect: a.onSelect ?? onSelect }))
      : [],
  );
  useState(() => mounts++);
  return (
    <div>
      <button onClick={() => setDisabled(true)}>disable</button>
      <button onClick={() => setShow(false)}>hide</button>
    </div>
  );
}

const A = (id: string, kind?: PageAction['kind'], extra: Partial<PageAction> = {}): PageAction => ({
  id,
  label: id,
  icon: 'play',
  kind,
  ...extra,
});

function setup(media: string[], actions: PageAction[], onSelect?: () => void) {
  stubMedia(media);
  mockFetch({
    'GET /api/v1/notifications': () => ({ status: 200, body: { items: [], unreadCount: 0 } }),
  });
  const router = createMemoryRouter(
    [{ path: '/', element: <AppShell />, children: [{ index: true, element: <Page initial={actions} onSelect={onSelect} /> }] }],
  );
  return render(
    <QueryClientProvider client={new QueryClient()}>
      <RouterProvider router={router} />
    </QueryClientProvider>,
  );
}

void Outlet;

describe('page actions', () => {
  it('rail: shows actions with the primary last', () => {
    setup([RAIL], [A('Go', 'primary'), A('Stop', 'danger')]);
    const slot = document.querySelector('.rail-actions') as HTMLElement;
    const names = within(slot).getAllByRole('button').map((b) => b.getAttribute('aria-label'));
    expect(names).toEqual(['Stop', 'Go']);
  });

  it('phone: shows the action bar; desktop: nothing', () => {
    const { unmount } = setup([PHONE], [A('Go', 'primary'), A('Stop')]);
    const bar = screen.getByRole('toolbar', { name: 'Page actions' });
    expect(within(bar).getAllByRole('button')).toHaveLength(2);
    unmount();
    setup([], [A('Go', 'primary'), A('Stop')]);
    expect(screen.queryByRole('toolbar')).toBeNull();
    expect(document.querySelector('.rail-actions')).toBeNull();
  });

  it('updating disabled re-renders without remounting; unmount removes actions', () => {
    mounts = 0;
    setup([RAIL], [A('Go', 'primary'), A('Stop')]);
    const slot = document.querySelector('.rail-actions') as HTMLElement;
    fireEvent.click(screen.getByText('disable'));
    expect((within(slot).getByRole('button', { name: 'Stop' }) as HTMLButtonElement).disabled).toBe(false);
    expect((within(slot).getByRole('button', { name: 'Go' }) as HTMLButtonElement).disabled).toBe(true);
    expect(mounts).toBe(1);
    fireEvent.click(screen.getByText('hide'));
    expect(within(slot).queryAllByRole('button')).toHaveLength(0);
  });

  it('two primaries: only the last is filled', () => {
    vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    setup([RAIL], [A('One', 'primary'), A('Two', 'primary')]);
    const slot = document.querySelector('.rail-actions') as HTMLElement;
    expect(slot.querySelectorAll('.page-action-primary')).toHaveLength(1);
    expect(within(slot).getByRole('button', { name: 'Two' }).className).toContain('page-action-primary');
  });

  it('rail: 5 actions give 4 plus a More actions sheet', () => {
    setup([RAIL], ['a', 'b', 'c', 'd', 'e'].map((x) => A(x)));
    const slot = document.querySelector('.rail-actions') as HTMLElement;
    expect(within(slot).queryByRole('button', { name: 'e' })).toBeNull();
    fireEvent.click(within(slot).getByRole('button', { name: 'More actions' }));
    const sheet = screen.getByRole('dialog', { name: 'More actions' });
    expect(within(sheet).getByRole('button', { name: 'e' })).toBeTruthy();
  });

  it('onSelect fires on click; to actions are links', () => {
    const onSelect = vi.fn();
    setup([RAIL], [A('Go', 'primary'), A('Open', undefined, { to: '/runs' })], onSelect);
    expect(screen.getByRole('link', { name: 'Open' }).getAttribute('href')).toBe('/runs');
    fireEvent.click(screen.getByRole('button', { name: 'Go' }));
    expect(onSelect).toHaveBeenCalledTimes(1);
  });

  it('phone with controls left: primary is first', () => {
    localStorage.setItem('gx-controls-side', 'left');
    setup([PHONE], [A('Go', 'primary'), A('Stop')]);
    const bar = screen.getByRole('toolbar', { name: 'Page actions' });
    expect(within(bar).getAllByRole('button')[0]!.getAttribute('aria-label')).toBe('Go');
  });

  it('phone with controls right: primary is last', () => {
    setup([PHONE], [A('Go', 'primary'), A('Stop')]);
    const bar = screen.getByRole('toolbar', { name: 'Page actions' });
    expect(within(bar).getAllByRole('button')[1]!.getAttribute('aria-label')).toBe('Go');
    void act;
  });
});
