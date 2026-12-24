import { fireEvent, screen } from '@testing-library/react';
import type { Run, Task } from '../../data/types';
import { mockFetch, renderWithProviders } from '../../test/render';
import { CancelRunConfirm } from './CancelRun';

const task = (id: number, state: Task['state']): Task => ({
  id,
  title: `Task ${id}`,
  state,
  deps: [],
  provider: 'claude',
  activity: '',
  summary: '',
});

const run = (tasks: Task[]): Run => ({
  id: 'run_0192f0000000700000000000000000d4',
  title: 'Add audit log',
  status: 'running',
  repos: [{ name: 'acme/api', base: 'main' }],
  branch: 'gx/run_0192f0000000700000000000000000d4',
  autonomy: 'ask',
  subscription: false,
  startedAt: 'Today, 09:41',
  compute: { usedMin: 10, counting: true },
  tasks,
  decisions: [],
  prs: [],
  questionIds: [],
});

const text = () =>
  screen.getByRole('alertdialog').querySelector('#cancel-t')!.textContent;

describe('CancelRunConfirm', () => {
  it('some task merged: published with a draft PR, Cancelled, still counts, resumable for 7 days', () => {
    renderWithProviders(
      <CancelRunConfirm
        run={run([task(1, 'merged'), task(2, 'running')])}
        real={false}
        onClose={() => {}}
      />,
    );
    expect(text()).toBe(
      "Cancel this run? The finished work is published, the unfinished work as a draft PR on gx/run_0192f0000000700000000000000000d4. The run ends Cancelled, the working hours it used still count, and it can be resumed for 7 days.",
    );
  });

  it('nothing merged and nothing started: no PR, and no hours used', () => {
    renderWithProviders(
      <CancelRunConfirm
        run={run([task(1, 'not_started')])}
        real={false}
        onClose={() => {}}
      />,
    );
    expect(text()).toBe(
      "Cancel this run? Nothing has started, so there's no PR and it won't use any of your working hours. The run ends Cancelled.",
    );
  });

  it('started but not merged: no PR, Cancelled, and the hours come back', () => {
    renderWithProviders(
      <CancelRunConfirm
        run={run([task(1, 'running'), task(2, 'not_started')])}
        real={false}
        onClose={() => {}}
      />,
    );
    expect(text()).toBe(
      "Cancel this run? No task has finished, so there's no PR. The run ends Cancelled and you get back the working hours it used.",
    );
  });

  it('calls the API and shows its error on failure', async () => {
    const fetch = mockFetch({
      'POST /api/v1/runs/run_0192f0000000700000000000000000d4/cancel': () => ({
        status: 409,
        body: {
          error: {
            code: 'run_already_ended',
            message: 'This run already ended.',
          },
        },
      }),
    });
    const onClose = vi.fn();
    renderWithProviders(
      <CancelRunConfirm
        run={run([task(1, 'running')])}
        real
        onClose={onClose}
      />,
    );
    fireEvent.click(screen.getByRole('button', { name: 'Cancel run' }));
    expect(await screen.findByRole('alert')).toHaveTextContent(
      'This run already ended.',
    );
    expect(fetch).toHaveBeenCalledTimes(1);
    expect(onClose).not.toHaveBeenCalled();
  });
});
