import { act, render, screen } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { vi } from 'vitest';
import { mockFetch } from '../test/render';
import { STREAM_REFETCH_THROTTLE_MS, useRun, useRunStream } from './runs';

const RUN_ID = 'run_0192f0000000700000000000000000c3';

type Listener = (e: MessageEvent<string>) => void;

class StubEventSource {
  static instances: StubEventSource[] = [];
  listeners = new Map<string, Listener[]>();
  closed = false;
  constructor(
    readonly url: string,
    readonly init?: EventSourceInit,
  ) {
    StubEventSource.instances.push(this);
  }
  addEventListener(type: string, fn: Listener) {
    this.listeners.set(type, [...(this.listeners.get(type) ?? []), fn]);
  }
  close() {
    this.closed = true;
  }
  dispatch(type: string, data: unknown) {
    const e = new MessageEvent(type, { data: JSON.stringify(data) });
    for (const fn of this.listeners.get(type) ?? []) fn(e);
  }
}

function Probe({ runId }: { runId: string }) {
  useRunStream(runId, true);
  const { data } = useRun(runId);
  return <p>{data ? data.run.title : 'none'}</p>;
}

const run = (title: string) => ({ id: RUN_ID, title }) as unknown;

describe('useRunStream', () => {
  beforeEach(() => {
    StubEventSource.instances = [];
    vi.stubGlobal('EventSource', StubEventSource);
  });

  it('applies the snapshot, throttles refetches and closes on unmount', async () => {
    let title = 'From fetch';
    const fetch = mockFetch({
      [`GET /api/v1/runs/${RUN_ID}`]: () => ({
        status: 200,
        body: { run: run(title) },
      }),
    });
    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });
    const { unmount } = render(
      <QueryClientProvider client={queryClient}>
        <Probe runId={RUN_ID} />
      </QueryClientProvider>,
    );
    expect(await screen.findByText('From fetch')).toBeInTheDocument();
    expect(StubEventSource.instances).toHaveLength(1);
    const es = StubEventSource.instances[0]!;
    expect(es.url).toBe(`/api/v1/runs/${RUN_ID}/stream`);
    expect(es.init).toEqual({ withCredentials: true });

    act(() => es.dispatch('snapshot', { id: 0, run: run('From snapshot') }));
    expect(queryClient.getQueryData(['runs', 'detail', RUN_ID])).toEqual({
      run: run('From snapshot'),
    });
    expect(await screen.findByText('From snapshot')).toBeInTheDocument();

    const fetchesBefore = fetch.mock.calls.length;
    title = 'Refetched';
    vi.useFakeTimers({ shouldAdvanceTime: true });
    try {
      act(() => {
        es.dispatch('run_event', { id: 1 });
        vi.advanceTimersByTime(40);
        es.dispatch('run_event', { id: 2 });
        vi.advanceTimersByTime(40);
        es.dispatch('run_event', { id: 3 });
      });
      expect(fetch.mock.calls.length).toBe(fetchesBefore);
      await act(async () => {
        await vi.advanceTimersByTimeAsync(STREAM_REFETCH_THROTTLE_MS + 50);
      });
    } finally {
      vi.useRealTimers();
    }
    expect(await screen.findByText('Refetched')).toBeInTheDocument();
    const detailFetches = fetch.mock.calls
      .slice(fetchesBefore)
      .filter(([url]) => String(url).endsWith(`/runs/${RUN_ID}`));
    expect(detailFetches).toHaveLength(1);

    unmount();
    expect(es.closed).toBe(true);
  });

  it('closes the stream on end', async () => {
    mockFetch({
      [`GET /api/v1/runs/${RUN_ID}`]: () => ({
        status: 200,
        body: { run: run('x') },
      }),
    });
    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });
    render(
      <QueryClientProvider client={queryClient}>
        <Probe runId={RUN_ID} />
      </QueryClientProvider>,
    );
    await screen.findByText('x');
    const es = StubEventSource.instances[0]!;
    act(() => es.dispatch('end', { status: 'done' }));
    expect(es.closed).toBe(true);
  });

  it('opens a new stream when an ended run is active again (a resume), and none while it is ended', async () => {
    let status = 'running';
    mockFetch({
      [`GET /api/v1/runs/${RUN_ID}`]: () => ({
        status: 200,
        body: { run: { id: RUN_ID, title: status, status } },
      }),
    });
    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });
    render(
      <QueryClientProvider client={queryClient}>
        <Probe runId={RUN_ID} />
      </QueryClientProvider>,
    );
    await screen.findByText('running');
    expect(StubEventSource.instances).toHaveLength(1);
    const first = StubEventSource.instances[0]!;

    // The run is cancelled: the stream ends, and the refetched run opens no other one.
    status = 'cancelled';
    act(() => first.dispatch('end', { status }));
    expect(await screen.findByText('cancelled')).toBeInTheDocument();
    expect(first.closed).toBe(true);
    expect(StubEventSource.instances).toHaveLength(1);

    // Resumed: the run is active again and streams again.
    act(() => {
      queryClient.setQueryData(['runs', 'detail', RUN_ID], {
        run: { id: RUN_ID, title: 'resumed', status: 'starting' },
      });
    });
    expect(await screen.findByText('resumed')).toBeInTheDocument();
    expect(StubEventSource.instances).toHaveLength(2);
    expect(StubEventSource.instances[1]!.closed).toBe(false);
  });

  it('refetches a queued run on a run.status event and shows it starting, on the same stream', async () => {
    let status = 'queued';
    mockFetch({
      [`GET /api/v1/runs/${RUN_ID}`]: () => ({
        status: 200,
        body: { run: { id: RUN_ID, title: status, status } },
      }),
    });
    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });
    render(
      <QueryClientProvider client={queryClient}>
        <Probe runId={RUN_ID} />
      </QueryClientProvider>,
    );
    await screen.findByText('queued');
    expect(StubEventSource.instances).toHaveLength(1);
    const es = StubEventSource.instances[0]!;

    status = 'starting';
    act(() =>
      es.dispatch('run_event', {
        id: 1,
        type: 'run.status',
        payload: { from: 'queued', to: 'starting' },
      }),
    );
    expect(await screen.findByText('starting')).toBeInTheDocument();
    expect(es.closed).toBe(false);
    expect(StubEventSource.instances).toHaveLength(1);
  });
});
