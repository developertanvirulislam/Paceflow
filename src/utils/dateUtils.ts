import {
  addDaysToDateStr,
  DEFAULT_USER_TIMEZONE,
  getDayOfWeekFromDateStr,
  getTodayDateInTimeZone,
} from '../../shared/classRoutine.ts';
import { buildCustomDateRange, isValidIsoDateStr } from '../../shared/capacityEngine.ts';
import type { MonthlyTarget, TargetCategory, TargetPriority } from '../types.ts';

export { buildCustomDateRange, isValidIsoDateStr };

export function formatLocalDate(date: Date): string {
  const y = date.getFullYear();
  const m = String(date.getMonth() + 1).padStart(2, '0');
  const d = String(date.getDate()).padStart(2, '0');
  return `${y}-${m}-${d}`;
}

export function getDhakaTodayDate(now: Date = new Date()): string {
  return getTodayDateInTimeZone(DEFAULT_USER_TIMEZONE, now);
}

export function getDhakaMonthKey(now: Date = new Date()): string {
  return getDhakaTodayDate(now).slice(0, 7);
}

export function getMonthKey(date: Date = new Date()): string {
  return getDhakaMonthKey(date);
}

export function getMonthLabel(monthKey: string): string {
  const [y, m] = monthKey.split('-').map(Number);
  if (!y || !m) return monthKey;
  const dt = new Date(Date.UTC(y, m - 1, 1));
  return dt.toLocaleDateString('en-US', {
    month: 'long',
    year: 'numeric',
    timeZone: 'UTC',
  });
}

export function getDaysInMonth(monthKey: string): number {
  const [y, m] = monthKey.split('-').map(Number);
  if (!y || !m) return 30;
  return new Date(Date.UTC(y, m, 0)).getUTCDate();
}

export function getDaysRemainingInMonth(
  today: Date | string = getDhakaTodayDate(),
  monthKey?: string
): number {
  const todayStr = typeof today === 'string' ? today : getDhakaTodayDate(today);
  const currentMonthKey = todayStr.slice(0, 7);
  const targetMonth = monthKey || currentMonthKey;
  const totalDays = getDaysInMonth(targetMonth);
  if (targetMonth === currentMonthKey) {
    const dayNum = Number(todayStr.slice(8, 10)) || 1;
    return Math.max(1, totalDays - dayNum + 1);
  }
  return totalDays;
}

export function getRollingWeekDates(start: Date | string = getDhakaTodayDate()): string[] {
  const startIso = typeof start === 'string' ? start : getDhakaTodayDate(start);
  const dates: string[] = [];
  for (let i = 0; i < 7; i++) {
    dates.push(addDaysToDateStr(startIso, i));
  }
  return dates;
}

export function getCalendarWeekDates(anchor: Date | string = getDhakaTodayDate()): string[] {
  // Monday-to-Sunday week containing anchor
  const anchorIso = typeof anchor === 'string' ? anchor : getDhakaTodayDate(anchor);
  const day = getDayOfWeekFromDateStr(anchorIso); // 0=Sun..6=Sat
  const diffToMon = day === 0 ? -6 : 1 - day;
  const mondayIso = addDaysToDateStr(anchorIso, diffToMon);
  const dates: string[] = [];
  for (let i = 0; i < 7; i++) {
    dates.push(addDaysToDateStr(mondayIso, i));
  }
  return dates;
}

export function formatDayShort(dayDate: string): { weekday: string; dayNum: string; label: string } {
  const [y, m, d] = dayDate.split('-').map(Number);
  const dt = new Date(Date.UTC(y || 2026, (m || 1) - 1, d || 1));
  return {
    weekday: dt.toLocaleDateString('en-US', { weekday: 'short', timeZone: 'UTC' }),
    dayNum: String(d).padStart(2, '0'),
    label: dt.toLocaleDateString('en-US', {
      weekday: 'short',
      month: 'short',
      day: 'numeric',
      timeZone: 'UTC',
    }),
  };
}

export function formatMinutes(mins: number): string {
  if (mins < 60) return `${mins}m`;
  const h = Math.floor(mins / 60);
  const m = mins % 60;
  return m === 0 ? `${h}h` : `${h}h ${m}m`;
}

export function computeDailyPace(
  totalUnits: number,
  completedUnits: number,
  daysRemaining: number
): number {
  const remaining = Math.max(0, totalUnits - completedUnits);
  if (remaining === 0) return 0;
  return Number((remaining / Math.max(1, daysRemaining)).toFixed(1));
}

export function sanitizeId(raw: string): string {
  const clean = raw.replace(/[^a-zA-Z0-9_-]/g, '_').slice(0, 120);
  return clean || `id_${Date.now()}`;
}

export interface StarterTargetSeed {
  title: string;
  category: TargetCategory;
  unitLabel: string;
  totalUnits: number;
  completedUnits: number;
  priority: TargetPriority;
  notes: string;
}

export function getStarterMonthlyTargets(): StarterTargetSeed[] {
  return [
    {
      title: 'Complete 1,300-Page Core Book',
      category: 'reading',
      unitLabel: 'pages',
      totalUnits: 1300,
      completedUnits: 0,
      priority: 'high',
      notes: 'Read steadily every day. Split into morning and evening reading blocks when busy.',
    },
    {
      title: 'Personal Skills: 2 Courses (10 Modules + Assignments Each)',
      category: 'skills',
      unitLabel: 'modules',
      totalUnits: 20,
      completedUnits: 0,
      priority: 'high',
      notes: 'Course 1 (10 modules + assignments) and Course 2 (10 modules + assignments).',
    },
    {
      title: 'Fabricode & TaRar: Launch 5 New Collections',
      category: 'business',
      unitLabel: 'collections',
      totalUnits: 5,
      completedUnits: 0,
      priority: 'high',
      notes: 'Design, sourcing/production check, lookbook prep, and launch for 5 complete collections.',
    },
    {
      title: 'Fabricode & TaRar: Execute 2 Successful Campaigns',
      category: 'business',
      unitLabel: 'campaigns',
      totalUnits: 2,
      completedUnits: 0,
      priority: 'high',
      notes: 'Plan creative assets, ad/social rollout, and conversion review for 2 brand campaigns.',
    },
    {
      title: 'Complete 1 Targeted Political / Civic Initiative',
      category: 'civic',
      unitLabel: 'milestones',
      totalUnits: 1,
      completedUnits: 0,
      priority: 'medium',
      notes: 'Break into research, coordination, outreach, and final execution steps.',
    },
    {
      title: 'Family & Friends: Gradually Share 1 New Experience',
      category: 'personal',
      unitLabel: 'steps',
      totalUnits: 4,
      completedUnits: 0,
      priority: 'medium',
      notes: '4 gentle weekly steps: brainstorm ideas, pick date & plan, prep together, enjoy the experience.',
    },
  ];
}

export function getTargetRemaining(t: MonthlyTarget): number {
  return Math.max(0, t.totalUnits - t.completedUnits);
}
