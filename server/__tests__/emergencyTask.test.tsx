import assert from 'node:assert/strict';
import test from 'node:test';
import { renderToStaticMarkup } from 'react-dom/server';
import type { ClassRoutine } from '../../shared/classRoutine.ts';
import { addDaysIso, applyDailyHabitGoal } from '../../shared/dailyHabitGoal.ts';
import { applyDeadlineGoal } from '../../shared/deadlinePace.ts';
import { createDefaultSleepSchedule } from '../../shared/sleepSchedule.ts';
import { EmergencyForm, EmergencyReview } from '../../src/components/EmergencyTaskModal.tsx';
import { I18nProvider } from '../../src/i18n/index.tsx';
import type { DistributionPreviewResult } from '../../src/services/distributionApiCore.ts';
import type { DailyTask } from '../../src/types.ts';
import type { DayRoutineInputs } from '../../src/utils/dayTimeline.ts';
import { formatClockRange } from '../../src/utils/distributionViewHelpers.ts';
import {
  describePlanChanges,
  type EmergencyWork,
  findEmergencyOverlaps,
  findEmergencySlot,
  losesTime,
  type PlanChange,
  toEmergencyTask,
} from '../../src/utils/emergencyTask.ts';
import { runDeterministicDistribution } from '../distribution/orchestrator.ts';
import type { DistributionEngineRequest, DistributionTargetInput } from '../distribution/types.ts';

// A Friday. The Monday after it has a class from 9:00 to 13:00.
const TODAY = '2026-12-18';
const MONDAY = '2026-12-21';
const daysFrom = (count: number) => Array.from({ length: count }, (_, i) => addDaysIso(TODAY, i));

const mondayClass: ClassRoutine = {
  id: 'c1', ownerId: 'u1', courseName: 'Data Structures', courseCode: 'CSE 203', dayOfWeek: 1,
  startTime: '09:00', endTime: '13:00', location: '', semesterStartDate: '2026-09-01',
  semesterEndDate: '2027-01-31', prepBufferMinutes: 0, travelBufferMinutes: 0, enabled: true,
};
const routine: DayRoutineInputs = {
  classRoutines: [mondayClass],
  classExceptions: [],
  sleepSchedules: createDefaultSleepSchedule('u1'),
  sleepOverrides: [],
  externalBusyBlocks: [],
};
const makeTask = (id: string, scheduledTime: string, estimatedMinutes: number, overrides: Partial<DailyTask> = {}) =>
  ({ id, ownerId: 'u1', targetId: 'general', monthKey: '2026-12', dayDate: MONDAY, title: id, category: 'personal', plannedUnits: 1, completedUnits: 0, unitLabel: 'step', timeBlock: 'anytime', scheduledTime, estimatedMinutes, isDone: false, status: 'pending', ...overrides }) as DailyTask;

const makeTarget = (id: string, schedulingPreferences: unknown, overrides = {}) =>
  ({ id, title: `Goal ${id}`, category: 'business', unitLabel: 'days', totalUnits: 120, completedUnits: 0, priority: 'high', startDate: TODAY, schedulingPreferences, ...overrides }) as DistributionTargetInput;
const habit = (id: string, sessionMinutes: number, dailyTime?: string) =>
  makeTarget(id, applyDailyHabitGoal(undefined, { startDate: TODAY, goalDays: 120, sessionMinutes, dailyTime }));

function plan(targets: DistributionTargetInput[], existingTasks: DailyTask[], days: number, overrides = {}) {
  const result = runDeterministicDistribution({
    horizon: 'custom', mode: 'plan', distributionMode: 'manual', todayDate: TODAY, datesToPlan: daysFrom(days),
    timeZone: 'Asia/Dhaka', availabilityMode: 'full_day', availableMinutes: 480, weekendMinutes: 480,
    ...routine, existingTasks, targets, unlimitedHorizon: false, ...overrides,
  } as unknown as DistributionEngineRequest);
  return result as unknown as DistributionPreviewResult;
}
/** The tasks that Apply leaves behind. */
const applied = (result: DistributionPreviewResult, tasks: DailyTask[] = []): DailyTask[] => [
  ...tasks.filter((task) => !result.replacedTaskIds.includes(task.id)),
  ...result.tasks.map((t, i) => ({ ...makeTask(`saved_${i}`, t.scheduledTime ?? '', 0), ...t }) as unknown as DailyTask),
];
const emergency = (startTime: string, minutes: number, title = 'Hospital'): EmergencyWork => ({ title, dayDate: MONDAY, startTime, minutes });
const asSavedTask = (work: EmergencyWork) => makeTask('emergency', '', 0, toEmergencyTask(work));
const brief = (change: PlanChange) => [
  change.kind,
  change.title,
  change.before ? `${change.before.startTime} ${change.before.minutes}` : '',
  ...change.after.map((p) => `${p.dayDate === MONDAY ? '' : `${p.dayDate} `}${p.startTime} ${p.minutes}`),
];

test('an emergency gets the first time that fits outside sleep, classes and work that stays', () => {
  const tasks = [
    makeTask('flexible work moves away', '13:00', 240),
    makeTask('done', '13:30', 30, { isDone: true, status: 'done' }),
    makeTask('locked', '14:00', 60, { locked: true }),
    makeTask('running', '15:30', 30, { status: 'in_progress' }),
    makeTask('appointment', '17:00', 60, { flexibility: 'fixed' }),
    makeTask('other day', '16:00', 60, { dayDate: TODAY, locked: true }),
  ];
  const slot = (minutes: number, fromMin = 0) => findEmergencySlot({ dayDate: MONDAY, routine, tasks, minutes, fromMin });
  // The night ends at 6:30 and 20 minutes to wake up follow.
  assert.equal(slot(60).startTime, '06:50');
  assert.equal(slot(60, 8 * 60 + 2).startTime, '13:00', 'not before now, and not over the class');
  assert.equal(slot(30, 14 * 60 + 31).startTime, '15:00');
  assert.equal(slot(60, 13 * 60 + 2).startTime, '16:00', 'on five minutes');
  assert.equal(slot(120, 13 * 60).startTime, '18:00');
  assert.deepEqual(slot(400, 12 * 60), { startTime: null, longestFreeMinutes: 300 });
  assert.deepEqual(slot(30, 23 * 60), { startTime: null, longestFreeMinutes: 0 });
});

test('a chosen time says what it takes away', () => {
  const tasks = [makeTask('locked', '13:00', 60, { locked: true }), makeTask('moves', '12:00', 60)];
  const taken = (startTime: string, minutes: number) =>
    findEmergencyOverlaps({ dayDate: MONDAY, routine, tasks, startTime, minutes }).map((e) => [e.kind, e.title]);
  assert.deepEqual(taken('12:30', 60), [['class', 'CSE 203 Data Structures'], ['work', 'locked']]);
  assert.deepEqual(taken('23:15', 45), [['wind_down', undefined], ['sleep', undefined]]);
  assert.deepEqual(taken('14:00', 60), [], 'it starts where the locked work ends');
});

test('the changes of a plan: moved, shorter, split, merged, new and without room', () => {
  const tasks = [
    makeTask('same', '08:00', 60),
    makeTask('moved', '10:00', 60),
    makeTask('shorter', '11:00', 60),
    makeTask('split', '12:00', 120),
    makeTask('merged', '15:00', 30),
    makeTask('no room', '16:00', 60),
    makeTask('untouched', '17:00', 60),
    makeTask('paced', '18:00', 60, { targetId: 'cpp' }),
    makeTask('tomorrow', '08:00', 60, { dayDate: '2026-12-22' }),
    makeTask('comes here', '09:00', 60, { dayDate: '2026-12-22' }),
  ];
  const session = (sourceTaskId: string | undefined, scheduledTime: string, estimatedMinutes: number, dayDate = MONDAY, title = sourceTaskId) =>
    ({ sourceTaskId, title, dayDate, scheduledTime, estimatedMinutes, timeBlock: 'anytime' });
  const waiting = (overrides: object) => ({ workKey: 'w', title: 'waiting', targetId: 'general', dayDate: MONDAY, ...overrides });
  const { onDay, otherDays } = describePlanChanges({
    dayDate: MONDAY,
    tasks,
    result: {
      replacedTaskIds: tasks.map((t) => t.id).filter((id) => id !== 'no room' && id !== 'untouched'),
      tasks: [
        session('same', '08:00', 60),
        session('moved', '14:00', 60),
        session('shorter', '11:00', 45),
        session('split', '12:00', 60),
        session('split', '09:00', 60, '2026-12-23'),
        session('tomorrow', '10:00', 60, '2026-12-22'),
        session('comes here', '20:00', 60),
        session(undefined, '21:00', 30, MONDAY, 'new one'),
      ],
      pendingItems: [
        waiting({ sourceTaskId: 'no room' }),
        waiting({ targetId: 'cpp' }),
        waiting({ targetId: 'book', title: 'book' }),
      ],
    } as unknown as DistributionPreviewResult,
  });
  assert.deepEqual(onDay.map(brief), [
    ['moved', 'moved', '10:00 60', '14:00 60'],
    ['moved', 'shorter', '11:00 60', '11:00 45'],
    ['moved', 'split', '12:00 120', '12:00 60', '2026-12-23 09:00 60'],
    ['merged', 'merged', '15:00 30'],
    ['no_room', 'no room', '16:00 60'],
    ['no_room', 'paced', '18:00 60'],
    ['new', 'new one', '', '21:00 30'],
    ['no_room', 'book', ''],
    ['moved', 'comes here', '09:00 60', '20:00 60'],
  ]);
  assert.deepEqual(otherDays.map((c) => c.title), ['tomorrow']);
  assert.deepEqual(onDay.filter(losesTime).map((c) => c.title), ['shorter', 'no room', 'paced', 'book']);
});

test('sessions of one target count as changed only where the plan differs', () => {
  const cpp = (id: string, dayDate: string, scheduledTime = '21:00') =>
    makeTask(id, scheduledTime, 60, { targetId: 'cpp', title: 'C++', dayDate });
  const days = [MONDAY, '2026-12-22', '2026-12-23', '2026-12-24'];
  const tasks = [cpp('a', days[0]), cpp('b', days[1]), cpp('c', days[2])];
  // Monday's session goes to the 24th; the planner links each new session to the next old one.
  const { onDay, otherDays } = describePlanChanges({
    dayDate: MONDAY,
    tasks,
    result: {
      replacedTaskIds: ['a', 'b', 'c'],
      tasks: days.slice(1).map((dayDate, i) => ({ ...cpp('', dayDate), sourceTaskId: 'abc'[i] })),
      pendingItems: [],
    } as unknown as DistributionPreviewResult,
  });
  assert.deepEqual(onDay.map(brief), [['moved', 'C++', '21:00 60', '2026-12-24 21:00 60']]);
  assert.deepEqual(otherDays, []);
});

test('the planner moves only what the emergency touches and loses nothing', () => {
  const targets = [
    habit('video', 60, '20:00'),
    habit('book', 30, '21:30'),
    habit('english', 30),
    makeTarget('cpp', applyDeadlineGoal(undefined, { targetDate: '2026-12-30', sessionMinutes: 60 }), { unitLabel: 'module', totalUnits: 50, completedUnits: 3 }),
  ];
  const before = applied(plan(targets, [], 13));
  const work = emergency('20:00', 90);
  const withEmergency = [...before, asSavedTask(work)];
  const result = plan(targets, withEmergency, 7);
  const changes = describePlanChanges({ dayDate: MONDAY, tasks: before, result });

  assert.deepEqual(result.validationViolations, []);
  assert.deepEqual(changes.otherDays, [], 'other days stay as they were');
  const video = changes.onDay.find((c) => c.title.includes('video'));
  assert.deepEqual(video && [video.kind, video.before?.startTime, video.after.length], ['moved', '20:00', 1]);
  assert.ok(!changes.onDay.some((c) => c.title.includes('book')), 'work at another time is not touched');

  const after = applied(result, withEmergency);
  for (const dayDate of daysFrom(13)) {
    for (const id of ['video', 'book', 'english']) {
      const sessions = after.filter((t) => t.targetId === id && t.dayDate === dayDate);
      assert.equal(sessions.length, 1, `${id} on ${dayDate}`);
      assert.equal(sessions[0].estimatedMinutes, id === 'video' ? 60 : 30);
    }
  }
  const unitsOf = (tasks: DailyTask[]) => tasks.filter((t) => t.targetId === 'cpp').reduce((sum, t) => sum + t.plannedUnits, 0);
  assert.equal(Number(unitsOf(after).toFixed(2)), 47);
  assert.deepEqual(after.filter((t) => t.id === 'emergency').map((t) => [t.scheduledTime, t.estimatedMinutes]), [['20:00', 90]]);
});

test('an emergency may stand on a class or on other locked work, and the plan can still be used', () => {
  const targets = [habit('video', 60), habit('book', 30)];
  const before = [...applied(plan(targets, [], 7)), makeTask('Locked call', '15:00', 60, { locked: true })];
  for (const work of [emergency('10:00', 120), emergency('15:30', 60)]) {
    const withEmergency = [...before, asSavedTask(work)];
    const result = plan(targets, withEmergency, 7);
    assert.deepEqual(result.validationViolations, [], work.startTime);
    const start = Number(work.startTime.slice(0, 2)) * 60 + Number(work.startTime.slice(3));
    const monday = applied(result, withEmergency).filter((t) => t.dayDate === MONDAY && ['video', 'book'].includes(t.targetId));
    assert.equal(monday.length, 2);
    for (const task of monday) {
      const [h, m] = task.scheduledTime!.split(':').map(Number);
      const from = h * 60 + m;
      assert.ok(from + task.estimatedMinutes <= start || from >= start + work.minutes, `${task.title} ${task.scheduledTime}`);
    }
  }
});

test('planning around an emergency leaves the backlog alone', () => {
  const waiting = makeTask('someday', '', 60, { status: 'unscheduled' });
  const sourcesOf = (overrides = {}) => {
    const { tasks } = plan([], [waiting, asSavedTask(emergency('10:00', 60))], 7, overrides);
    return [...new Set(tasks.map((t) => t.sourceTaskId))];
  };
  assert.deepEqual(sourcesOf(), ['someday']);
  assert.deepEqual(sourcesOf({ includeBacklog: false }), []);
});

test('times around midnight read well in both languages', () => {
  assert.equal(formatClockRange('23:30', '24:00', 'en'), '11:30 PM – 12:00 AM');
  assert.equal(formatClockRange('00:00', '06:30', 'en'), '12:00 AM – 6:30 AM');
  assert.equal(formatClockRange('23:30', '24:00', 'bn'), '১১:৩০ রাত – ১২:০০ রাত');
  assert.equal(formatClockRange('00:00', '06:30', 'bn'), '১২:০০ রাত – ৬:৩০ সকাল');
  assert.equal(formatClockRange('04:30', '12:00', 'bn'), '৪:৩০ ভোর – ১২:০০ দুপুর');
});

const render = (language: 'en' | 'bn', node: React.ReactNode) =>
  renderToStaticMarkup(<I18nProvider defaultLanguage={language}>{node}</I18nProvider>);

test('the form gives the time at once, or says why there is none', () => {
  const form = (language: 'en' | 'bn', nowMin: number) =>
    render(language, <EmergencyForm todayDate={MONDAY} nowMin={nowMin} tasks={[]} routine={routine} isSaving={false} error={null} onSave={() => {}} />);
  assert.match(form('en', 8 * 60 + 10), /It goes at 1:00 PM – 2:00 PM/);
  assert.match(form('bn', 8 * 60 + 10), /বসবে: ১:০০ দুপুর – ২:০০ দুপুর/);
  assert.match(form('en', 22 * 60 + 30), /no 1h in one piece.*the longest is 30m/);
});

test('the review shows what changes and the whole new day', () => {
  const targets = [habit('video', 60, '20:00'), habit('book', 30, '21:30')];
  const before = applied(plan(targets, [], 7));
  const work = emergency('20:00', 90);
  const result = plan(targets, [...before, asSavedTask(work)], 7);
  const changes = describePlanChanges({ dayDate: MONDAY, tasks: before, result });
  const html = render(
    'bn',
    <EmergencyReview work={work} changes={changes} result={result} otherTasks={before} routine={routine} />
  );
  for (const text of ['এই দিনে যা বদলাবে', 'Hospital', 'ক্লাস: CSE 203 Data Structures', 'ঘুম', 'ফাঁকা সময়', 'Goal video']) {
    assert.ok(html.includes(text), text);
  }
  assert.ok(!html.includes('অন্য দিনে বদল'));
  assert.ok(!html.includes('কিছু কাজ কম সময় পেয়েছে'));
});
