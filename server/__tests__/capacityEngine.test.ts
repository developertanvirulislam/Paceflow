import assert from 'node:assert/strict';
import test from 'node:test';
import {
  computeDailyCapacitySchedule,
  isWeekendIsoDateUTC,
} from '../../shared/capacityEngine.ts';
import type { ClassRoutine } from '../../shared/classRoutine.ts';
import { createDefaultSleepSchedule } from '../../shared/sleepSchedule.ts';
import {
  formatDayShort,
  getCalendarWeekDates,
  getDaysInMonth,
  getDaysRemainingInMonth,
  getDhakaMonthKey,
  getDhakaTodayDate,
  getRollingWeekDates,
} from '../../src/utils/dateUtils.ts';
import { validateCustomWorkloadPlacement } from '../scheduling/manualControl.ts';

const NOV_WEEK_2026 = [
  '2026-11-19', // Thu (weekday, override 480)
  '2026-11-20', // Fri (weekend BD)
  '2026-11-21', // Sat (weekend BD)
  '2026-11-22', // Sun (weekday + uni classes)
  '2026-11-23', // Mon (weekday + uni classes)
  '2026-11-24', // Tue (weekday + uni classes)
  '2026-11-25', // Wed (weekday + uni classes)
];

function makeUniRoutines(): ClassRoutine[] {
  // 2 classes x 90m + prep/travel = 4h+ of blocked time on Sun(0), Mon(1), Tue(2), Wed(3)
  const days: Array<0 | 1 | 2 | 3> = [0, 1, 2, 3];
  const routines: ClassRoutine[] = [];
  for (const dow of days) {
    routines.push(
      {
        id: `cls_${dow}_am`,
        ownerId: 'u1',
        courseName: 'Algorithms',
        courseCode: 'CSE301',
        dayOfWeek: dow,
        startTime: '09:30',
        endTime: '11:00',
        location: 'Room 201',
        semesterStartDate: '2026-09-01',
        semesterEndDate: '2026-12-31',
        prepBufferMinutes: 15,
        travelBufferMinutes: 15,
        enabled: true,
      },
      {
        id: `cls_${dow}_pm`,
        ownerId: 'u1',
        courseName: 'Software Engineering',
        courseCode: 'CSE305',
        dayOfWeek: dow,
        startTime: '14:00',
        endTime: '15:30',
        location: 'Room 405',
        semesterStartDate: '2026-09-01',
        semesterEndDate: '2026-12-31',
        prepBufferMinutes: 15,
        travelBufferMinutes: 15,
        enabled: true,
      }
    );
  }
  return routines;
}

function makeUniformSleepSchedules(
  ownerId: string,
  sleepStartHHMM = '23:00',
  wakeUpHHMM = '07:00',
  windDownMinutes = 30,
  wakePrepMinutes = 30
) {
  return ([0, 1, 2, 3, 4, 5, 6] as const).map((dayOfWeek) => ({
    id: `sleep_${dayOfWeek}`,
    ownerId,
    dayOfWeek,
    sleepStartHHMM,
    wakeUpHHMM,
    windDownMinutes,
    wakePrepMinutes,
    enabled: true,
  }));
}

test('Capacity Engine (focus_budget): Nov 19-25 week with uni classes retains usable focus capacity instead of collapsing to 0m', () => {
  const sleepSchedules = createDefaultSleepSchedule('u1');
  const routines = makeUniRoutines();

  const schedule = computeDailyCapacitySchedule({
    dates: NOV_WEEK_2026,
    availabilityMode: 'focus_budget',
    availableMinutes: 240,
    weekendMinutes: 300,
    dailyAvailabilityOverrides: { '2026-11-19': 480 },
    classRoutines: routines,
    sleepSchedules,
  });

  // Legacy raw_window subtracted >=240m class time from 240m budget => 0m!
  // In focus_budget mode, user still has ~11h awake free around classes, so 240m focus budget fits cleanly.
  for (const day of ['2026-11-22', '2026-11-23', '2026-11-24', '2026-11-25']) {
    const cap = schedule.get(day)!;
    assert.equal(cap.isWeekend, false);
    assert.equal(cap.availabilitySource, 'weekday_rule');
    assert.equal(cap.configuredBudgetMinutes, 240);
    assert.equal(cap.classMinutes, 240); // two 120m blocked windows
    assert.ok(cap.freeAwakeMinutes >= 500, `Expected >=500m free awake time on ${day}, got ${cap.freeAwakeMinutes}`);
    assert.ok(cap.availableCapacityMinutes >= 200, `Expected >=200m net focus capacity on ${day}, got ${cap.availableCapacityMinutes}`);
    assert.equal(cap.capacityStatus, 'ok');
    assert.equal(cap.zeroCapacityReason, undefined);
  }

  // Nov 19 override = 480m
  const nov19 = schedule.get('2026-11-19')!;
  assert.equal(nov19.availabilitySource, 'daily_override');
  assert.equal(nov19.configuredBudgetMinutes, 480);
  assert.ok(nov19.availableCapacityMinutes >= 435);

  // Fri Nov 20 & Sat Nov 21 = BD weekend (300m budget)
  for (const wkndDay of ['2026-11-20', '2026-11-21']) {
    const cap = schedule.get(wkndDay)!;
    assert.equal(cap.isWeekend, true);
    assert.equal(cap.availabilitySource, 'weekend_rule');
    assert.equal(cap.configuredBudgetMinutes, 300);
    assert.ok(cap.availableCapacityMinutes >= 260);
  }
});

test('Capacity Engine: Heavily blocked day reports exact remaining net capacity (~65m) with diagnostics', () => {
  const sleepSchedules = makeUniformSleepSchedules('u1', '23:00', '07:00', 30, 30); // 07:30-22:30 awake (900m)
  const capMap = computeDailyCapacitySchedule({
    dates: ['2026-11-24'],
    availabilityMode: 'focus_budget',
    availableMinutes: 240,
    recoveryBufferMinutes: 10,
    sleepSchedules,
    // Block 07:30-21:15 (825m), leaving 21:15-22:30 = 75m free awake; minus 10m recovery => 65m net!
    externalBusyBlocks: [
      { dayDate: '2026-11-24', startTime: '07:30', endTime: '21:15', title: 'Full-day Workshop' },
    ],
  });

  const nov24 = capMap.get('2026-11-24')!;
  assert.equal(nov24.freeAwakeMinutes, 75);
  assert.equal(nov24.recoveryBufferMinutes, 10);
  assert.equal(nov24.availableCapacityMinutes, 65);
  assert.equal(nov24.capacityStatus, 'ok');
  assert.equal(nov24.freeWindowIntervals.length, 1);
  assert.deepEqual(nov24.freeWindowIntervals[0], [21 * 60 + 15, 22 * 60 + 30]);
});

test('Capacity Engine: Emits explicit zeroCapacityReason for all 0m edge cases', () => {
  const sleepSchedules = makeUniformSleepSchedules('u1', '23:00', '07:00', 30, 30);

  // 1. no_availability_configured
  const missingMap = computeDailyCapacitySchedule({
    dates: ['2026-11-19'],
    availabilityMode: 'focus_budget',
    availableMinutes: null,
    weekendMinutes: null,
  });
  assert.equal(missingMap.get('2026-11-19')!.capacityStatus, 'no_availability_configured');
  assert.equal(missingMap.get('2026-11-19')!.availableCapacityMinutes, 0);
  assert.ok(missingMap.get('2026-11-19')!.zeroCapacityReason?.includes('No availability rule'));

  // 2. unavailable_override (explicit 0m override and disabled recurring weekday)
  const overrideZeroMap = computeDailyCapacitySchedule({
    dates: ['2026-11-19', '2026-11-20'],
    availabilityMode: 'focus_budget',
    availableMinutes: 240,
    weekendMinutes: 300,
    dailyAvailabilityOverrides: { '2026-11-19': 0 },
    recurringWeeklyAvailability: {
      5: { enabled: false, minutes: 300 }, // Friday disabled
    },
  });
  assert.equal(overrideZeroMap.get('2026-11-19')!.capacityStatus, 'unavailable_override');
  assert.ok(overrideZeroMap.get('2026-11-19')!.zeroCapacityReason?.includes('0m'));
  assert.equal(overrideZeroMap.get('2026-11-20')!.capacityStatus, 'unavailable_override');
  assert.ok(overrideZeroMap.get('2026-11-20')!.zeroCapacityReason?.includes('disabled'));

  // 3. fully_blocked_by_commitments
  const blockedMap = computeDailyCapacitySchedule({
    dates: ['2026-11-19'],
    availabilityMode: 'focus_budget',
    availableMinutes: 240,
    sleepSchedules,
    externalBusyBlocks: [
      { dayDate: '2026-11-19', startTime: '07:00', endTime: '23:00', title: 'All-day retreat' },
    ],
  });
  assert.equal(blockedMap.get('2026-11-19')!.capacityStatus, 'fully_blocked_by_commitments');
  assert.equal(blockedMap.get('2026-11-19')!.availableCapacityMinutes, 0);
  assert.ok(blockedMap.get('2026-11-19')!.zeroCapacityReason?.includes('fully blocked'));

  // 4. sleep_constrained
  const sleepMap = computeDailyCapacitySchedule({
    dates: ['2026-11-19'],
    availabilityMode: 'focus_budget',
    availableMinutes: 240,
    sleepSchedules: [
      {
        id: 's_4',
        ownerId: 'u1',
        dayOfWeek: 4,
        sleepStartHHMM: '00:00',
        wakeUpHHMM: '23:59',
        windDownMinutes: 0,
        wakePrepMinutes: 5,
        enabled: true,
      },
    ],
  });
  assert.equal(sleepMap.get('2026-11-19')!.capacityStatus, 'sleep_constrained');
  assert.equal(sleepMap.get('2026-11-19')!.availableCapacityMinutes, 0);

  // 5. locked_out
  const lockedMap = computeDailyCapacitySchedule({
    dates: ['2026-11-19'],
    availabilityMode: 'focus_budget',
    availableMinutes: 120,
    recoveryBufferMinutes: 15,
    lockedTasks: [
      { dayDate: '2026-11-19', estimatedMinutes: 120, scheduledTime: '09:00', locked: true },
    ],
  });
  assert.equal(lockedMap.get('2026-11-19')!.capacityStatus, 'locked_out');
  assert.equal(lockedMap.get('2026-11-19')!.availableCapacityMinutes, 0);
  assert.ok(lockedMap.get('2026-11-19')!.zeroCapacityReason?.includes('locked tasks'));
});

test('Capacity Engine: Deduplicates overlapping class + Google Calendar + blocked windows inside awake window', () => {
  const sleepSchedules = makeUniformSleepSchedules('u1', '23:00', '07:00', 30, 30); // 07:30 - 22:30 awake window (900m)
  const capMap = computeDailyCapacitySchedule({
    dates: ['2026-11-22'], // Sunday
    availabilityMode: 'focus_budget',
    availableMinutes: 240,
    sleepSchedules,
    classSessions: [
      {
        sessionKey: 'c1',
        dayOfWeek: 0,
        routineId: 'r1',
        date: '2026-11-22',
        courseName: 'Algorithms',
        courseCode: 'CSE301',
        classStartTime: '10:00',
        classEndTime: '11:30',
        blockedStartTime: '09:30',
        blockedEndTime: '11:30',
        location: 'Room 201',
        prepBufferMinutes: 15,
        travelBufferMinutes: 15,
        classDurationMinutes: 90,
        totalBlockedMinutes: 120,
        status: 'scheduled',
        isModified: false,
        isExtra: false,
        isCancelled: false,
      },
    ],
    externalBusyBlocks: [
      // Overlaps 10:00-12:00 with class block -> union is 09:30-12:00 (150m, not 120+120=240m)
      { dayDate: '2026-11-22', startTime: '10:00', endTime: '12:00', title: 'Sync Meeting' },
      // Partially overlaps sleep buffer 06:30-08:00 -> awake clip is 07:30-08:00 (30m)
      { dayDate: '2026-11-22', startTime: '06:30', endTime: '08:00', title: 'Early Call' },
    ],
    blockedWindows: [
      {
        id: 'b1',
        dayDate: '2026-11-22',
        startTime: '11:00',
        endTime: '12:30',
        title: 'Lunch',
      },
    ],
  });

  const sun = capMap.get('2026-11-22')!;
  // Clipped awake busy = [07:30-08:00] (30m) + [09:30-12:30] (180m) = 210m total non-task blocked
  assert.equal(sun.totalNonTaskBlockedMinutes, 210);
  assert.equal(sun.freeAwakeMinutes, 900 - 210);
});

test('UTC & Asia/Dhaka Date Helpers: Weekend detection and calendar calculations never drift across host timezones', () => {
  // Friday Nov 20, 2026 & Saturday Nov 21, 2026 are BD weekend days
  assert.equal(isWeekendIsoDateUTC('2026-11-19'), false); // Thu
  assert.equal(isWeekendIsoDateUTC('2026-11-20'), true); // Fri
  assert.equal(isWeekendIsoDateUTC('2026-11-21'), true); // Sat
  assert.equal(isWeekendIsoDateUTC('2026-11-22'), false); // Sun

  // 2026-11-19T19:30:00Z is already 2026-11-20 01:30 AM in Asia/Dhaka (UTC+6)
  const lateUtcMoment = new Date('2026-11-19T19:30:00Z');
  assert.equal(getDhakaTodayDate(lateUtcMoment), '2026-11-20');
  assert.equal(getDhakaMonthKey(lateUtcMoment), '2026-11');
  assert.equal(getDaysInMonth('2026-11'), 30);
  assert.equal(getDaysRemainingInMonth('2026-11-20', '2026-11'), 11);

  assert.deepEqual(getRollingWeekDates('2026-11-19'), NOV_WEEK_2026);
  assert.deepEqual(getCalendarWeekDates('2026-11-19'), [
    '2026-11-16', // Mon
    '2026-11-17', // Tue
    '2026-11-18', // Wed
    '2026-11-19', // Thu
    '2026-11-20', // Fri
    '2026-11-21', // Sat
    '2026-11-22', // Sun
  ]);

  const formatted = formatDayShort('2026-11-20');
  assert.equal(formatted.weekday, 'Fri');
  assert.equal(formatted.dayNum, '20');
});

test('Manual Control validateCustomWorkloadPlacement uses focus_budget and sleepSchedules consistently', () => {
  const sleepSchedules = createDefaultSleepSchedule('u1');
  const routines = makeUniRoutines();

  const res = validateCustomWorkloadPlacement({
    todayDate: '2026-11-22',
    dayDate: '2026-11-22', // Sun with 240m uni classes
    title: 'Fabricode Design Review',
    estimatedMinutes: 60,
    availableMinutes: 240,
    weekendMinutes: 300,
    availabilityMode: 'focus_budget',
    classRoutines: routines,
    sleepSchedules,
    existingTasks: [],
  });

  assert.equal(res.canScheduleDirectly, true);
  assert.ok(res.dailyCapacityMinutes >= 200);
  assert.equal(res.overloadMinutes, 0);
});
