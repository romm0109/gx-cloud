import {
  ACTIVE_STATUSES,
  WAITING_FOR_AI,
  formatResetTime,
  isPaused,
  NEEDS_INPUT,
  PAUSED,
  currentPhase,
  phasesFor,
  pausedLook,
  runLook,
  runStatusLook,
  isActive,
  queueWaitText,
} from './status';
import type { RunStatus, Task, TaskState } from './types';

describe('paused', () => {
  it('is derived from run.paused, never a stored status', () => {
    expect(ACTIVE_STATUSES).not.toContain('paused');
    expect(isPaused({ paused: true })).toBe(true);
    expect(isPaused({ paused: false })).toBe(false);
    expect(isPaused({})).toBe(false);
  });

  it('shows Needs your input while a question is open, with the paused marker alongside when paused', () => {
    const running = {
      status: 'running' as const,
      questionIds: ['q_1'],
      paused: true,
    };
    expect(runLook(running, true)).toBe(NEEDS_INPUT);
    expect(pausedLook(running)).toBe(PAUSED);

    const approval = {
      status: 'waiting_for_you' as const,
      questionIds: ['q_2'],
      paused: true,
    };
    expect(runLook(approval, true)).toBe(runStatusLook('waiting_for_you'));
    expect(pausedLook(approval)).toBe(PAUSED);
    const clarify = {
      status: 'planning' as const,
      questionIds: ['q_3'],
      paused: true,
    };
    expect(runLook(clarify, true)).toBe(NEEDS_INPUT);
    expect(pausedLook({ paused: false })).toBeNull();
    expect(
      runLook({ status: 'running', questionIds: [], paused: false }, false),
    ).toBe(runStatusLook('running'));
  });
});

describe('run status labels', () => {
  it('an unknown status gets a neutral label instead of crashing', () => {
    const status = 'brand_new_status' as RunStatus;
    expect(runStatusLook(status)).toEqual({
      label: 'Brand new status',
      tone: 'neu',
      icon: 'dash',
    });
    expect(
      runLook({ status, questionIds: [], paused: false }, false),
    ).toMatchObject({ tone: 'neu' });
    expect(runStatusLook('toString' as RunStatus)).toMatchObject({
      tone: 'neu',
    });
  });
});

describe('run labels and the phase strip (R16)', () => {
  it('labels the opening step Opening PRs', () => {
    expect(runStatusLook('opening_prs').label).toBe('Opening PRs');
  });

  it('shows Starting, Sign-in, Setting up, Planning, Running, Opening PRs, Done', () => {
    expect(phasesFor().map((p) => p.label)).toEqual([
      'Starting',
      'Sign-in',
      'Setting up',
      'Planning',
      'Running',
      'Opening PRs',
      'Done',
    ]);
  });

  it('puts each status on its phase', () => {
    const phases = phasesFor();
    const at = (status: RunStatus) =>
      phases[currentPhase({ status, tasks: [] }, phases).index]?.label;
    expect(currentPhase({ status: 'queued', tasks: [] }, phases).index).toBe(-1);
    expect(at('queued')).toBeUndefined();
    expect(at('starting')).toBe('Starting');
    expect(at('signing_in')).toBe('Sign-in');
    expect(at('setting_up')).toBe('Setting up');
    expect(at('planning')).toBe('Planning');
    expect(at('running')).toBe('Running');
    expect(at('opening_prs')).toBe('Opening PRs');
    expect(currentPhase({ status: 'done', tasks: [] }, phases).index).toBe(
      phases.length,
    );
  });

  it('puts a run waiting for the user where it stopped', () => {
    const phases = phasesFor();
    const at = (states: TaskState[], approval = false) => {
      const tasks = states.map((state) => ({ state }) as Task);
      const { index, label } = currentPhase(
        { status: 'waiting_for_you', tasks },
        phases,
        approval,
      );
      return [phases[index]?.label, label];
    };
    expect(at(['not_started', 'not_started'], true)).toEqual([
      'Planning',
      'Planning · waiting for approval',
    ]);
    expect(at([])).toEqual(['Planning', 'Planning · waiting for your answer']);
    expect(at(['merged', 'escalated', 'not_started'])).toEqual([
      'Running',
      'Waiting for your answer · 1 of 3 done',
    ]);
  });
});

describe('a queued run', () => {
  it('is an active run labelled Queued', () => {
    expect(runStatusLook('queued')).toMatchObject({ label: 'Queued', tone: 'neu' });
    expect(isActive('queued')).toBe(true);
  });

  it('says how many runs are ahead of it, or only that it waits', () => {
    expect(queueWaitText(2)).toBe('Waiting for a free sandbox: 1 ahead of you');
    expect(queueWaitText(1)).toBe('Waiting for a free sandbox: 0 ahead of you');
    expect(queueWaitText(null)).toBe('Waiting for a free sandbox');
    expect(queueWaitText(undefined)).toBe('Waiting for a free sandbox');
  });
});

describe('waiting for the AI provider', () => {
  const since = '2026-12-02T10:00:00.000Z';

  it('overrides the label of an active run, even with a question open', () => {
    const run = { status: 'running' as const, questionIds: [], waitingForAiSince: since };
    expect(runLook(run, false)).toBe(WAITING_FOR_AI);
    expect(runLook(run, true)).toBe(WAITING_FOR_AI);
    expect(runLook({ ...run, status: 'planning' }, false)).toBe(WAITING_FOR_AI);
    expect(WAITING_FOR_AI.label).toBe('Waiting for the AI provider');
  });

  it('keeps the plain look when not waiting or once the run ended', () => {
    const run = { status: 'running' as const, questionIds: [] };
    expect(runLook({ ...run, waitingForAiSince: null }, false)).toBe(
      runStatusLook('running'),
    );
    expect(runLook(run, false)).toBe(runStatusLook('running'));
    expect(
      runLook({ ...run, status: 'cancelled', waitingForAiSince: since }, false),
    ).toBe(runStatusLook('cancelled'));
  });

  it('formats the reset as a time today, with the date on another day', () => {
    const now = new Date(2026, 11, 2, 9, 0);
    const today = new Date(2026, 11, 2, 14, 30);
    const time = today.toLocaleTimeString(undefined, {
      hour: 'numeric',
      minute: '2-digit',
    });
    expect(formatResetTime(today.toISOString(), now)).toBe(time);
    const tomorrow = new Date(2026, 11, 3, 14, 30);
    const out = formatResetTime(tomorrow.toISOString(), now);
    expect(out).toContain(
      tomorrow.toLocaleDateString(undefined, { dateStyle: 'medium' }),
    );
    expect(out).toContain(time);
  });
});
