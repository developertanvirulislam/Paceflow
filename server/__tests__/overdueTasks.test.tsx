import assert from 'node:assert/strict';
import test from 'node:test';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { TodayView } from '../../src/components/TodayView.tsx';
import type { DailyTask } from '../../src/types.ts';
import {
  getTaskTimingStatus,
  isTaskOverdue,
  markOverdueTasks,
} from '../../src/utils/alarmUtils.ts';
import { formatLocalDate } from '../../src/utils/dateUtils.ts';

test('isTaskOverdue and markOverdueTasks accurately classify tasks against wall-clock time', () => {
  const now = new Date(2026, 10, 17, 11, 30, 0); // 2026-11-17 11:30 local
  const todayStr = formatLocalDate(now);

  const tasks: DailyTask[] = [
    {
      id: 't-overdue-today',
      ownerId: 'u1',
      targetId: 'tgt1',
      monthKey: '2026-11',
      dayDate: todayStr,
      title: 'Morning reading block',
      category: 'reading',
      plannedUnits: 20,
      completedUnits: 0,
      unitLabel: 'pages',
      estimatedMinutes: 30,
      timeBlock: 'morning',
      scheduledTime: '08:30',
      isDone: false,
      aiRationale: '',
    },
    {
      id: 't-exact-now',
      ownerId: 'u1',
      targetId: 'tgt1',
      monthKey: '2026-11',
      dayDate: todayStr,
      title: 'Midday check-in',
      category: 'business',
      plannedUnits: 1,
      completedUnits: 0,
      unitLabel: 'step',
      estimatedMinutes: 15,
      timeBlock: 'anytime',
      scheduledTime: '11:30',
      isDone: false,
      aiRationale: '',
    },
    {
      id: 't-upcoming-today',
      ownerId: 'u1',
      targetId: 'tgt1',
      monthKey: '2026-11',
      dayDate: todayStr,
      title: 'Afternoon sprint',
      category: 'business',
      plannedUnits: 1,
      completedUnits: 0,
      unitLabel: 'step',
      estimatedMinutes: 45,
      timeBlock: 'afternoon',
      scheduledTime: '14:30',
      isDone: false,
      aiRationale: '',
    },
    {
      id: 't-done-earlier',
      ownerId: 'u1',
      targetId: 'tgt1',
      monthKey: '2026-11',
      dayDate: todayStr,
      title: 'Completed earlier block',
      category: 'reading',
      plannedUnits: 15,
      completedUnits: 15,
      unitLabel: 'pages',
      estimatedMinutes: 25,
      timeBlock: 'morning',
      scheduledTime: '07:00',
      isDone: true,
      aiRationale: '',
    },
    {
      id: 't-tomorrow-early',
      ownerId: 'u1',
      targetId: 'tgt1',
      monthKey: '2026-11',
      dayDate: '2026-11-18',
      title: 'Tomorrow early block',
      category: 'skills',
      plannedUnits: 1,
      completedUnits: 0,
      unitLabel: 'module',
      estimatedMinutes: 45,
      timeBlock: 'morning',
      scheduledTime: '08:00',
      isDone: false,
      aiRationale: '',
    },
    {
      id: 't-yesterday-late',
      ownerId: 'u1',
      targetId: 'tgt1',
      monthKey: '2026-11',
      dayDate: '2026-11-16',
      title: 'Yesterday unfinished task',
      category: 'civic',
      plannedUnits: 1,
      completedUnits: 0,
      unitLabel: 'step',
      estimatedMinutes: 20,
      timeBlock: 'evening',
      scheduledTime: '22:00',
      isDone: false,
      aiRationale: '',
    },
  ];

  assert.equal(isTaskOverdue(tasks[0], now), true);
  assert.equal(getTaskTimingStatus(tasks[0], now), 'overdue');

  assert.equal(isTaskOverdue(tasks[1], now), false);
  assert.equal(getTaskTimingStatus(tasks[1], now), 'upcoming');

  assert.equal(isTaskOverdue(tasks[2], now), false);
  assert.equal(getTaskTimingStatus(tasks[2], now), 'upcoming');

  assert.equal(isTaskOverdue(tasks[3], now), false);
  assert.equal(getTaskTimingStatus(tasks[3], now), 'done');

  assert.equal(isTaskOverdue(tasks[4], now), false);
  assert.equal(isTaskOverdue(tasks[5], now), true);

  const marked = markOverdueTasks(tasks, now);
  assert.deepEqual(
    marked.map((t) => ({ id: t.id, status: t.status, isOverdue: t.isOverdue })),
    [
      { id: 't-overdue-today', status: 'overdue', isOverdue: true },
      { id: 't-exact-now', status: 'upcoming', isOverdue: false },
      { id: 't-upcoming-today', status: 'upcoming', isOverdue: false },
      { id: 't-done-earlier', status: 'done', isOverdue: false },
      { id: 't-tomorrow-early', status: 'upcoming', isOverdue: false },
      { id: 't-yesterday-late', status: 'overdue', isOverdue: true },
    ]
  );
});

test('TodayView renders overdue task rows with subtle red border and overdue icon', () => {
  // A fixed mid-afternoon clock: with the real clock, runs just after midnight
  // put the "one hour earlier" task on the previous day and the test failed.
  const now = new Date();
  now.setHours(15, 0, 0, 0);
  const todayStr = formatLocalDate(now);
  // Pick a scheduled time guaranteed earlier than now (unless 00:00, in which case skip time assertion or use 00:00)
  const earlierDate = new Date(now.getTime() - 60 * 60 * 1000);
  const isSameDay = formatLocalDate(earlierDate) === todayStr;
  const overdueTime = isSameDay
    ? `${String(earlierDate.getHours()).padStart(2, '0')}:${String(earlierDate.getMinutes()).padStart(2, '0')}`
    : '00:00';
  const laterDate = new Date(Math.min(now.getTime() + 60 * 60 * 1000, new Date(now.getFullYear(), now.getMonth(), now.getDate(), 23, 59).getTime()));
  const upcomingTime = `${String(laterDate.getHours()).padStart(2, '0')}:${String(laterDate.getMinutes()).padStart(2, '0')}`;

  const tasks: DailyTask[] = [
    {
      id: 'task-1',
      ownerId: 'u1',
      targetId: 'tgt1',
      monthKey: todayStr.slice(0, 7),
      dayDate: todayStr,
      title: 'Earlier Unfinished Task',
      category: 'reading',
      plannedUnits: 10,
      completedUnits: 0,
      unitLabel: 'pages',
      estimatedMinutes: 30,
      timeBlock: 'morning',
      scheduledTime: overdueTime,
      isDone: false,
      aiRationale: '',
    },
    {
      id: 'task-2',
      ownerId: 'u1',
      targetId: 'tgt1',
      monthKey: todayStr.slice(0, 7),
      dayDate: todayStr,
      title: 'Later Upcoming Task',
      category: 'business',
      plannedUnits: 1,
      completedUnits: 0,
      unitLabel: 'step',
      estimatedMinutes: 30,
      timeBlock: 'evening',
      scheduledTime: upcomingTime,
      isDone: false,
      aiRationale: '',
    },
  ];

  const html = renderToStaticMarkup(
    React.createElement(TodayView, {
      todayDate: todayStr,
      monthKey: todayStr.slice(0, 7),
      targets: [],
      tasks,
      situationLogs: [],
      defaultMinutes: 240,
      loading: false,
      timeZone: Intl.DateTimeFormat().resolvedOptions().timeZone,
      nowOverride: now,
      onToggleTask: async () => {},
      onUpdateTaskAlarm: async () => {},
      onKnockWhatsApp: async () => {},
      onRescheduleTask: async () => {},
      onDeleteTask: async () => {},
      onCreateTask: async () => {},
      onSaveAIDistribution: async () => {},
      onSeedStarters: async () => {},
      onSaveJournal: async () => {},
      onDeleteLog: async () => {},
      onOpenWeeklyReflection: () => {},
      onGoToMonthly: () => {},
      onGoToAlarms: () => {},
    })
  );

  if (now.getHours() > 0 || now.getMinutes() > 0) {
    assert.match(html, /data-task-status="overdue"/);
    assert.match(html, /aria-label="Overdue"/);
    assert.match(html, /Past scheduled time/);
  }
  assert.match(html, /Earlier Unfinished Task/);
  assert.match(html, /Later Upcoming Task/);
});
