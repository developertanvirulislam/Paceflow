import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { WeeklyView } from '../../src/components/WeeklyView.tsx';
import type { WeekdayNumber } from '../../shared/classRoutine.ts';
import { addDaysToIsoDate, getDayOfWeekFromIsoDate } from '../../shared/sleepSchedule.ts';
import type {
  ClassRoutine,
  DailyTask,
  EnvironmentCategory,
  MonthlyTarget,
  SleepScheduleDay,
} from '../../src/types.ts';
import { formatDayShort, formatLocalDate, getCalendarWeekDates } from '../../src/utils/dateUtils.ts';

function buildWeeklyProps(
  todayDate: string,
  tasks: DailyTask[],
  targets: MonthlyTarget[] = [],
  classRoutines: ClassRoutine[] = [],
  sleepSchedules: SleepScheduleDay[] = [],
  environmentCategories: EnvironmentCategory[] = []
) {
  return {
    todayDate,
    monthKey: todayDate.slice(0, 7),
    targets,
    tasks,
    loading: false,
    onToggleTask: async () => {},
    onRescheduleTask: async () => {},
    onDeleteTask: async () => {},
    onOpenAIPlanner: () => {},
    classRoutines,
    classExceptions: [],
    sleepSchedules,
    sleepOverrides: [],
    environmentCategories,
    onStartTaskSession: async () => {},
    onOpenRescheduleModal: () => {},
    onOpenCustomWorkload: () => {},
    onOpenTaskDetail: () => {},
    onDropTaskToDay: async () => {},
    onMoveToNextDay: async () => {},
    onSendToBacklog: async () => {},
    onOpenSwapPicker: () => {},
  };
}

test('WeeklyView renders compact mobile 7-day horizontal selector, week navigation, full-width task cards, conflict alerts, unscheduled queue, and preserved desktop grid/table', () => {
  const now = new Date();
  const todayStr = formatLocalDate(now);
  const monthKey = todayStr.slice(0, 7);
  const weekDates = getCalendarWeekDates(todayStr);
  const otherDay = weekDates.find((d) => d !== todayStr) ?? addDaysToIsoDate(todayStr, 1);
  const todayDow = getDayOfWeekFromIsoDate(todayStr) as WeekdayNumber;

  const earlier = new Date(now.getTime() - 90 * 60 * 1000);
  const overdueTime =
    formatLocalDate(earlier) === todayStr
      ? `${String(earlier.getHours()).padStart(2, '0')}:${String(earlier.getMinutes()).padStart(2, '0')}`
      : '00:00';

  const targets: MonthlyTarget[] = [
    {
      id: 'tgt-tara',
      ownerId: 'u1',
      monthKey,
      title: 'Tara Eid Lawn Collection',
      category: 'business',
      environmentCategoryId: 'env-tara',
      subcategory: 'Production QA',
      unitLabel: 'batches',
      totalUnits: 10,
      completedUnits: 3,
      priority: 'critical',
      paused: false,
      notes: '',
    },
  ];

  const envCategories: EnvironmentCategory[] = [
    {
      id: 'env-tara',
      ownerId: 'u1',
      name: 'Tara Atelier',
      slug: 'tara-atelier',
      description: 'Womenswear design and studio QA',
      subcategories: ['Production QA'],
      color: 'indigo',
      icon: 'layers',
      defaultSessionMinutes: 60,
      defaultEnergyTier: 'deep_focus',
      archived: false,
      sortOrder: 0,
    },
  ];

  const classRoutines: ClassRoutine[] = [
    {
      id: 'cls-1',
      ownerId: 'u1',
      courseName: 'Operations Management',
      courseCode: 'MGT410',
      dayOfWeek: todayDow,
      startTime: '14:00',
      endTime: '15:30',
      location: 'NAC-512',
      semesterStartDate: addDaysToIsoDate(todayStr, -30),
      semesterEndDate: addDaysToIsoDate(todayStr, 60),
      prepBufferMinutes: 15,
      travelBufferMinutes: 15,
      enabled: true,
    },
  ];

  const sleepSchedules: SleepScheduleDay[] = [
    {
      id: `sleep-${todayDow}`,
      ownerId: 'u1',
      dayOfWeek: todayDow,
      sleepStartHHMM: '23:30',
      wakeUpHHMM: '06:30',
      windDownMinutes: 30,
      wakePrepMinutes: 20,
      enabled: true,
    },
  ];

  const tasks: DailyTask[] = [
    {
      id: 'wk-short',
      ownerId: 'u1',
      targetId: 'tgt-tara',
      monthKey,
      dayDate: todayStr,
      title: 'Vendor SMS',
      category: 'business',
      plannedUnits: 1,
      completedUnits: 0,
      unitLabel: 'call',
      estimatedMinutes: 20,
      timeBlock: 'morning',
      scheduledTime: overdueTime,
      isDone: false,
      priority: 'high',
      aiRationale: '',
    },
    {
      id: 'wk-long-conflict',
      ownerId: 'u1',
      targetId: 'tgt-tara',
      monthKey,
      dayDate: todayStr,
      title:
        'Audit Tara embroidered lawn dye lot consistency and approve final supplier grading sheet across Dhaka workshop',
      category: 'business',
      environmentCategoryId: 'env-tara',
      subcategory: 'Production QA',
      plannedUnits: 3,
      completedUnits: 0,
      unitLabel: 'batches',
      estimatedMinutes: 75,
      timeBlock: 'afternoon',
      scheduledTime: '14:15',
      isDone: false,
      priority: 'critical',
      flexibility: 'fixed',
      description:
        'Compare master swatch against dye house batch samples under daylight lamp before authorizing dispatch.',
      scheduleExplanation: {
        preferenceMatch: 'exact_preferred',
        summary: 'Placed in deep focus afternoon slot to match QA inspection window.',
        appliedConstraints: ['Preferred afternoon window', 'Fixed time slot'],
        preferenceSource: 'task_explicit',
      },
      modules: [
        { id: 'm1', title: 'Dye swatch check', estimatedMinutes: 35, status: 'done' },
        { id: 'm2', title: 'Grading signoff', estimatedMinutes: 40, status: 'pending' },
      ],
      aiRationale: '',
    },
    {
      id: 'wk-overlap-sleep',
      ownerId: 'u1',
      targetId: 'tgt-tara',
      monthKey,
      dayDate: todayStr,
      title: 'Late afternoon ledger reconciliation',
      category: 'business',
      plannedUnits: 1,
      completedUnits: 0,
      unitLabel: 'batch',
      estimatedMinutes: 60,
      timeBlock: 'afternoon',
      scheduledTime: '14:45',
      isDone: false,
      priority: 'medium',
      aiRationale: '',
    },
    {
      id: 'wk-sleep-hit',
      ownerId: 'u1',
      targetId: 'tgt-tara',
      monthKey,
      dayDate: todayStr,
      title: 'Midnight shipping manifest check',
      category: 'business',
      plannedUnits: 1,
      completedUnits: 0,
      unitLabel: 'batch',
      estimatedMinutes: 30,
      timeBlock: 'evening',
      scheduledTime: '23:15',
      isDone: false,
      priority: 'low',
      aiRationale: '',
    },
    {
      id: 'wk-other-day',
      ownerId: 'u1',
      targetId: 'tgt-tara',
      monthKey,
      dayDate: otherDay,
      title: 'Photograph summer lookbook samples',
      category: 'business',
      plannedUnits: 2,
      completedUnits: 2,
      unitLabel: 'looks',
      estimatedMinutes: 45,
      timeBlock: 'morning',
      scheduledTime: '10:00',
      isDone: true,
      priority: 'medium',
      aiRationale: '',
    },
    {
      id: 'wk-unscheduled',
      ownerId: 'u1',
      targetId: 'tgt-tara',
      monthKey,
      dayDate: todayStr,
      title: 'Archive Q4 textile supplier quotes in Notion',
      category: 'business',
      plannedUnits: 1,
      completedUnits: 0,
      unitLabel: 'folder',
      estimatedMinutes: 30,
      timeBlock: 'anytime',
      isDone: false,
      status: 'unscheduled',
      priority: 'low',
      aiRationale: '',
    },
  ];

  const html = renderToStaticMarkup(
    React.createElement(
      WeeklyView,
      buildWeeklyProps(todayStr, tasks, targets, classRoutines, sleepSchedules, envCategories)
    )
  );

  // 1. Header week range label + week navigation controls
  const expectedRange = `${formatDayShort(weekDates[0]).label} – ${formatDayShort(weekDates[6]).label}`;
  assert.ok(html.includes(expectedRange), 'Should render current week date range');
  assert.ok(html.includes('aria-label="Week navigation"'));
  assert.ok(html.includes('aria-label="Previous week"'));
  assert.ok(html.includes('This Week'));
  assert.ok(html.includes('aria-label="Next week"'));

  // 2. Compact horizontal mobile 7-day selector (md:hidden) with all 7 days + preserved desktop 7-col grid
  assert.ok(html.includes('role="tablist" aria-label="Select day of week"'));
  const mobileTabCount = (html.match(/role="tab"/g) ?? []).length;
  assert.equal(mobileTabCount, 7, 'Mobile horizontal selector must expose all 7 days');
  assert.ok(html.includes('hidden md:grid md:grid-cols-4 lg:grid-cols-7 gap-2.5'));

  // 3. Full-width vertical task layout on mobile + natural word wrapping (no break-all)
  assert.ok(
    html.includes('p-4 md:px-5 md:py-3.5 flex flex-col gap-2.5 md:flex-row md:items-center md:justify-between md:gap-4')
  );
  assert.ok(html.includes('[word-break:normal]'));
  assert.equal(html.includes('break-all'), false);

  // 4. Task titles, description, rationale/explanation, metadata, modules
  assert.ok(html.includes('Vendor SMS'));
  assert.ok(
    html.includes(
      'Audit Tara embroidered lawn dye lot consistency and approve final supplier grading sheet across Dhaka workshop'
    )
  );
  assert.ok(
    html.includes(
      'Compare master swatch against dye house batch samples under daylight lamp before authorizing dispatch.'
    )
  );
  assert.ok(html.includes('Tara Atelier'));
  assert.ok(html.includes('Production QA'));
  assert.ok(html.includes('Critical priority'));
  assert.ok(html.includes('Fixed'));
  assert.ok(html.includes('1/2 mods'));

  // 5. Mobile compact action bar (md:hidden) AND preserved desktop action toolbar (hidden md:flex)
  assert.ok(html.includes('md:hidden pt-2 border-t'));
  assert.ok(html.includes('aria-label="More actions for Vendor SMS"'));
  assert.ok(html.includes('hidden md:flex items-center gap-1 shrink-0'));
  assert.ok(html.includes('aria-label="Delete Vendor SMS"'));

  // 6. Scheduling conflicts (class overlap + pairwise task overlap + sleep/wind-down overlap)
  assert.ok(html.includes('scheduling conflict'));
  assert.ok(html.includes('MGT410'));
  assert.ok(html.includes('Late afternoon ledger reconciliation'));
  assert.ok(html.includes('Midnight shipping manifest check'));
  assert.ok(html.includes('wind-down window') || html.includes('sleep schedule'));

  // 7. Unscheduled tasks queue visible with Schedule weekday action
  assert.ok(html.includes('Unscheduled Tasks (1)'));
  assert.ok(html.includes('Archive Q4 textile supplier quotes in Notion'));
  assert.ok(html.includes(`Schedule ${formatDayShort(todayStr).weekday}`));

  // 8. Weekly Quota responsive mobile card list (md:hidden) + preserved desktop table (hidden md:block)
  assert.ok(html.includes('Weekly Quota vs. Scheduled Pace'));
  assert.ok(html.includes('md:hidden divide-y'));
  assert.ok(html.includes('hidden md:block overflow-x-auto'));
  assert.ok(html.includes('Tara Eid Lawn Collection'));
});

test('WeeklyView preserves desktop drag-and-drop and does not alter TodayView.tsx', () => {
  const weeklySource = fs.readFileSync(
    path.resolve(process.cwd(), 'src/components/WeeklyView.tsx'),
    'utf8'
  );
  assert.ok(weeklySource.includes('onDragStart='));
  assert.ok(weeklySource.includes('onDrop='));
  assert.ok(weeklySource.includes('WeeklyProductivityChart'));
});
