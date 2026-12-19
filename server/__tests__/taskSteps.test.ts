import assert from 'node:assert/strict';
import test from 'node:test';
import { sanitizeTaskModules, stepsForSessions } from '../../shared/taskSteps.ts';
import type { TaskModule } from '../../src/types.ts';

const step = (id: string, estimatedMinutes: number, status: TaskModule['status'] = 'pending'): TaskModule =>
  ({ id, title: `Step ${id}`, estimatedMinutes, status });
const part = (estimatedMinutes: number, overrides = {}) =>
  ({ sourceTaskId: 'own', dayDate: '2026-12-21', estimatedMinutes, ...overrides });
const idsOf = (steps: Array<TaskModule[] | undefined>) => steps.map((list) => list?.map((s) => s.id));
const tasks = (modules?: TaskModule[]) => new Map([['own', { dayDate: '2026-12-21', modules }]]);

test('one session keeps every step of the task it replaces', () => {
  const modules = [step('a', 20, 'done'), step('b', 40)];
  assert.deepEqual(stepsForSessions([part(60)], tasks(modules)), [modules]);
});

test('the parts of a split task share the steps out in order, finished ones stay with the first', () => {
  const modules = [step('a', 30, 'done'), step('b', 30), step('c', 30), step('d', 60)];
  const other = { sourceTaskId: undefined, dayDate: '2026-12-21', estimatedMinutes: 45 };
  assert.deepEqual(
    idsOf(stepsForSessions([part(60), other, part(60)], tasks(modules))),
    [['a', 'b', 'c'], undefined, ['d']]
  );
  // More parts than steps: each step is in one part only.
  assert.deepEqual(idsOf(stepsForSessions([part(30), part(30), part(30)], tasks([step('x', 90)]))), [
    undefined,
    ['x'],
    undefined,
  ]);
  // All steps finished.
  assert.deepEqual(idsOf(stepsForSessions([part(30), part(30)], tasks([step('x', 60, 'done')]))), [['x'], undefined]);
});

test('each day of a recurring task has all steps, new on the other days', () => {
  const modules = [step('a', 20, 'done'), step('b', 40)];
  const days = stepsForSessions(
    [part(60, { isRegularMust: true }), part(60, { isRegularMust: true, dayDate: '2026-12-22' })],
    tasks(modules)
  );
  assert.deepEqual(days[0], modules);
  assert.deepEqual(days[1]?.map((s) => [s.id, s.status]), [['a', 'pending'], ['b', 'pending']]);
});

test('no steps: nothing is added', () => {
  assert.deepEqual(stepsForSessions([part(60), part(30, { sourceTaskId: 'gone' })], tasks()), [undefined, undefined]);
  assert.equal(sanitizeTaskModules(undefined), undefined);
});
