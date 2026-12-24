import { fireEvent, render, screen } from '@testing-library/react';
import type { Run } from '../../data/types';
import { ActivityFeed, ACTIVITY_RECENT } from './ActivityFeed';

const base = {
  id: 'run_x',
  title: 'T',
  status: 'setting_up',
  repos: [],
  tasks: [],
  decisions: [],
  prs: [],
} as unknown as Run;
const at = (s: number) =>
  new Date(Date.UTC(2026, 10, 20, 12, 0, s)).toISOString();
const lines = (n: number) =>
  Array.from({ length: n }, (_, i) => ({
    at: at(i),
    message: `Step ${i + 1}`,
  }));

describe('ActivityFeed', () => {
  const texts = () =>
    screen
      .getAllByRole('listitem')
      .map((li) => li.textContent?.replace(/\d{1,2}:\d{2}:\d{2}.*$/, '').trim());

  it('shows only what the run is doing now, and the rest on asking', () => {
    render(<ActivityFeed run={{ ...base, activity: lines(3) }} />);
    expect(texts()).toEqual(['Step 3 (in progress)']);
    fireEvent.click(screen.getByRole('button', { name: 'Show all 3' }));
    expect(texts()).toEqual(['Step 1', 'Step 2', 'Step 3 (in progress)']);
    expect(screen.queryByRole('button', { name: /Show/ })).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'Collapse' }));
    expect(texts()).toEqual(['Step 3 (in progress)']);
    expect(screen.queryByRole('button', { name: 'Collapse' })).toBeNull();
  });

  it('opens a long feed in two steps, the last 5 then all, and has no "now" line once the run ended', () => {
    const n = ACTIVITY_RECENT + 3;
    render(<ActivityFeed run={{ ...base, status: 'done', activity: lines(n) }} />);
    expect(screen.getAllByRole('listitem')).toHaveLength(1);
    expect(screen.queryByText(/in progress/)).toBeNull();
    fireEvent.click(
      screen.getByRole('button', { name: `Show last ${ACTIVITY_RECENT}` }),
    );
    expect(screen.getAllByRole('listitem')).toHaveLength(ACTIVITY_RECENT);
    fireEvent.click(screen.getByRole('button', { name: `Show all ${n}` }));
    expect(screen.getAllByRole('listitem')).toHaveLength(n);
    expect(screen.getByText('Step 1')).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Collapse' }));
    expect(screen.getAllByRole('listitem')).toHaveLength(1);
  });

  it('renders a single line without buttons', () => {
    render(<ActivityFeed run={{ ...base, activity: lines(1) }} />);
    expect(screen.queryByRole('button')).toBeNull();
  });

  it('shows the demo step’s progress lines while the run is wrapping up', () => {
    const activity = [
      'Opening pull requests',
      'Recording the demo',
      'Recording: Check out',
    ].map((message, i) => ({ at: at(i), message }));
    render(<ActivityFeed run={{ ...base, status: 'opening_prs', activity }} />);
    fireEvent.click(screen.getByRole('button', { name: 'Show all 3' }));
    expect(screen.getByText('Recording the demo')).toBeInTheDocument();
    expect(screen.getByText('(in progress)').parentElement).toHaveTextContent(
      'Recording: Check out',
    );
  });

  it('renders nothing without activity (sample runs)', () => {
    const { container } = render(<ActivityFeed run={base} />);
    expect(container).toBeEmptyDOMElement();
  });
});
