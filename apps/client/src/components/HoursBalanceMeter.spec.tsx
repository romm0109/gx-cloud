import type { HoursBalanceView } from '@graph-execution-cloud/contracts';
import { act, render, screen } from '@testing-library/react';
import { HoursBalanceMeter } from './HoursBalanceMeter';

const H = 60 * 60_000;

const run = (id: string, counting: boolean) => ({
  id,
  title: `Run ${id}`,
  status: 'running' as const,
  needsInput: false,
  paused: false,
  counting,
  usedMs: 0,
});

const hours = (over: Partial<HoursBalanceView> = {}): HoursBalanceView => ({
  grantedMs: 10 * H,
  usedMs: 0,
  leftMs: 10 * H,
  trial: 'none',
  onTrial: false,
  activeRuns: [],
  ...over,
});

const meter = () => screen.getByRole('meter', { name: 'Working hours left' });

describe('HoursBalanceMeter', () => {
  afterEach(() => vi.useRealTimers());

  it('shows the hours left, who shares them, and no reset', () => {
    render(<HoursBalanceMeter hours={hours({ leftMs: 6 * H + 20 * 60_000 })} />);
    expect(screen.getByText('6 h 20 min left')).toBeInTheDocument();
    expect(meter()).toHaveAttribute('aria-valuetext', '6 h 20 min left');
    expect(screen.getByText(/Shared by all your runs/)).toBeInTheDocument();
    expect(screen.queryByText(/Resets at/)).toBeNull();
    expect(screen.queryByText('Need more hours?')).toBeNull();
  });

  it('says "of your free trial" while only a trial grant exists', () => {
    render(
      <HoursBalanceMeter
        hours={hours({ trial: 'active', onTrial: true, leftMs: 10 * H })}
      />,
    );
    expect(screen.getByText('10 h left of your free trial')).toBeInTheDocument();
  });

  it('says "No hours left" at 0, with the email link', () => {
    render(
      <HoursBalanceMeter hours={hours({ leftMs: 0, trial: 'used_elsewhere' })} compact />,
    );
    expect(screen.getByText('No hours left')).toBeInTheDocument();
    expect(
      screen.getByRole('link', { name: 'Need more hours?' }),
    ).toHaveAttribute('href', expect.stringMatching(/^mailto:.+\?subject=More%20gx%20Cloud%20hours$/));
    expect(screen.queryByRole('link', { name: 'Connect GitHub' })).toBeNull();
  });

  it('offers to connect GitHub with no trial and no hours', () => {
    render(<HoursBalanceMeter hours={hours({ leftMs: 0, grantedMs: 0, trial: 'none' })} />);
    expect(
      screen.getByText('Connect GitHub to get 10 free hours'),
    ).toBeInTheDocument();
    expect(screen.getByRole('link', { name: 'Connect GitHub' })).toHaveAttribute(
      'href',
      expect.stringContaining('/api/v1/github/connect'),
    );
    expect(screen.queryByText('No hours left')).toBeNull();
  });

  it('turns to the warning tone and offers the email under 1 h, in the compact meter', () => {
    const { rerender } = render(
      <HoursBalanceMeter hours={hours({ leftMs: 2 * H })} compact />,
    );
    expect(document.querySelector('[data-tone]')).toHaveAttribute('data-tone', 'ok');
    expect(screen.queryByRole('link', { name: 'Need more hours?' })).toBeNull();

    rerender(<HoursBalanceMeter hours={hours({ leftMs: 59 * 60_000 })} compact />);
    expect(document.querySelector('[data-tone]')).toHaveAttribute('data-tone', 'warn');
    expect(screen.getByText('59 min left')).toBeInTheDocument();
    expect(screen.getByRole('link', { name: 'Need more hours?' })).toBeInTheDocument();
  });

  it('fills the bar by left over the larger of left and 10 h', () => {
    const { rerender } = render(<HoursBalanceMeter hours={hours({ leftMs: 5 * H })} />);
    expect(screen.getByTestId('hours-balance-fill')).toHaveStyle({ width: '50%' });
    rerender(<HoursBalanceMeter hours={hours({ leftMs: 40 * H })} />);
    expect(screen.getByTestId('hours-balance-fill')).toHaveStyle({ width: '100%' });
  });

  it('ticks locally: two counting runs over 10 minutes spend 20 minutes', () => {
    vi.useFakeTimers();
    render(
      <HoursBalanceMeter
        hours={hours({
          leftMs: 5 * H,
          activeRuns: [run('a', true), run('b', true), run('c', false)],
        })}
      />,
    );
    expect(screen.getByText('5 h left')).toBeInTheDocument();
    act(() => {
      vi.advanceTimersByTime(10 * 60_000);
    });
    expect(screen.getByText('4 h 40 min left')).toBeInTheDocument();
  });

  it('does not tick while no run counts', () => {
    vi.useFakeTimers();
    render(
      <HoursBalanceMeter hours={hours({ leftMs: 5 * H, activeRuns: [run('a', false)] })} />,
    );
    act(() => {
      vi.advanceTimersByTime(10 * 60_000);
    });
    expect(screen.getByText('5 h left')).toBeInTheDocument();
  });
});
