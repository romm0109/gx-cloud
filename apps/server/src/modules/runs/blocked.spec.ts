import { blockedTaskIds, type BlockedTaskInput } from './blocked.js';

const t = (
  id: string,
  seq: number,
  state: BlockedTaskInput['state'] = 'not_started',
): BlockedTaskInput => ({ id, seq, state });

describe('blockedTaskIds', () => {
  it('blocks the dependents of an escalated task, directly or indirectly', () => {
    const tasks = [
      t('a', 1, 'merged'),
      t('b', 2, 'escalated'),
      t('c', 3),
      t('d', 4),
      t('e', 5, 'running'),
    ];
    const deps = [
      { taskId: 'b', dependsOnId: 'a' },
      { taskId: 'c', dependsOnId: 'b' },
      { taskId: 'd', dependsOnId: 'c' },
      { taskId: 'e', dependsOnId: 'a' },
    ];
    const blocked = blockedTaskIds(tasks, deps, []);
    expect([...blocked.entries()]).toEqual([
      ['c', { waitingOn: 2 }],
      ['d', { waitingOn: 2 }],
    ]);
  });

  it('blocks the tasks an open question lists, waiting on its escalated task', () => {
    const tasks = [t('a', 1, 'escalated'), t('b', 2), t('c', 3)];
    const blocked = blockedTaskIds(
      tasks,
      [],
      [
        { taskId: 'a', escalatedTaskId: 'a' },
        { taskId: 'c', escalatedTaskId: null },
      ],
    );
    expect([...blocked.entries()]).toEqual([
      ['a', { waitingOn: 1 }],
      ['c', { waitingOn: null }],
    ]);
  });

  it('picks the nearest escalated dependency and survives a cycle', () => {
    const tasks = [t('a', 1, 'escalated'), t('b', 2, 'escalated'), t('c', 3)];
    const deps = [
      { taskId: 'b', dependsOnId: 'a' },
      { taskId: 'c', dependsOnId: 'b' },
      { taskId: 'a', dependsOnId: 'c' },
    ];
    const blocked = blockedTaskIds(tasks, deps, []);
    expect(blocked.get('c')).toEqual({ waitingOn: 2 });
  });

  it('blocks nothing without escalations or questions', () => {
    expect(
      blockedTaskIds(
        [t('a', 1), t('b', 2)],
        [{ taskId: 'b', dependsOnId: 'a' }],
        [],
      ).size,
    ).toBe(0);
  });
});
