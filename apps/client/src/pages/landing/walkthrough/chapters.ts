// The seven chapter cards' copy. Spec: docs/prd/landing-walkthrough.md ("Chapter cards").

export interface ChapterCopy {
  kicker: string;
  title: string;
  body: string;
  /** A second, quieter paragraph. */
  more?: string;
  /** Labelled rows (the review chapter's block / advice modes). */
  rows?: { tag: string; tone: 'block' | 'advice'; text: string }[];
  tone: 'accent' | 'need' | 'review' | 'ok';
}

export const CHAPTER_COPY: readonly ChapterCopy[] = [
  {
    kicker: '01 · SEND A PRD',
    title: 'One sentence to your agent.',
    body: 'Ask your coding agent or AI assistant to build your spec. Our MCP server starts the run.',
    more: 'gx Cloud is an MCP server, so anything that speaks MCP can drive it: Claude Code, Codex, or your AI assistant. Start, follow and answer runs from wherever you already talk to AI.',
    tone: 'accent',
  },
  {
    kicker: '02 · TASK GRAPH',
    title: 'It becomes a task graph.',
    body: 'The PRD is split into small tasks with their dependencies, so independent work runs side by side.',
    tone: 'accent',
  },
  {
    kicker: '03 · SANDBOX',
    title: 'Agents build it in a sandbox.',
    body: 'Your repos are cloned into an isolated workspace. Your GitHub and Claude credentials never reach the agents.',
    more: 'Choose the coding agent that builds your feature per run, Claude or Codex, or set a default.',
    tone: 'accent',
  },
  {
    kicker: '04 · DECISIONS',
    title: 'Only the real decisions reach you.',
    body: "When a task can't go on, an arbiter agent reads why. It decides what your settings allow it to, and asks you the rest as a short multiple-choice question.",
    more: 'We email you, you answer from your phone in under a minute, and only the work that depends on it waits.',
    tone: 'need',
  },
  {
    kicker: '05 · CHECKS',
    title: 'Tested before anyone reads it.',
    body: 'Every task goes through checks rounds: your tests, typecheck and lint run in the sandbox, and an agent fixes what fails until they pass.',
    tone: 'accent',
  },
  {
    kicker: '06 · REVIEW',
    title: 'Reviewed against your standards.',
    body: "Separate reviewer agents you define per repo read every change with a fresh context, not the one that wrote it. So they don't repeat its mistakes.",
    rows: [
      { tag: 'BLOCK', tone: 'block', text: 'Its findings get fixed and re-reviewed before the PR opens.' },
      { tag: 'ADVICE', tone: 'advice', text: 'Its findings are listed in the PR for you to weigh.' },
    ],
    tone: 'review',
  },
  {
    kicker: '07 · PULL REQUEST',
    title: 'You get pull requests.',
    body: 'One ready-for-review PR per repo, with every decision explained and a recorded demo of the feature working.',
    more: 'A demo agent starts your app and records what was built: a video of the new UI flow, real requests and responses for API changes. The demo plays right in the PR.',
    tone: 'ok',
  },
];
