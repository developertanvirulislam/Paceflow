import assert from 'node:assert/strict';
import test from 'node:test';
import {
  buildRecurringSplitForFutureEdit,
  type ClassRoutine,
  type ClassScheduleException,
  computeEffectiveClassSessions,
  detectTasksAffectedByClassSessions,
  enumerateDateRange,
  validateClassRoutineInput,
  validateTaskTimeSlot,
} from '../../shared/classRoutine.ts';
import { validateAndResolveSchedule } from '../scheduling/validator.ts';

const OWNER_ID = 'student-owner-1';

const BASE_ROUTINE_MON: ClassRoutine = {
  id: 'routine-cs101',
  ownerId: OWNER_ID,
  courseName: 'Algorithms & Data Structures',
  courseCode: 'CSE-220',
  dayOfWeek: 1, // Monday
  startTime: '09:00',
  endTime: '10:30',
  location: 'Room 402, Academic Block B',
  teacherName: 'Dr. Rahman',
  semesterStartDate: '2026-11-01',
  semesterEndDate: '2026-12-31',
  prepBufferMinutes: 15,
  travelBufferMinutes: 25,
  enabled: true,
};

const SECOND_ROUTINE_MON: ClassRoutine = {
  id: 'routine-bus301',
  ownerId: OWNER_ID,
  courseName: 'Apparel Supply Chain',
  courseCode: 'MGT-310',
  dayOfWeek: 1, // Monday
  startTime: '14:00',
  endTime: '15:30',
  location: 'Room 210',
  semesterStartDate: '2026-11-01',
  semesterEndDate: '2026-12-31',
  prepBufferMinutes: 10,
  travelBufferMinutes: 20,
  enabled: true,
};

test('validateClassRoutineInput enforces valid times, dates, buffers, and required fields', () => {
  const valid = validateClassRoutineInput({
    courseName: 'Software Engineering',
    courseCode: 'CSE-320',
    dayOfWeek: 2,
    startTime: '10:00',
    endTime: '11:30',
    location: 'Room 305',
    semesterStartDate: '2026-11-01',
    semesterEndDate: '2026-12-20',
    prepBufferMinutes: 15,
    travelBufferMinutes: 20,
  });
  assert.equal(valid.valid, true);

  const badTime = validateClassRoutineInput({
    courseName: 'Software Engineering',
    courseCode: 'CSE-320',
    dayOfWeek: 2,
    startTime: '12:00',
    endTime: '11:00',
    location: 'Room 305',
    semesterStartDate: '2026-11-01',
    semesterEndDate: '2026-12-20',
    prepBufferMinutes: 15,
    travelBufferMinutes: 20,
  });
  assert.equal(badTime.valid, false);

  const badDates = validateClassRoutineInput({
    courseName: 'Software Engineering',
    courseCode: 'CSE-320',
    dayOfWeek: 2,
    startTime: '10:00',
    endTime: '11:30',
    location: 'Room 305',
    semesterStartDate: '2026-12-20',
    semesterEndDate: '2026-11-01',
    prepBufferMinutes: 15,
    travelBufferMinutes: 20,
  });
  assert.equal(badDates.valid, false);

  const badBuffer = validateClassRoutineInput({
    courseName: 'Software Engineering',
    courseCode: 'CSE-320',
    dayOfWeek: 2,
    startTime: '10:00',
    endTime: '11:30',
    location: 'Room 305',
    semesterStartDate: '2026-11-01',
    semesterEndDate: '2026-12-20',
    prepBufferMinutes: 200,
    travelBufferMinutes: 10,
  });
  assert.equal(badBuffer.valid, false);
});

test('computeEffectiveClassSessions supports multiple classes/day, prep+travel buffers, cancel, reschedule, modify, extra, and disabled', () => {
  // Week: Sun 2026-11-15 .. Sat 2026-11-21 (Mon=16, Tue=17, Wed=18)
  const weekDates = enumerateDateRange('2026-11-15', '2026-11-21');
  const disabledRoutine: ClassRoutine = {
    ...BASE_ROUTINE_MON,
    id: 'routine-disabled',
    dayOfWeek: 3, // Wednesday
    enabled: false,
  };

  const exceptions: ClassScheduleException[] = [
    // Cancel second Monday class on 2026-11-16
    {
      id: 'ex-cancel-mon2',
      ownerId: OWNER_ID,
      routineId: SECOND_ROUTINE_MON.id,
      date: '2026-11-16',
      action: 'cancel',
      reason: 'Instructor conference',
    },
    // Modify first Monday class location/time for 2026-11-16 only
    {
      id: 'ex-mod-mon1',
      ownerId: OWNER_ID,
      routineId: BASE_ROUTINE_MON.id,
      date: '2026-11-16',
      action: 'reschedule',
      rescheduledToDate: '2026-11-17', // Moved from Mon 16 to Tue 17
      overrideStartTime: '11:00',
      overrideEndTime: '12:30',
      overrideLocation: 'Lab 101',
      reason: 'Makeup room swap',
    },
    // Add extra one-off class on Wednesday 2026-11-18
    {
      id: 'ex-extra-wed',
      ownerId: OWNER_ID,
      date: '2026-11-18',
      action: 'extra',
      overrideCourseName: 'Guest Fashion Retail Seminar',
      overrideCourseCode: 'SEM-101',
      overrideStartTime: '16:00',
      overrideEndTime: '17:00',
      overrideLocation: 'Auditorium',
      overridePrepBufferMinutes: 10,
      overrideTravelBufferMinutes: 15,
    },
  ];

  const activeSessions = computeEffectiveClassSessions({
    routines: [BASE_ROUTINE_MON, SECOND_ROUTINE_MON, disabledRoutine],
    exceptions,
    dates: weekDates,
    includeCancelled: false,
  });

  // Disabled Wednesday routine must not emit
  assert.equal(
    activeSessions.some((s) => s.routineId === disabledRoutine.id),
    false
  );

  // Monday 2026-11-16 should have ZERO active classes (one cancelled, one moved to Tue 17)
  assert.equal(
    activeSessions.filter((s) => s.date === '2026-11-16').length,
    0
  );

  // Tuesday 2026-11-17 has the rescheduled Monday class with updated time/location & prep+travel blockedStartTime (11:00 - 40m = 10:20)
  const tueMoved = activeSessions.filter((s) => s.date === '2026-11-17');
  assert.equal(tueMoved.length, 1);
  assert.equal(tueMoved[0].status, 'rescheduled');
  assert.equal(tueMoved[0].originalDate, '2026-11-16');
  assert.equal(tueMoved[0].classStartTime, '11:00');
  assert.equal(tueMoved[0].blockedStartTime, '10:20');
  assert.equal(tueMoved[0].location, 'Lab 101');
  assert.equal(tueMoved[0].totalBlockedMinutes, 130); // 90m class + 15m prep + 25m travel

  // Wednesday 2026-11-18 has the extra class
  const wedExtra = activeSessions.filter((s) => s.date === '2026-11-18');
  assert.equal(wedExtra.length, 1);
  assert.equal(wedExtra[0].status, 'extra');
  assert.equal(wedExtra[0].blockedStartTime, '15:35'); // 16:00 - 25m

  // Verify zero duplicate sessionKeys
  const keys = activeSessions.map((s) => s.sessionKey);
  assert.equal(new Set(keys).size, keys.length);

  // includeCancelled exposes cancelled & moved-off records for UI audit
  const allWithCancelled = computeEffectiveClassSessions({
    routines: [BASE_ROUTINE_MON, SECOND_ROUTINE_MON],
    exceptions,
    dates: weekDates,
    includeCancelled: true,
  });
  const monAudit = allWithCancelled.filter((s) => s.date === '2026-11-16');
  assert.equal(monAudit.length, 2);
  assert.equal(monAudit.every((s) => s.isCancelled), true);
});

test('buildRecurringSplitForFutureEdit preserves historical classes before pivotDate for "this and future" edits', () => {
  const split = buildRecurringSplitForFutureEdit({
    existingRoutine: BASE_ROUTINE_MON,
    pivotDate: '2026-11-16',
    updates: {
      startTime: '13:00',
      endTime: '14:30',
      location: 'Room 501',
    },
  });

  assert.equal(split.mode, 'split');
  if (split.mode !== 'split') throw new Error('Expected split mode');
  assert.equal(split.previousRoutinePatch.semesterEndDate, '2026-11-15');
  assert.equal(split.newRoutineData.semesterStartDate, '2026-11-16');
  assert.equal(split.newRoutineData.startTime, '13:00');
  assert.equal(split.newRoutineData.location, 'Room 501');

  const historicalRoutine: ClassRoutine = {
    ...BASE_ROUTINE_MON,
    ...split.previousRoutinePatch,
  };
  const futureRoutine: ClassRoutine = {
    id: 'routine-cs101-v2',
    ...split.newRoutineData,
  };

  // Check historical Mon 2026-11-09 vs future Mon 2026-11-16 and Mon 2026-11-23
  const sessions = computeEffectiveClassSessions({
    routines: [historicalRoutine, futureRoutine],
    exceptions: [],
    dates: ['2026-11-09', '2026-11-16', '2026-11-23'],
  });

  assert.equal(sessions.length, 3);
  assert.equal(sessions[0].date, '2026-11-09');
  assert.equal(sessions[0].classStartTime, '09:00');
  assert.equal(sessions[0].location, 'Room 402, Academic Block B');

  assert.equal(sessions[1].date, '2026-11-16');
  assert.equal(sessions[1].classStartTime, '13:00');
  assert.equal(sessions[1].location, 'Room 501');

  assert.equal(sessions[2].date, '2026-11-23');
  assert.equal(sessions[2].classStartTime, '13:00');
});

test('Unified optimizer deducts merged Class + Google Calendar intervals without double-counting and detects task overlaps', () => {
  const dates = ['2026-11-16', '2026-11-17']; // Mon, Tue
  const sessions = computeEffectiveClassSessions({
    routines: [BASE_ROUTINE_MON], // Mon 09:00-10:30, blocked 08:20-10:30 (130m)
    exceptions: [],
    dates,
  });

  // Overlapping Google Calendar event on Monday 09:30-11:00 (90m, overlaps class 09:30-10:30 by 60m)
  // Merged busy on Monday = 08:20..11:00 = 160 minutes (NOT 130 + 90 = 220!)
  const result = validateAndResolveSchedule({
    proposedTasks: [
      {
        targetId: 't-biz',
        dayDate: '2026-11-16',
        title: 'Fabricode pattern QA',
        category: 'business',
        plannedUnits: 1,
        unitLabel: 'batch',
        estimatedMinutes: 60,
        timeBlock: 'morning',
        scheduledTime: '09:00', // Overlaps class! Optimizer must move it out of 08:20..11:00
        aiRationale: 'Morning QA',
      },
    ],
    datesToPlan: dates,
    todayDate: '2026-11-16',
    monthKey: '2026-11',
    daysLeftInMonth: 15,
    availableMinutes: 300,
    recoveryBufferMinutes: 20,
    targets: [
      {
        id: 't-biz',
        title: 'Fabricode Winter Drop',
        totalUnits: 10,
        completedUnits: 2,
        priority: 'high',
      },
    ],
    existingTasks: [],
    externalBusyBlocks: [
      {
        dayDate: '2026-11-16',
        startTime: '09:30',
        endTime: '11:00',
        title: 'Supplier Call',
        durationMinutes: 90,
      },
    ],
    classSessions: sessions,
  });

  const monBreakdown = result.weeklySummary.dailyBreakdown.find((d) => d.dayDate === '2026-11-16');
  assert.ok(monBreakdown);
  assert.equal(monBreakdown.classMinutes, 130);
  assert.equal(monBreakdown.fixedCalendarMinutes, 90);
  // Effective capacity must be >= 300 - 160 (merged) - 20 (recovery) = 120, proving zero double counting
  assert.equal(monBreakdown.availableCapacityMinutes, 120);

  // Task must either balance onto lighter Tuesday OR sit on Monday outside 08:20..11:00
  assert.equal(result.tasks.length, 1);
  if (result.tasks[0].dayDate === '2026-11-16') {
    assert.ok(result.tasks[0].scheduledTime >= '11:00' || result.tasks[0].scheduledTime < '07:20');
  }

  // When planned strictly for Monday only, task is shifted cleanly past 11:00 (outside 08:20..11:00)
  const monOnly = validateAndResolveSchedule({
    proposedTasks: [
      {
        targetId: 't-biz',
        dayDate: '2026-11-16',
        title: 'Fabricode pattern QA',
        category: 'business',
        plannedUnits: 1,
        unitLabel: 'batch',
        estimatedMinutes: 60,
        timeBlock: 'morning',
        scheduledTime: '09:00',
        aiRationale: 'Morning QA',
      },
    ],
    datesToPlan: ['2026-11-16'],
    todayDate: '2026-11-16',
    monthKey: '2026-11',
    daysLeftInMonth: 15,
    availableMinutes: 300,
    recoveryBufferMinutes: 20,
    targets: [
      {
        id: 't-biz',
        title: 'Fabricode Winter Drop',
        totalUnits: 10,
        completedUnits: 2,
        priority: 'high',
      },
    ],
    existingTasks: [],
    externalBusyBlocks: [
      {
        dayDate: '2026-11-16',
        startTime: '09:30',
        endTime: '11:00',
        title: 'Supplier Call',
        durationMinutes: 90,
      },
    ],
    classSessions: sessions,
  });
  assert.equal(monOnly.tasks.length, 1);
  assert.equal(monOnly.tasks[0].dayDate, '2026-11-16');
  assert.ok(monOnly.tasks[0].scheduledTime >= '11:00' || monOnly.tasks[0].scheduledTime < '07:20');

  // Direct overlap detection & slot validation
  const overlaps = detectTasksAffectedByClassSessions(
    [
      {
        id: 'task-conflict',
        title: 'Conflicting Study Block',
        dayDate: '2026-11-16',
        scheduledTime: '08:45',
        estimatedMinutes: 45,
      },
    ],
    sessions
  );
  assert.equal(overlaps.length, 1);
  assert.equal(overlaps[0].overlapMinutes, 45);

  const slotCheck = validateTaskTimeSlot({
    dayDate: '2026-11-16',
    startTime: '08:30',
    durationMinutes: 45,
    classSessions: sessions,
    externalBusyBlocks: [
      { dayDate: '2026-11-16', startTime: '09:30', endTime: '11:00', title: 'Supplier Call' },
    ],
  });
  assert.equal(slotCheck.valid, false);
  assert.ok(slotCheck.conflicts.length >= 1);
  assert.ok(slotCheck.suggestedFreeSlots.length > 0);
  assert.ok(slotCheck.suggestedFreeSlots.length <= 5);
});
