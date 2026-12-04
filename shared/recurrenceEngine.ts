import type { WeekdayNumber } from './classRoutine.ts';
import type {
  ConflictReasonCode,
  SchedulingPreferences,
  WorkFrequency,
} from './schedulingPreferences.ts';

export type RecurrenceType =
  | 'daily'
  | 'alternate_days'
  | 'odd_dates'
  | 'even_dates'
  | 'selected_weekdays'
  | 'weekly_frequency'
  | 'custom_interval'
  | 'specific_dates'
  | 'flexible'
  | 'custom_rule';

export type SubcategoryStatus = 'active' | 'inactive' | 'archived';

export type RecurrenceColorToken =
  | 'indigo'
  | 'sky'
  | 'amber'
  | 'emerald'
  | 'violet'
  | 'rose'
  | 'teal'
  | 'lime'
  | 'slate';

export interface CustomRecurrenceRule {
  kind?: 'monthly_dates' | 'nth_weekday_of_month' | 'rrule_like';
  daysOfMonth?: number[];
  weekday?: WeekdayNumber;
  nth?: number;
  expression?: string;
}

export interface RecurrenceConfig {
  intervalDays?: number;
  weekdays?: WeekdayNumber[];
  sessionsPerWeek?: number;
  specificDates?: string[];
  startDate?: string;
  endDate?: string;
  customRule?: CustomRecurrenceRule;
  excludedDates?: string[];
}

export interface SubcategoryEntity {
  id: string;
  ownerId: string;
  categoryId: string;
  name: string;
  slug: string;
  description?: string;
  icon?: string;
  color?: RecurrenceColorToken;
  sortOrder: number;
  recurrenceType: RecurrenceType;
  recurrenceConfig: RecurrenceConfig;
  startDate?: string;
  endDate?: string;
  schedulingPreferences?: SchedulingPreferences;
  priority?: 'critical' | 'high' | 'medium' | 'low';
  status: SubcategoryStatus;
  customInstructions?: string;
  isDefaultSeed?: boolean;
  legacySeedKey?: string;
}

export const RECURRENCE_TYPE_LABELS: Record<RecurrenceType, string> = {
  daily: 'Daily',
  alternate_days: 'Alternate Days',
  odd_dates: 'Odd Dates (1, 3, 5, ...)',
  even_dates: 'Even Dates (2, 4, 6, ...)',
  selected_weekdays: 'Selected Weekdays',
  weekly_frequency: 'Weekly Frequency (N×/week)',
  custom_interval: 'Custom Interval (Every N Days)',
  specific_dates: 'Specific Dates',
  flexible: 'Flexible (Capacity & Priority)',
  custom_rule: 'Custom Rule',
};

export const SUBCATEGORY_STATUS_LABELS: Record<SubcategoryStatus, string> = {
  active: 'Active',
  inactive: 'Inactive (Paused)',
  archived: 'Archived',
};

export const VALID_RECURRENCE_TYPES: readonly RecurrenceType[] = [
  'daily',
  'alternate_days',
  'odd_dates',
  'even_dates',
  'selected_weekdays',
  'weekly_frequency',
  'custom_interval',
  'specific_dates',
  'flexible',
  'custom_rule',
] as const;

const VALID_RECURRENCE_SET = new Set<string>(VALID_RECURRENCE_TYPES);
const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
const WEEKDAY_NAMES = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'] as const;

export function isValidCalendarDateStr(value: string | undefined): value is string {
  if (!value || !DATE_RE.test(value.trim())) return false;
  const [y, m, d] = value.trim().split('-').map(Number);
  if (!Number.isInteger(y) || !Number.isInteger(m) || !Number.isInteger(d)) return false;
  if (m < 1 || m > 12 || d < 1 || d > 31) return false;
  const dt = new Date(Date.UTC(y, m - 1, d));
  return (
    dt.getUTCFullYear() === y &&
    dt.getUTCMonth() === m - 1 &&
    dt.getUTCDate() === d
  );
}

export function parseYYYYMMDDParts(dateStr: string): { year: number; month: number; day: number } | null {
  if (!isValidCalendarDateStr(dateStr)) return null;
  const [year, month, day] = dateStr.trim().split('-').map(Number);
  return { year, month, day };
}

/**
 * Pure UTC calendar-day difference (`toDate - fromDate`) free from local DST or timezone shifts.
 * Safe for Asia/Dhaka, leap years (Feb 28/29), and month/year rollovers.
 */
export function calendarDayDiff(fromDate: string, toDate: string): number {
  const from = parseYYYYMMDDParts(fromDate);
  const to = parseYYYYMMDDParts(toDate);
  if (!from || !to) return 0;
  const msFrom = Date.UTC(from.year, from.month - 1, from.day);
  const msTo = Date.UTC(to.year, to.month - 1, to.day);
  return Math.round((msTo - msFrom) / 86400000);
}

export function addDaysYYYYMMDD(dateStr: string, offsetDays: number): string {
  const parts = parseYYYYMMDDParts(dateStr);
  if (!parts) return dateStr;
  const dt = new Date(Date.UTC(parts.year, parts.month - 1, parts.day + offsetDays));
  const y = dt.getUTCFullYear();
  const m = String(dt.getUTCMonth() + 1).padStart(2, '0');
  const d = String(dt.getUTCDate()).padStart(2, '0');
  return `${y}-${m}-${d}`;
}

export function getWeekdayFromYYYYMMDD(dateStr: string): WeekdayNumber | null {
  const parts = parseYYYYMMDDParts(dateStr);
  if (!parts) return null;
  const dt = new Date(Date.UTC(parts.year, parts.month - 1, parts.day));
  return dt.getUTCDay() as WeekdayNumber;
}

export function getDayOfMonthFromYYYYMMDD(dateStr: string): number | null {
  const parts = parseYYYYMMDDParts(dateStr);
  return parts ? parts.day : null;
}

export function normalizeRecurrenceType(raw?: unknown): RecurrenceType {
  if (typeof raw === 'string' && VALID_RECURRENCE_SET.has(raw)) {
    return raw as RecurrenceType;
  }
  return 'flexible';
}

export function sanitizeRecurrenceConfig(type: RecurrenceType, raw?: unknown): RecurrenceConfig {
  const src = raw && typeof raw === 'object' ? (raw as Record<string, unknown>) : {};
  const out: RecurrenceConfig = {};

  if (typeof src.startDate === 'string' && isValidCalendarDateStr(src.startDate)) {
    out.startDate = src.startDate.trim();
  }
  if (typeof src.endDate === 'string' && isValidCalendarDateStr(src.endDate)) {
    out.endDate = src.endDate.trim();
  }

  if (typeof src.intervalDays === 'number' && Number.isFinite(src.intervalDays)) {
    out.intervalDays = Math.min(365, Math.max(1, Math.round(src.intervalDays)));
  } else if (type === 'alternate_days') {
    out.intervalDays = 2;
  } else if (type === 'custom_interval') {
    out.intervalDays = 3;
  }

  if (Array.isArray(src.weekdays)) {
    const cleanDays = Array.from(
      new Set(
        src.weekdays
          .map((d) => Number(d))
          .filter((d) => Number.isInteger(d) && d >= 0 && d <= 6)
      )
    )
      .sort((a, b) => a - b)
      .slice(0, 7) as WeekdayNumber[];
    if (cleanDays.length > 0) {
      out.weekdays = cleanDays;
    }
  }

  if (typeof src.sessionsPerWeek === 'number' && Number.isFinite(src.sessionsPerWeek)) {
    out.sessionsPerWeek = Math.min(7, Math.max(1, Math.round(src.sessionsPerWeek)));
  } else if (type === 'weekly_frequency') {
    out.sessionsPerWeek = 3;
  }

  if (Array.isArray(src.specificDates)) {
    const dates = Array.from(
      new Set(
        src.specificDates
          .filter((d): d is string => typeof d === 'string' && isValidCalendarDateStr(d.trim()))
          .map((d) => d.trim())
      )
    )
      .sort()
      .slice(0, 62);
    if (dates.length > 0) {
      out.specificDates = dates;
    }
  }

  if (Array.isArray(src.excludedDates)) {
    const excluded = Array.from(
      new Set(
        src.excludedDates
          .filter((d): d is string => typeof d === 'string' && isValidCalendarDateStr(d.trim()))
          .map((d) => d.trim())
      )
    )
      .sort()
      .slice(0, 62);
    if (excluded.length > 0) {
      out.excludedDates = excluded;
    }
  }

  if (src.customRule && typeof src.customRule === 'object') {
    const rule = src.customRule as Record<string, unknown>;
    const cleanRule: CustomRecurrenceRule = {};
    if (
      rule.kind === 'monthly_dates' ||
      rule.kind === 'nth_weekday_of_month' ||
      rule.kind === 'rrule_like'
    ) {
      cleanRule.kind = rule.kind;
    }
    if (Array.isArray(rule.daysOfMonth)) {
      const doms = Array.from(
        new Set(
          rule.daysOfMonth
            .map((d) => Number(d))
            .filter((d) => Number.isInteger(d) && d >= 1 && d <= 31)
        )
      )
        .sort((a, b) => a - b)
        .slice(0, 31);
      if (doms.length > 0) cleanRule.daysOfMonth = doms;
    }
    if (
      typeof rule.weekday === 'number' &&
      Number.isInteger(rule.weekday) &&
      rule.weekday >= 0 &&
      rule.weekday <= 6
    ) {
      cleanRule.weekday = rule.weekday as WeekdayNumber;
    }
    if (
      typeof rule.nth === 'number' &&
      Number.isInteger(rule.nth) &&
      ((rule.nth >= 1 && rule.nth <= 5) || rule.nth === -1)
    ) {
      cleanRule.nth = rule.nth;
    }
    if (typeof rule.expression === 'string' && rule.expression.trim()) {
      cleanRule.expression = rule.expression.trim().slice(0, 200);
    }
    if (Object.keys(cleanRule).length > 0) {
      out.customRule = cleanRule;
    }
  }

  return out;
}

export interface RecurrenceValidationResult {
  valid: boolean;
  errors: string[];
  warnings: string[];
}

export function validateRecurrenceConfig(
  type: RecurrenceType,
  config?: RecurrenceConfig,
  bounds?: { startDate?: string; endDate?: string }
): RecurrenceValidationResult {
  const errors: string[] = [];
  const warnings: string[] = [];
  const cfg = config ?? {};
  const startDate = bounds?.startDate || cfg.startDate;
  const endDate = bounds?.endDate || cfg.endDate;

  if (startDate && !isValidCalendarDateStr(startDate)) {
    errors.push('Start date must be a valid YYYY-MM-DD calendar date.');
  }
  if (endDate && !isValidCalendarDateStr(endDate)) {
    errors.push('End date must be a valid YYYY-MM-DD calendar date.');
  }
  if (startDate && endDate && isValidCalendarDateStr(startDate) && isValidCalendarDateStr(endDate) && endDate < startDate) {
    errors.push(`End date (${endDate}) cannot be earlier than start date (${startDate}).`);
  }

  if (type === 'alternate_days') {
    if (!startDate) {
      warnings.push('Alternate days uses today or anchor startDate when computing 2-day cadence.');
    }
  }

  if (type === 'selected_weekdays') {
    if (!cfg.weekdays || cfg.weekdays.length === 0) {
      errors.push('Selected weekdays recurrence requires at least one weekday (Sun–Sat).');
    }
  }

  if (type === 'weekly_frequency') {
    const count = cfg.sessionsPerWeek ?? 0;
    if (!Number.isInteger(count) || count < 1 || count > 7) {
      errors.push('Weekly frequency requires between 1 and 7 sessions per week.');
    }
    if (cfg.weekdays && cfg.weekdays.length > 0 && cfg.weekdays.length < count) {
      warnings.push(
        `Preferred weekdays (${cfg.weekdays.length}) is fewer than ${count} sessions/week; other open weekdays will be used.`
      );
    }
  }

  if (type === 'custom_interval') {
    const interval = cfg.intervalDays ?? 0;
    if (!Number.isInteger(interval) || interval < 1 || interval > 365) {
      errors.push('Custom interval requires an integer intervalDays between 1 and 365.');
    }
    if (!startDate) {
      warnings.push('Custom interval should include a start date so day offsets remain deterministic.');
    }
  }

  if (type === 'specific_dates') {
    if (!cfg.specificDates || cfg.specificDates.length === 0) {
      errors.push('Specific dates recurrence requires at least one valid YYYY-MM-DD date.');
    } else if (cfg.specificDates.some((d) => !isValidCalendarDateStr(d))) {
      errors.push('All specific dates must be valid YYYY-MM-DD calendar dates.');
    }
  }

  if (type === 'custom_rule') {
    const rule = cfg.customRule;
    if (!rule) {
      errors.push('Custom rule requires rule parameters (monthly dates, nth weekday, or RRULE expression).');
    } else if (rule.kind === 'monthly_dates') {
      if (!rule.daysOfMonth || rule.daysOfMonth.length === 0) {
        errors.push('Monthly dates custom rule requires at least one day of month (1–31).');
      }
    } else if (rule.kind === 'nth_weekday_of_month') {
      if (rule.weekday === undefined || rule.nth === undefined) {
        errors.push('Nth weekday custom rule requires both weekday (0–6) and nth occurrence (1–5 or -1).');
      }
    } else if (rule.kind === 'rrule_like') {
      if (!rule.expression?.trim()) {
        errors.push('RRULE-like custom rule requires a valid rule expression.');
      }
    } else if (!rule.daysOfMonth?.length && !rule.expression?.trim() && rule.weekday === undefined) {
      errors.push('Custom rule cannot be empty.');
    }
  }

  return {
    valid: errors.length === 0,
    errors,
    warnings,
  };
}

export function isSubcategoryActiveOnDate(
  sub: Pick<SubcategoryEntity, 'status' | 'startDate' | 'endDate'>,
  dayDate: string
): {
  active: boolean;
  reasonCode?:
    | 'SUBCATEGORY_INACTIVE'
    | 'CATEGORY_OR_SUBCATEGORY_ARCHIVED'
    | 'SUBCATEGORY_END_DATE_REACHED';
  reason?: string;
} {
  if (sub.status === 'archived') {
    return {
      active: false,
      reasonCode: 'CATEGORY_OR_SUBCATEGORY_ARCHIVED',
      reason: 'Subcategory is archived and excluded from future scheduling.',
    };
  }
  if (sub.status === 'inactive') {
    return {
      active: false,
      reasonCode: 'SUBCATEGORY_INACTIVE',
      reason: 'Subcategory is marked inactive and paused from automatic scheduling.',
    };
  }
  if (sub.startDate && isValidCalendarDateStr(sub.startDate) && dayDate < sub.startDate) {
    return {
      active: false,
      reasonCode: 'SUBCATEGORY_INACTIVE',
      reason: `Subcategory starts on ${sub.startDate} (not yet active on ${dayDate}).`,
    };
  }
  if (sub.endDate && isValidCalendarDateStr(sub.endDate) && dayDate > sub.endDate) {
    return {
      active: false,
      reasonCode: 'SUBCATEGORY_END_DATE_REACHED',
      reason: `Subcategory ended on ${sub.endDate} (past end date on ${dayDate}).`,
    };
  }
  return { active: true };
}

function parseRRuleLikeMatch(expression: string, dayDate: string): boolean | null {
  const upper = expression.toUpperCase();
  const parts = parseYYYYMMDDParts(dayDate);
  const dow = getWeekdayFromYYYYMMDD(dayDate);
  if (!parts || dow === null) return false;

  const domMatch = upper.match(/BYMONTHDAY=([0-9,-]+)/);
  if (domMatch) {
    const allowedDoms = domMatch[1]
      .split(',')
      .map((s) => Number(s.trim()))
      .filter((n) => Number.isInteger(n));
    const daysInMonth = new Date(Date.UTC(parts.year, parts.month, 0)).getUTCDate();
    return allowedDoms.some((target) => (target === -1 ? parts.day === daysInMonth : parts.day === target));
  }

  const byDayMatch = upper.match(/BYDAY=([A-Z,]+)/);
  if (byDayMatch) {
    const codeMap: Record<string, WeekdayNumber> = {
      SU: 0,
      MO: 1,
      TU: 2,
      WE: 3,
      TH: 4,
      FR: 5,
      SA: 6,
    };
    const tokens = byDayMatch[1].split(',').map((s) => s.trim());
    return tokens.some((tok) => codeMap[tok] === dow);
  }

  return null;
}

function matchesNthWeekdayOfMonth(dayDate: string, weekday: WeekdayNumber, nth: number): boolean {
  const parts = parseYYYYMMDDParts(dayDate);
  const dow = getWeekdayFromYYYYMMDD(dayDate);
  if (!parts || dow === null || dow !== weekday) return false;

  if (nth === -1) {
    const daysInMonth = new Date(Date.UTC(parts.year, parts.month, 0)).getUTCDate();
    return parts.day + 7 > daysInMonth;
  }
  const occurrenceIndex = Math.floor((parts.day - 1) / 7) + 1;
  return occurrenceIndex === nth;
}

export function doesDateMatchRecurrence(params: {
  recurrenceType: RecurrenceType;
  recurrenceConfig?: RecurrenceConfig;
  dayDate: string;
  anchorDate?: string;
  endDate?: string;
}): {
  matches: boolean;
  reason: string;
  reasonCode?:
    | 'RECURRENCE_DATE_MISMATCH'
    | 'SUBCATEGORY_END_DATE_REACHED'
    | 'INVALID_RECURRENCE_CONFIGURATION';
} {
  if (!isValidCalendarDateStr(params.dayDate)) {
    return {
      matches: false,
      reason: `Invalid target date "${params.dayDate}".`,
      reasonCode: 'INVALID_RECURRENCE_CONFIGURATION',
    };
  }

  const cfg = params.recurrenceConfig ?? {};
  const effectiveStart = params.anchorDate || cfg.startDate;
  const effectiveEnd = params.endDate || cfg.endDate;

  const validation = validateRecurrenceConfig(params.recurrenceType, cfg, {
    startDate: effectiveStart,
    endDate: effectiveEnd,
  });
  if (!validation.valid) {
    return {
      matches: false,
      reason: validation.errors[0] || 'Invalid recurrence configuration.',
      reasonCode: 'INVALID_RECURRENCE_CONFIGURATION',
    };
  }

  if (effectiveStart && params.dayDate < effectiveStart) {
    return {
      matches: false,
      reason: `${params.dayDate} is before recurrence start date (${effectiveStart}).`,
      reasonCode: 'RECURRENCE_DATE_MISMATCH',
    };
  }

  if (effectiveEnd && params.dayDate > effectiveEnd) {
    return {
      matches: false,
      reason: `${params.dayDate} is past end date (${effectiveEnd}).`,
      reasonCode: 'SUBCATEGORY_END_DATE_REACHED',
    };
  }

  if (cfg.excludedDates?.includes(params.dayDate)) {
    return {
      matches: false,
      reason: `${params.dayDate} is explicitly excluded from this recurrence.`,
      reasonCode: 'RECURRENCE_DATE_MISMATCH',
    };
  }

  const dom = getDayOfMonthFromYYYYMMDD(params.dayDate);
  const dow = getWeekdayFromYYYYMMDD(params.dayDate);
  if (dom === null || dow === null) {
    return {
      matches: false,
      reason: 'Could not parse calendar date.',
      reasonCode: 'INVALID_RECURRENCE_CONFIGURATION',
    };
  }

  switch (params.recurrenceType) {
    case 'daily':
      return { matches: true, reason: `Matches Daily schedule on ${params.dayDate}.` };

    case 'alternate_days': {
      const anchor = effectiveStart || params.dayDate;
      const diff = calendarDayDiff(anchor, params.dayDate);
      const matches = diff >= 0 && diff % 2 === 0;
      return {
        matches,
        reason: matches
          ? `Matches Alternate Days cadence (every 2 days from ${anchor}).`
          : `${params.dayDate} is an off-day for Alternate Days anchored on ${anchor}.`,
        ...(matches ? {} : { reasonCode: 'RECURRENCE_DATE_MISMATCH' as const }),
      };
    }

    case 'odd_dates': {
      const matches = dom % 2 === 1;
      return {
        matches,
        reason: matches
          ? `Day ${dom} is an odd calendar date.`
          : `Day ${dom} is even (odd-dates rule skips ${params.dayDate}).`,
        ...(matches ? {} : { reasonCode: 'RECURRENCE_DATE_MISMATCH' as const }),
      };
    }

    case 'even_dates': {
      const matches = dom % 2 === 0;
      return {
        matches,
        reason: matches
          ? `Day ${dom} is an even calendar date.`
          : `Day ${dom} is odd (even-dates rule skips ${params.dayDate}).`,
        ...(matches ? {} : { reasonCode: 'RECURRENCE_DATE_MISMATCH' as const }),
      };
    }

    case 'selected_weekdays': {
      const allowed = cfg.weekdays ?? [];
      const matches = allowed.includes(dow);
      return {
        matches,
        reason: matches
          ? `${WEEKDAY_NAMES[dow]} is in selected weekdays (${allowed.map((d) => WEEKDAY_NAMES[d]).join(', ')}).`
          : `${WEEKDAY_NAMES[dow]} is outside selected weekdays (${allowed.map((d) => WEEKDAY_NAMES[d]).join(', ')}).`,
        ...(matches ? {} : { reasonCode: 'RECURRENCE_DATE_MISMATCH' as const }),
      };
    }

    case 'weekly_frequency': {
      // Any non-excluded day inside the week is eligible; weekly quota limits total count
      const preferred = cfg.weekdays ?? [];
      if (preferred.length > 0 && preferred.includes(dow)) {
        return {
          matches: true,
          reason: `${WEEKDAY_NAMES[dow]} matches preferred weekly-frequency slot (${cfg.sessionsPerWeek ?? 3}x/week).`,
        };
      }
      return {
        matches: true,
        reason: `Eligible day for ${cfg.sessionsPerWeek ?? 3}x/week flexible weekly frequency.`,
      };
    }

    case 'custom_interval': {
      const interval = Math.max(1, cfg.intervalDays ?? 2);
      const anchor = effectiveStart || params.dayDate;
      const diff = calendarDayDiff(anchor, params.dayDate);
      const matches = diff >= 0 && diff % interval === 0;
      return {
        matches,
        reason: matches
          ? `Matches every ${interval} days cadence anchored on ${anchor}.`
          : `${params.dayDate} is off-cadence (every ${interval} days from ${anchor}).`,
        ...(matches ? {} : { reasonCode: 'RECURRENCE_DATE_MISMATCH' as const }),
      };
    }

    case 'specific_dates': {
      const allowed = cfg.specificDates ?? [];
      const matches = allowed.includes(params.dayDate);
      return {
        matches,
        reason: matches
          ? `${params.dayDate} matches specific scheduled date.`
          : `${params.dayDate} is not in specific dates list.`,
        ...(matches ? {} : { reasonCode: 'RECURRENCE_DATE_MISMATCH' as const }),
      };
    }

    case 'flexible':
      return { matches: true, reason: `Flexible cadence allows scheduling on ${params.dayDate}.` };

    case 'custom_rule': {
      const rule = cfg.customRule;
      if (!rule) {
        return {
          matches: false,
          reason: 'Custom recurrence rule is missing.',
          reasonCode: 'INVALID_RECURRENCE_CONFIGURATION',
        };
      }
      if (rule.kind === 'monthly_dates' && rule.daysOfMonth?.length) {
        const matches = rule.daysOfMonth.includes(dom);
        return {
          matches,
          reason: matches
            ? `Day ${dom} matches custom monthly dates (${rule.daysOfMonth.join(', ')}).`
            : `Day ${dom} does not match monthly dates (${rule.daysOfMonth.join(', ')}).`,
          ...(matches ? {} : { reasonCode: 'RECURRENCE_DATE_MISMATCH' as const }),
        };
      }
      if (rule.kind === 'nth_weekday_of_month' && rule.weekday !== undefined && rule.nth !== undefined) {
        const matches = matchesNthWeekdayOfMonth(params.dayDate, rule.weekday, rule.nth);
        return {
          matches,
          reason: matches
            ? `Matches ${rule.nth === -1 ? 'last' : `${rule.nth}th`} ${WEEKDAY_NAMES[rule.weekday]} of the month.`
            : `${params.dayDate} is not the ${rule.nth === -1 ? 'last' : `${rule.nth}th`} ${WEEKDAY_NAMES[rule.weekday]} of the month.`,
          ...(matches ? {} : { reasonCode: 'RECURRENCE_DATE_MISMATCH' as const }),
        };
      }
      if (rule.expression) {
        const parsed = parseRRuleLikeMatch(rule.expression, params.dayDate);
        if (parsed !== null) {
          return {
            matches: parsed,
            reason: parsed
              ? `Matches custom rule (${rule.expression}).`
              : `${params.dayDate} does not match custom rule (${rule.expression}).`,
            ...(parsed ? {} : { reasonCode: 'RECURRENCE_DATE_MISMATCH' as const }),
          };
        }
      }
      return {
        matches: false,
        reason: 'Unsupported or incomplete custom recurrence rule.',
        reasonCode: 'INVALID_RECURRENCE_CONFIGURATION',
      };
    }
  }
}

export interface DateEligibilityResult {
  eligible: boolean;
  reasonCode?: ConflictReasonCode;
  reason?: string;
}

/**
 * Single authoritative date-eligibility check shared by Manual/Smart Distribution,
 * Weekly Optimizer placement/smoothing, and conflict diagnostics.
 * Ensures diagnostics and scheduling NEVER disagree on eligible dates.
 */
export function evaluateDateEligibilityForScheduling(params: {
  dayDate: string;
  effectivePrefs: SchedulingPreferences;
  subcategory?: SubcategoryEntity;
  environmentArchived?: boolean;
  effectiveDueDate?: string;
  todayDate?: string;
}): DateEligibilityResult {
  const {
    dayDate,
    effectivePrefs,
    subcategory,
    environmentArchived,
    effectiveDueDate,
    todayDate,
  } = params;

  if (!isValidCalendarDateStr(dayDate)) {
    return {
      eligible: false,
      reasonCode: 'INVALID_RECURRENCE_CONFIGURATION',
      reason: `Invalid target date "${dayDate}".`,
    };
  }

  if (environmentArchived) {
    return {
      eligible: false,
      reasonCode: 'CATEGORY_OR_SUBCATEGORY_ARCHIVED',
      reason: 'Category is archived and excluded from automatic scheduling.',
    };
  }

  if (subcategory) {
    const activeRes = isSubcategoryActiveOnDate(subcategory, dayDate);
    if (!activeRes.active) {
      return {
        eligible: false,
        reasonCode: activeRes.reasonCode ?? 'SUBCATEGORY_INACTIVE',
        reason: activeRes.reason,
      };
    }

    const recMatch = doesDateMatchRecurrence({
      recurrenceType: subcategory.recurrenceType,
      recurrenceConfig: subcategory.recurrenceConfig,
      dayDate,
      anchorDate:
        subcategory.startDate || subcategory.recurrenceConfig?.startDate || todayDate,
      endDate: subcategory.endDate || subcategory.recurrenceConfig?.endDate,
    });
    if (!recMatch.matches) {
      return {
        eligible: false,
        reasonCode: recMatch.reasonCode ?? 'RECURRENCE_DATE_MISMATCH',
        reason: recMatch.reason,
      };
    }
  }

  if (effectiveDueDate && isValidCalendarDateStr(effectiveDueDate) && dayDate > effectiveDueDate) {
    return {
      eligible: false,
      reasonCode: 'DEADLINE_WINDOW_EXHAUSTED',
      reason: `${dayDate} is past deadline (${effectiveDueDate}).`,
    };
  }

  const weekday = getWeekdayFromYYYYMMDD(dayDate);
  if (weekday !== null && effectivePrefs.excludedDays?.includes(weekday)) {
    return {
      eligible: false,
      reasonCode: 'NO_ELIGIBLE_RECURRENCE_DATE',
      reason: `${WEEKDAY_NAMES[weekday]} (${dayDate}) is excluded by target preferences.`,
    };
  }

  const enforceSelectedDays =
    effectivePrefs.workFrequency === 'selected_days' ||
    (!effectivePrefs.workFrequency && Boolean(effectivePrefs.selectedDays?.length));
  if (
    enforceSelectedDays &&
    effectivePrefs.selectedDays?.length &&
    weekday !== null &&
    !effectivePrefs.selectedDays.includes(weekday)
  ) {
    return {
      eligible: false,
      reasonCode: 'NO_ELIGIBLE_RECURRENCE_DATE',
      reason: `${WEEKDAY_NAMES[weekday]} (${dayDate}) is outside selected weekdays.`,
    };
  }

  const enforceSpecificDates =
    effectivePrefs.workFrequency === 'specific_dates' ||
    (!effectivePrefs.workFrequency && Boolean(effectivePrefs.specificDates?.length));
  if (
    enforceSpecificDates &&
    effectivePrefs.specificDates?.length &&
    !effectivePrefs.specificDates.includes(dayDate)
  ) {
    return {
      eligible: false,
      reasonCode: 'NO_ELIGIBLE_RECURRENCE_DATE',
      reason: `${dayDate} is outside configured specific dates.`,
    };
  }

  return { eligible: true };
}

export function getEligibleDatesForHorizon(params: {
  datesToPlan: string[];
  effectivePrefs: SchedulingPreferences;
  subcategory?: SubcategoryEntity;
  environmentArchived?: boolean;
  effectiveDueDate?: string;
  todayDate?: string;
}): {
  eligibleDates: string[];
  rejectionReasons: Array<{ dayDate: string; reasonCode: ConflictReasonCode; reason: string }>;
  primaryRejectionCode?: ConflictReasonCode;
  primaryRejectionReason?: string;
} {
  const eligibleDates: string[] = [];
  const rejectionReasons: Array<{ dayDate: string; reasonCode: ConflictReasonCode; reason: string }> = [];
  for (const dayDate of params.datesToPlan) {
    const res = evaluateDateEligibilityForScheduling({
      dayDate,
      effectivePrefs: params.effectivePrefs,
      subcategory: params.subcategory,
      environmentArchived: params.environmentArchived,
      effectiveDueDate: params.effectiveDueDate,
      todayDate: params.todayDate,
    });
    if (res.eligible) {
      eligibleDates.push(dayDate);
    } else if (res.reasonCode) {
      rejectionReasons.push({
        dayDate,
        reasonCode: res.reasonCode,
        reason: res.reason || 'Ineligible date.',
      });
    }
  }
  const primaryRejectionCode =
    rejectionReasons[0]?.reasonCode ??
    (params.datesToPlan.length === 0 ? 'NO_ELIGIBLE_RECURRENCE_DATE' : undefined);
  const primaryRejectionReason = rejectionReasons[0]?.reason;
  return {
    eligibleDates,
    rejectionReasons,
    primaryRejectionCode,
    primaryRejectionReason,
  };
}

export function evaluateWeeklyFrequencyAllocation(params: {
  datesInWeek: string[];
  sessionsPerWeek: number;
  preferredWeekdays?: number[];
  existingScheduledDates?: string[];
}): {
  targetSessions: number;
  scheduledCount: number;
  remainingNeeded: number;
  candidateDates: string[];
} {
  const targetSessions = Math.min(7, Math.max(1, Math.round(params.sessionsPerWeek || 1)));
  const weekSet = new Set(params.datesInWeek);
  // Count logical scheduled sessions within the week (NOT unique dates, so multiple sessions on one day count properly)
  const existingCounts = new Map<string, number>();
  let scheduledCount = 0;
  for (const d of params.existingScheduledDates ?? []) {
    if (weekSet.has(d)) {
      scheduledCount += 1;
      existingCounts.set(d, (existingCounts.get(d) ?? 0) + 1);
    }
  }
  const remainingNeeded = Math.max(0, targetSessions - scheduledCount);
  const prefSet = new Set(params.preferredWeekdays ?? []);

  const openDates = params.datesInWeek.filter((d) => !existingCounts.has(d));
  const preferredOpen = openDates.filter((d) => {
    const dow = getWeekdayFromYYYYMMDD(d);
    return dow !== null && prefSet.has(dow);
  });
  const otherOpen = openDates.filter((d) => !preferredOpen.includes(d));
  const orderedDistinct = [...preferredOpen, ...otherOpen];

  // If fewer distinct open dates remain than needed sessions, allow additional eligible dates in week
  const candidateDates: string[] = [...orderedDistinct];
  if (candidateDates.length < remainingNeeded && params.datesInWeek.length > 0) {
    const prefAll = params.datesInWeek.filter((d) => {
      const dow = getWeekdayFromYYYYMMDD(d);
      return dow !== null && prefSet.has(dow);
    });
    const nonPrefAll = params.datesInWeek.filter((d) => !prefAll.includes(d));
    const orderedAll = [...prefAll, ...nonPrefAll];
    for (const d of orderedAll) {
      if (candidateDates.length >= remainingNeeded) break;
      if (!candidateDates.includes(d)) candidateDates.push(d);
    }
  }

  return {
    targetSessions,
    scheduledCount,
    remainingNeeded,
    candidateDates: candidateDates.slice(0, remainingNeeded),
  };
}

export function getNextMatchingDates(params: {
  recurrenceType: RecurrenceType;
  recurrenceConfig?: RecurrenceConfig;
  fromDate: string;
  count?: number;
  maxSearchDays?: number;
  endDate?: string;
}): string[] {
  const limit = Math.min(31, Math.max(1, params.count ?? 5));
  const maxDays = Math.min(365, Math.max(7, params.maxSearchDays ?? 90));
  const found: string[] = [];

  for (let offset = 0; offset < maxDays && found.length < limit; offset++) {
    const candidate = addDaysYYYYMMDD(params.fromDate, offset);
    if (params.endDate && candidate > params.endDate) break;
    const res = doesDateMatchRecurrence({
      recurrenceType: params.recurrenceType,
      recurrenceConfig: params.recurrenceConfig,
      dayDate: candidate,
      anchorDate: params.recurrenceConfig?.startDate || params.fromDate,
      endDate: params.endDate || params.recurrenceConfig?.endDate,
    });
    if (res.matches) {
      found.push(candidate);
    }
  }
  return found;
}

export function formatRecurrenceSummary(
  type: RecurrenceType,
  config?: RecurrenceConfig,
  bounds?: { startDate?: string; endDate?: string }
): string {
  const cfg = config ?? {};
  const start = bounds?.startDate || cfg.startDate;
  const end = bounds?.endDate || cfg.endDate;
  const boundSuffix =
    start && end
      ? ` · ${start} to ${end}`
      : start
      ? ` · from ${start}`
      : end
      ? ` · until ${end}`
      : '';

  switch (type) {
    case 'daily':
      return `Every day${boundSuffix}`;
    case 'alternate_days':
      return `Alternate days (every 2 days${start ? ` from ${start}` : ''})${end ? ` until ${end}` : ''}`;
    case 'odd_dates':
      return `Odd calendar dates (1, 3, 5, ...)${boundSuffix}`;
    case 'even_dates':
      return `Even calendar dates (2, 4, 6, ...)${boundSuffix}`;
    case 'selected_weekdays': {
      const days = (cfg.weekdays ?? []).map((d) => WEEKDAY_NAMES[d]).join(', ');
      return days ? `Every ${days}${boundSuffix}` : `Selected weekdays (none chosen)${boundSuffix}`;
    }
    case 'weekly_frequency': {
      const n = cfg.sessionsPerWeek ?? 3;
      const pref = cfg.weekdays?.length
        ? ` (prefers ${cfg.weekdays.map((d) => WEEKDAY_NAMES[d]).join(', ')})`
        : '';
      return `${n}x per week${pref}${boundSuffix}`;
    }
    case 'custom_interval':
      return `Every ${cfg.intervalDays ?? 2} days${start ? ` from ${start}` : ''}${end ? ` until ${end}` : ''}`;
    case 'specific_dates': {
      const list = cfg.specificDates ?? [];
      if (list.length === 0) return `Specific dates (none selected)${boundSuffix}`;
      const preview = list.slice(0, 3).join(', ');
      return `${list.length} specific date${list.length === 1 ? '' : 's'} (${preview}${list.length > 3 ? '...' : ''})`;
    }
    case 'flexible':
      return `Flexible by priority & capacity${boundSuffix}`;
    case 'custom_rule': {
      const r = cfg.customRule;
      if (r?.kind === 'monthly_dates' && r.daysOfMonth?.length) {
        return `Monthly on day(s) ${r.daysOfMonth.join(', ')}${boundSuffix}`;
      }
      if (r?.kind === 'nth_weekday_of_month' && r.weekday !== undefined && r.nth !== undefined) {
        return `${r.nth === -1 ? 'Last' : `${r.nth}th`} ${WEEKDAY_NAMES[r.weekday]} monthly${boundSuffix}`;
      }
      if (r?.expression) {
        return `Custom rule: ${r.expression}${boundSuffix}`;
      }
      return `Custom recurrence rule${boundSuffix}`;
    }
  }
}

export function mapRecurrenceTypeToWorkFrequency(type: RecurrenceType): WorkFrequency {
  switch (type) {
    case 'daily':
      return 'daily';
    case 'selected_weekdays':
      return 'selected_days';
    case 'specific_dates':
      return 'specific_dates';
    default:
      return 'flexible';
  }
}

export function mergeRecurrenceWithPreferences(
  prefs: SchedulingPreferences | undefined,
  sub: Pick<
    SubcategoryEntity,
    'recurrenceType' | 'recurrenceConfig' | 'startDate' | 'endDate' | 'schedulingPreferences' | 'customInstructions'
  >
): SchedulingPreferences {
  const base: SchedulingPreferences = {
    ...(sub.schedulingPreferences ?? {}),
    ...(prefs ?? {}),
  };

  if (!base.workFrequency) {
    base.workFrequency = mapRecurrenceTypeToWorkFrequency(sub.recurrenceType);
  }
  if (sub.recurrenceType === 'daily' && base.mustHappenDaily === undefined) {
    base.mustHappenDaily = true;
  }
  if (
    sub.recurrenceType === 'selected_weekdays' &&
    (!base.selectedDays || base.selectedDays.length === 0) &&
    sub.recurrenceConfig?.weekdays?.length
  ) {
    base.selectedDays = [...sub.recurrenceConfig.weekdays];
  }
  if (
    sub.recurrenceType === 'specific_dates' &&
    (!base.specificDates || base.specificDates.length === 0) &&
    sub.recurrenceConfig?.specificDates?.length
  ) {
    base.specificDates = [...sub.recurrenceConfig.specificDates];
  }
  const effectiveEnd = base.deadlineDate || sub.endDate || sub.recurrenceConfig?.endDate;
  if (effectiveEnd && !base.deadlineDate) {
    base.deadlineDate = effectiveEnd;
  }
  if (sub.customInstructions && !base.customInstructions) {
    base.customInstructions = sub.customInstructions;
  }
  return base;
}
