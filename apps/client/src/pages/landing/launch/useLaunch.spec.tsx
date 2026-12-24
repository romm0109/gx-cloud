import { act, fireEvent, render, screen } from '@testing-library/react';
import { MemoryRouter, Route, Routes } from 'react-router';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { LandingPage } from '../LandingPage';
import { launch } from './launch';

vi.mock('./launch', () => ({ launch: vi.fn() }));
const played = vi.mocked(launch);

const open = () =>
  render(
    <MemoryRouter>
      <Routes>
        <Route path="/" element={<LandingPage />} />
        <Route path="/signup" element="the sign up page" />
        <Route path="/login" element="the log in page" />
      </Routes>
    </MemoryRouter>,
  );
const click = (name: string, init = {}) => fireEvent.click(screen.getAllByRole('link', { name })[0]!, init);

beforeEach(() => {
  played.mockReset().mockReturnValue(true);
});

describe('useLaunch', () => {
  it.each([
    ['Get started', 'the sign up page'],
    ['Log in', 'the log in page'],
  ])('plays the launch from %s, and goes there when the launch says so', (name, page) => {
    open();
    click(name);
    expect(played).toHaveBeenCalledTimes(1);
    expect(screen.queryByText(page)).toBeNull();
    act(() => played.mock.calls[0]![2]());
    expect(screen.getByText(page)).toBeInTheDocument();
  });

  it('stays a normal link when the launch can’t play', () => {
    played.mockReturnValue(false);
    open();
    click('Log in');
    expect(screen.getByText('the log in page')).toBeInTheDocument();
  });

  it('leaves other links and new-tab clicks alone', () => {
    open();
    click('How it works');
    // jsdom can't open a tab: stop the browser's own handling after React's.
    const stop = (e: Event) => e.preventDefault();
    window.addEventListener('click', stop);
    click('Get started', { metaKey: true });
    window.removeEventListener('click', stop);
    expect(played).not.toHaveBeenCalled();
  });
});
