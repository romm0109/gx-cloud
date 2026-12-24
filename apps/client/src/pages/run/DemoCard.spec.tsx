import {
  DEMO_REASON_TEXT,
  DEMO_REASONS,
  type DemoView,
} from '@graph-execution-cloud/contracts';
import { fireEvent, render, screen } from '@testing-library/react';
import { DemoCard, demoVideoUrl } from './DemoCard';

const RUN_ID = 'run_0192f0000000700000000000000000d9';

const recordedDemo = (over: Partial<DemoView> = {}): DemoView => ({
  status: 'recorded',
  reason: null,
  detail: null,
  manifestKey: 'demo/manifest.json',
  plan: 'Shows adding an item to the cart and checking out.',
  videos: [
    { title: 'Add to cart', videoKey: 'demo/0.mp4', gifKey: null },
    { title: 'Check out', videoKey: 'demo/1.mp4', gifKey: null },
  ],
  gifKey: 'demo/demo.gif',
  api: [
    {
      title: 'Create a cart',
      request: {
        method: 'POST',
        url: '/api/carts',
        headers: { authorization: '***' },
        body: '{"item":"sku_1"}',
      },
      response: {
        status: 201,
        headers: { 'content-type': 'application/json' },
        body: '{"id":"cart_1"}',
      },
    },
  ],
  cli: [
    {
      title: 'Run the migration',
      command: 'pnpm db:migrate',
      output: 'Applied 0007_carts.sql',
    },
  ],
  mocked: ['Stripe: test mode with a stub server'],
  problems: ['Checkout shows no receipt, though the PRD says it should.'],
  ...over,
});

describe('DemoCard', () => {
  it('renders a recorded demo: videos, collapsed API examples, CLI output, mocks and problems', () => {
    const { container } = render(
      <DemoCard runId={RUN_ID} demo={recordedDemo()} />,
    );
    expect(container.querySelector('section')).toHaveAttribute('id', 'demo');
    expect(
      screen.getByText('Shows adding an item to the cart and checking out.'),
    ).toBeInTheDocument();

    const videos = container.querySelectorAll('video');
    expect(videos).toHaveLength(2);
    expect(videos[0]).toHaveAttribute('src', demoVideoUrl(RUN_ID, 0));
    expect(videos[0]!.getAttribute('src')).toMatch(
      new RegExp(`/api/v1/runs/${RUN_ID}/demo/videos/0$`),
    );
    expect(videos[1]).toHaveAttribute('src', demoVideoUrl(RUN_ID, 1));
    expect(videos[0]).toHaveAttribute('controls');
    expect(videos[0]).toHaveAttribute('preload', 'metadata');
    expect(screen.getByText('Add to cart')).toBeInTheDocument();
    expect(screen.getByText('Check out')).toBeInTheDocument();

    const details = container.querySelector('details')!;
    expect(details.open).toBe(false);
    const summary = details.querySelector('summary')!;
    expect(summary).toHaveTextContent('POST /api/carts');
    expect(summary).toHaveTextContent('201');
    fireEvent.click(summary);
    expect(details.open).toBe(true);
    const pres = [...details.querySelectorAll('pre')].map((p) => p.textContent);
    expect(pres).toEqual([
      'authorization: ***',
      '{"item":"sku_1"}',
      'content-type: application/json',
      '{"id":"cart_1"}',
    ]);

    expect(screen.getByText(/pnpm db:migrate/)).toHaveTextContent(
      'Applied 0007_carts.sql',
    );
    expect(
      screen.getByText('Mocked: Stripe: test mode with a stub server'),
    ).toBeInTheDocument();
    expect(
      screen.getByRole('heading', { name: "Didn't work as described" }),
    ).toBeInTheDocument();
    expect(
      screen.getByText(
        'Checkout shows no receipt, though the PRD says it should.',
      ),
    ).toBeInTheDocument();
  });

  it('says the demo is recording, with its budget, while the PRs are open', () => {
    const demo: DemoView = {
      ...recordedDemo({
        status: 'recording',
        manifestKey: null,
        plan: null,
        videos: [],
        gifKey: null,
        api: [],
        cli: [],
        mocked: [],
        problems: [],
      }),
      budgetMs: 25 * 60_000,
    };
    const { container } = render(<DemoCard runId={RUN_ID} demo={demo} />);
    expect(screen.getByText('Recording')).toBeInTheDocument();
    expect(
      screen.getByRole('heading', { name: 'Recording the demo…' }),
    ).toBeInTheDocument();
    expect(screen.getByText('Up to 25 minutes.')).toBeInTheDocument();
    expect(container.querySelectorAll('video')).toHaveLength(0);
  });

  it('says why .gx/demo.md wasn’t added', () => {
    render(
      <DemoCard
        runId={RUN_ID}
        demo={recordedDemo({
          demoFileSkipped: 'the branch changed after gx pushed it',
        })}
      />,
    );
    expect(
      screen.getByText(
        ".gx/demo.md wasn't added: the branch changed after gx pushed it.",
      ),
    ).toBeInTheDocument();
  });

  it('shows no video when it showed a test secret', () => {
    const { container } = render(
      <DemoCard
        runId={RUN_ID}
        demo={recordedDemo({ reason: 'secret_in_video', gifKey: null })}
      />,
    );
    expect(container.querySelector('video')).toBeNull();
    expect(
      screen.getByText(
        'No video: the video showed a test secret, so it was left out',
      ),
    ).toBeInTheDocument();
    // The rest of the demo still shows.
    expect(container.querySelector('details')).not.toBeNull();
  });

  it.each(DEMO_REASONS)(
    'shows No demo and the reason when skipped (%s)',
    (reason) => {
      const { container } = render(
        <DemoCard
          runId={RUN_ID}
          demo={{
            status: 'skipped',
            reason,
            detail: '`pnpm dev` exited: port 3000 in use',
            manifestKey: null,
            plan: null,
            videos: [],
            gifKey: null,
            api: [],
            cli: [],
            mocked: [],
            problems: [],
          }}
        />,
      );
      expect(
        screen.getByRole('heading', { name: 'No demo' }),
      ).toBeInTheDocument();
      expect(
        screen.getByText(`No demo: ${DEMO_REASON_TEXT[reason]}.`),
      ).toBeInTheDocument();
      expect(
        screen.getByText('`pnpm dev` exited: port 3000 in use'),
      ).toBeInTheDocument();
      expect(container.querySelector('video')).toBeNull();
    },
  );
});
