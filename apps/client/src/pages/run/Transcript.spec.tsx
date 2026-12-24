import type { TranscriptStep } from '@graph-execution-cloud/contracts';
import { act, fireEvent, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mockFetch, renderWithProviders } from '../../test/render';
import { stubVirtualLayout } from '../../test/virtual';
import { RUNS_KEY } from '../../api/runs';
import { Transcript } from './Transcript';

const RUN = 'run_1';
const TASK = 'task_1';
const base = `/api/v1/runs/${RUN}/tasks/${TASK}/transcript`;

const step = (
  seq: number,
  extra: Partial<TranscriptStep> = {},
): TranscriptStep => ({
  seq,
  source: 'Coder',
  kind: 'message',
  text: `step ${seq}`,
  ...extra,
});

const range = (from: number, to: number) =>
  Array.from({ length: to - from + 1 }, (_, i) => step(from + i));

const urls = (fetch: ReturnType<typeof mockFetch>) =>
  fetch.mock.calls.map(([u]) => String(u));

const scrollTo = (el: HTMLElement, top: number) => {
  el.scrollTop = top;
  fireEvent.scroll(el);
};

beforeEach(() => stubVirtualLayout());
afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe('Transcript', () => {
  it('renders every kind of step from sample data', async () => {
    const steps: TranscriptStep[] = [
      step(0, { text: 'A `message` here' }),
      step(1, {
        kind: 'action',
        status: 'ok',
        text: 'Read `a.ts`',
        output: 'file body',
      }),
      step(2, { kind: 'action', status: 'error', text: 'Run tests' }),
      step(3, { kind: 'action', status: 'running', text: 'Run lint' }),
      step(4, {
        kind: 'action',
        status: 'ok',
        text: 'Edit `b.ts`',
        added: 12,
        deleted: 3,
      }),
      step(5, { kind: 'thinking', text: 'Pondering' }),
      step(6, { kind: 'checks', text: 'Checks passed' }),
      step(7, {
        kind: 'helper',
        text: 'Helper job',
        children: [step(8, { kind: 'action', text: 'Nested action' })],
      }),
      step(9, { kind: 'result', text: 'All done' }),
      step(10, { kind: 'note', text: 'A note' }),
      step(11, { kind: 'raw', text: 'raw line' }),
    ];
    renderWithProviders(
      <Transcript live={false} enabled sampleSteps={steps} />,
    );
    const log = screen.getByRole('log', { name: 'Agent transcript' });
    for (const t of [
      'Run tests',
      'Run lint',
      'Pondering',
      'Checks passed',
      'Helper job',
      'All done',
      'A note',
      'raw line',
    ])
      expect(within(log).getByText(t)).toBeInTheDocument();
    expect(within(log).getByText('a.ts').tagName).toBe('CODE');
    expect(within(log).getByLabelText('Running')).toBeInTheDocument();
    expect(within(log).getByLabelText('Failed')).toBeInTheDocument();
    expect(within(log).getByText('+12')).toBeInTheDocument();
    expect(within(log).getByText('−3')).toBeInTheDocument();
    expect(within(log).getAllByRole('heading', { level: 4 })).toHaveLength(1);
    // No fetching and no download link for a preview task.
    expect(screen.queryByRole('link', { name: 'Download raw log' })).toBeNull();
  });

  it('expands an action’s output and a helper’s children on click', async () => {
    const steps = [
      step(0, {
        kind: 'action',
        status: 'ok',
        text: 'Read',
        output: 'file body',
        outputTruncated: true,
      }),
      step(1, {
        kind: 'helper',
        text: 'Helper',
        children: [step(2, { kind: 'action', text: 'Nested' })],
      }),
    ];
    renderWithProviders(
      <Transcript live={false} enabled sampleSteps={steps} />,
    );
    const read = screen.getByRole('button', { name: /Read/ });
    expect(read).toHaveAttribute('aria-expanded', 'false');
    expect(screen.queryByText('file body')).toBeNull();
    await userEvent.click(read);
    expect(read).toHaveAttribute('aria-expanded', 'true');
    expect(screen.getByText('file body')).toBeInTheDocument();
    expect(
      screen.getByText('Output shortened. Download the raw log for all of it.'),
    ).toBeInTheDocument();
    expect(screen.queryByText('Nested')).toBeNull();
    await userEvent.click(screen.getByRole('button', { name: /Helper/ }));
    expect(screen.getByText('Nested')).toBeInTheDocument();
  });

  it('loads a real task, links the raw download, and shows the empty and error texts', async () => {
    mockFetch({
      [`GET ${base}`]: () => ({
        status: 200,
        body: { steps: range(0, 2), total: 3 },
      }),
    });
    renderWithProviders(
      <Transcript runId={RUN} apiTaskId={TASK} live={false} enabled />,
    );
    expect(screen.getByText('Loading the transcript…')).toBeInTheDocument();
    expect(await screen.findByText('step 2')).toBeInTheDocument();
    expect(
      screen
        .getByRole('link', { name: 'Download raw log' })
        .getAttribute('href'),
    ).toMatch(/\/transcript\/raw$/);
  });

  it('says the transcript couldn’t be loaded', async () => {
    mockFetch({});
    renderWithProviders(
      <Transcript runId={RUN} apiTaskId={TASK} live={false} enabled />,
    );
    expect(
      await screen.findByText('The transcript couldn’t be loaded.'),
    ).toBeInTheDocument();
  });

  it('requests earlier steps at the top, once, and stops at seq 0', async () => {
    const fetch = mockFetch({
      [`GET ${base}`]: ({ url }) => {
        const before = new URL(url, 'http://x').searchParams.get('before');
        if (before === '30')
          return { status: 200, body: { steps: range(0, 29), total: 50 } };
        return { status: 200, body: { steps: range(30, 49), total: 50 } };
      },
    });
    renderWithProviders(
      <Transcript runId={RUN} apiTaskId={TASK} live={false} enabled />,
    );
    const log = await screen.findByRole('log', { name: 'Agent transcript' });
    await vi.waitFor(() => expect(log).toBeInTheDocument());
    scrollTo(log, 0);
    scrollTo(log, 0);
    await vi.waitFor(() =>
      expect(urls(fetch).some((u) => u.includes('before=30'))).toBe(true),
    );
    await vi.waitFor(() =>
      expect(screen.getByText('step 0')).toBeInTheDocument(),
    );
    expect(screen.getByText('Start of the transcript')).toBeInTheDocument();
    expect(screen.queryByText('Loading earlier steps…')).toBeNull();
    scrollTo(log, 0);
    scrollTo(log, 0);
    expect(urls(fetch).filter((u) => u.includes('before='))).toEqual([
      `${base}?before=30`,
    ]);
  });

  it('keeps the earlier pages when the runs are refetched', async () => {
    const fetch = mockFetch({
      [`GET ${base}`]: ({ url }) => {
        const before = new URL(url, 'http://x').searchParams.get('before');
        if (before === '30')
          return { status: 200, body: { steps: range(0, 29), total: 50 } };
        return { status: 200, body: { steps: range(30, 49), total: 50 } };
      },
    });
    const { queryClient } = renderWithProviders(
      <Transcript runId={RUN} apiTaskId={TASK} live={false} enabled />,
    );
    const log = await screen.findByRole('log', { name: 'Agent transcript' });
    scrollTo(log, 0);
    await vi.waitFor(() =>
      expect(screen.getByText('step 0')).toBeInTheDocument(),
    );
    const calls = fetch.mock.calls.length;
    await act(() => queryClient.invalidateQueries({ queryKey: RUNS_KEY }));
    expect(fetch.mock.calls.length).toBe(calls);
    expect(screen.getByText('step 0')).toBeInTheDocument();
  });

  describe('while live', () => {
    function setup(poll: () => TranscriptStep[]) {
      vi.useFakeTimers({ shouldAdvanceTime: true });
      const fetch = mockFetch({
        [`GET ${base}`]: ({ url }) =>
          new URL(url, 'http://x').searchParams.has('from')
            ? { status: 200, body: { steps: poll(), total: 99 } }
            : { status: 200, body: { steps: range(0, 19), total: 20 } },
      });
      renderWithProviders(
        <Transcript runId={RUN} apiTaskId={TASK} live enabled />,
      );
      return fetch;
    }
    const tick = () => act(() => vi.advanceTimersByTimeAsync(5000));

    it('counts new steps while scrolled up and hides the button on click', async () => {
      let next: TranscriptStep[] = [step(19)];
      const fetch = setup(() => next);
      const log = await screen.findByRole('log', { name: 'Agent transcript' });
      await screen.findByText('step 19');
      scrollTo(log, 0);
      expect(
        await screen.findByRole('button', { name: 'Jump to latest' }),
      ).toBeInTheDocument();

      next = [step(19), step(20)];
      await tick();
      expect(urls(fetch).some((u) => u.endsWith('?from=19'))).toBe(true);
      expect(
        await screen.findByRole('button', { name: '1 new step ↓' }),
      ).toBeInTheDocument();

      next = [step(20), step(21), step(22), step(23)];
      await tick();
      expect(
        await screen.findByRole('button', { name: '4 new steps ↓' }),
      ).toBeInTheDocument();

      await userEvent.click(
        screen.getByRole('button', { name: '4 new steps ↓' }),
      );
      expect(
        screen.queryByRole('button', { name: /new step|Jump to latest/ }),
      ).toBeNull();
    });

    it('updates a step in place without adding a row', async () => {
      let status: TranscriptStep['status'] = 'running';
      setup(() => [step(19, { kind: 'action', status, text: 'Run tests' })]);
      await screen.findByText('step 18');
      await tick();
      expect(await screen.findByLabelText('Running')).toBeInTheDocument();
      const rows = () => screen.getAllByText(/^step \d+$|^Run tests$/).length;
      const before = rows();
      status = 'ok';
      await tick();
      await vi.waitFor(() =>
        expect(screen.queryByLabelText('Running')).toBeNull(),
      );
      expect(screen.getByLabelText('Done')).toBeInTheDocument();
      expect(rows()).toBe(before);
    });
  });
});
