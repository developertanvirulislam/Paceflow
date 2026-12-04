import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { TodayView } from '../../src/components/TodayView.tsx';
import type { DailyTask, EnvironmentCategory, MonthlyTarget, PlaceAlarm } from '../../src/types.ts';
import { formatLocalDate } from '../../src/utils/dateUtils.ts';

function buildProps(tasks: DailyTask[], targets: MonthlyTarget[] = [], placeAlarms: PlaceAlarm[] = []) {
  const todayStr = formatLocalDate(new Date());
  return {
    todayDate: todayStr,
    monthKey: todayStr.slice(0, 7),
    targets,
    tasks,
    situationLogs: [],
    defaultMinutes: 240,
    loading: false,
    onToggleTask: async () => {},
    onUpdateTaskAlarm: async () => {},
    onKnockWhatsApp: async () => {},
    onRescheduleTask: async () => {},
    onReorderTasks: async () => {},
    onDeleteTask: async () => {},
    onCreateTask: async () => {},
    onSaveAIDistribution: async () => {},
    onSeedStarters: async () => {},
    onSaveJournal: async () => {},
    onDeleteLog: async () => {},
    onOpenWeeklyReflection: () => {},
    onGoToMonthly: () => {},
    onGoToAlarms: () => {},
    onStartTaskSession: async () => {},
    onOpenRescheduleModal: () => {},
    onOpenTaskDetail: () => {},
    onSendToBacklog: async () => {},
    onMoveToNextDay: async () => {},
    onOpenSwapPicker: () => {},
    onMergeCompatible: async () => {},
    placeAlarms,
    onOpenPlaceAlarmForTask: () => {},
  };
}

test('TodayView renders calm overview, Up Next focus, chronological remaining tasks, and collapsed Completed section', () => {
  const now = new Date();
  const todayStr = formatLocalDate(now);
  const monthKey = todayStr.slice(0, 7);

  const targets: MonthlyTarget[] = [
    {
      id: 'tgt-fab',
      ownerId: 'u1',
      monthKey,
      title: 'Fabricode Winter Capsule',
      category: 'business',
      environmentCategoryId: 'env-fab',
      subcategory: 'Menswear Sourcing',
      unitLabel: 'designs',
      totalUnits: 12,
      completedUnits: 4,
      priority: 'critical',
      paused: false,
      notes: '',
    },
    {
      id: 'tgt-tara',
      ownerId: 'u1',
      monthKey,
      title: 'Tara Bridal Capsule',
      category: 'business',
      environmentCategoryId: 'env-tara',
      subcategory: 'Womenswear Lookbook',
      unitLabel: 'looks',
      totalUnits: 8,
      completedUnits: 2,
      priority: 'high',
      paused: false,
      notes: '',
    },
  ];

  const envCategories: EnvironmentCategory[] = [
    {
      id: 'env-fab',
      ownerId: 'u1',
      name: 'Fabricode',
      slug: 'fabricode',
      description: 'Menswear studio work',
      subcategories: ['Menswear Sourcing'],
      color: 'indigo',
      icon: 'layers',
      defaultSessionMinutes: 60,
      defaultEnergyTier: 'deep_focus',
      archived: false,
      sortOrder: 0,
    },
    {
      id: 'env-tara',
      ownerId: 'u1',
      name: 'Tara',
      slug: 'tara',
      description: 'Womenswear studio work',
      subcategories: ['Womenswear Lookbook'],
      color: 'rose',
      icon: 'layers',
      defaultSessionMinutes: 60,
      defaultEnergyTier: 'deep_focus',
      archived: false,
      sortOrder: 1,
    },
  ];

  const tasks: DailyTask[] = [
    {
      id: 'task-done-morning',
      ownerId: 'u1',
      targetId: 'tgt-fab',
      monthKey,
      dayDate: todayStr,
      title: 'Completed morning stretch',
      category: 'personal',
      plannedUnits: 1,
      completedUnits: 1,
      unitLabel: 'session',
      estimatedMinutes: 20,
      timeBlock: 'morning',
      scheduledTime: '07:00',
      isDone: true,
      aiRationale: 'Morning mobility',
    },
    {
      id: 'task-second',
      ownerId: 'u1',
      targetId: 'tgt-tara',
      monthKey,
      dayDate: todayStr,
      title: 'Tara bridal fabric review',
      category: 'business',
      environmentCategoryId: 'env-tara',
      subcategory: 'Womenswear Lookbook',
      plannedUnits: 2,
      completedUnits: 0,
      unitLabel: 'looks',
      estimatedMinutes: 60,
      timeBlock: 'afternoon',
      scheduledTime: '16:30',
      isDone: false,
      priority: 'high',
      description: 'Hidden description in default view',
      aiRationale: 'Hidden AI rationale in default view',
    },
    {
      id: 'task-first',
      ownerId: 'u1',
      targetId: 'tgt-fab',
      monthKey,
      dayDate: todayStr,
      title: 'Fabricode initial category selection',
      category: 'business',
      environmentCategoryId: 'env-fab',
      subcategory: 'Menswear Sourcing',
      plannedUnits: 1,
      completedUnits: 0,
      unitLabel: 'step',
      estimatedMinutes: 90,
      timeBlock: 'afternoon',
      scheduledTime: '14:50',
      isDone: false,
      priority: 'critical',
      description: 'Should not crowd default card view',
      aiRationale: 'Should not crowd default card view',
    },
    {
      id: 'task-backlog',
      ownerId: 'u1',
      targetId: 'tgt-fab',
      monthKey,
      dayDate: todayStr,
      status: 'unscheduled',
      title: 'Unscheduled backlog item stays separate',
      category: 'business',
      plannedUnits: 1,
      completedUnits: 0,
      unitLabel: 'item',
      estimatedMinutes: 45,
      timeBlock: 'anytime',
      isDone: false,
      aiRationale: '',
    },
  ];

  const dhaka1300 = new Date(`${todayStr}T07:00:00Z`);

  const html = renderToStaticMarkup(
    React.createElement(TodayView, {
      ...buildProps(tasks, targets),
      environmentCategories: envCategories,
      nowOverride: dhaka1300,
    })
  );

  // 1. Minimal daily overview + progress bar
  assert.ok(html.includes('1 / 3 completed'));
  assert.ok(html.includes('2 remaining'));
  assert.ok(html.includes('role="progressbar"'));

  // 2. Next Upcoming shows ONLY the chronologically first pending task (14:50 before 16:30)
  assert.ok(html.includes('Next Upcoming'));
  assert.ok(html.includes('data-card-variant="up_next"'));
  assert.ok(html.includes('2:50 PM – 4:20 PM'));
  assert.ok(html.includes('Fabricode initial category selection'));
  assert.ok(html.includes('Fabricode · Brand &amp; Business'));

  // 3. Upcoming shows second pending task with Tara kept distinct
  assert.ok(html.includes('Upcoming'));
  assert.ok(html.includes('data-card-variant="standard"'));
  assert.ok(html.includes('4:30 PM – 5:30 PM'));
  assert.ok(html.includes('Tara bridal fabric review'));
  assert.ok(html.includes('Tara · Brand &amp; Business'));

  // Chronological check: Next Upcoming task appears before Upcoming task
  assert.ok(
    html.indexOf('Fabricode initial category selection') < html.indexOf('Tara bridal fabric review')
  );

  // 4. Default cards do NOT leak dense descriptions, AI rationale, or priority strings
  assert.equal(html.includes('Hidden description in default view'), false);
  assert.equal(html.includes('Hidden AI rationale in default view'), false);
  assert.equal(html.includes('Should not crowd default card view'), false);
  assert.equal(html.includes('Critical priority'), false);

  // 5. Completed section is collapsed by default and does not mix completed task into pending queue
  assert.ok(html.includes('id="today-completed-heading" aria-expanded="false"'));
  assert.equal(html.includes('Completed morning stretch'), false);

  // 6. Unscheduled backlog stays separate (not rendered in Next Upcoming or Upcoming)
  assert.ok(html.includes('Unscheduled Backlog'));
  assert.equal(html.includes('Unscheduled backlog item stays separate'), false);

  // 7. Mobile touch ergonomics, natural wrapping, and calm design rules
  assert.ok(html.includes('min-w-[44px] min-h-[44px]'));
  assert.ok(html.includes('[word-break:normal]'));
  assert.equal(html.includes('break-all'), false);
  assert.equal(html.includes('border-l-4'), false);
});

test('TodayView renders calm empty state when all tasks for today are completed', () => {
  const todayStr = formatLocalDate(new Date());
  const tasks: DailyTask[] = [
    {
      id: 't-only-done',
      ownerId: 'u1',
      targetId: 'tgt-1',
      monthKey: todayStr.slice(0, 7),
      dayDate: todayStr,
      title: 'Finished morning review',
      category: 'reading',
      plannedUnits: 1,
      completedUnits: 1,
      unitLabel: 'session',
      estimatedMinutes: 30,
      timeBlock: 'morning',
      scheduledTime: '08:30',
      isDone: true,
      aiRationale: '',
    },
  ];

  const html = renderToStaticMarkup(React.createElement(TodayView, buildProps(tasks)));
  assert.ok(html.includes('1 / 1 completed'));
  assert.ok(html.includes('0 remaining'));
  assert.ok(html.includes('Everything scheduled for today is complete.'));
});

test('TodayView source preserves responsive containers and App main includes min-w-0', () => {
  const todaySource = fs.readFileSync(
    path.resolve(process.cwd(), 'src/components/TodayView.tsx'),
    'utf8'
  );
  const appSource = fs.readFileSync(path.resolve(process.cwd(), 'src/App.tsx'), 'utf8');

  assert.ok(todaySource.includes('max-w-3xl mx-auto'));
  assert.ok(appSource.includes('className="flex-1 min-w-0 max-w-6xl w-full'));
});
