import type {
  AvailabilityMode,
  CapacityMode,
  RecurringWeekdayAvailability,
} from '../../shared/capacityEngine.ts';
import {
  type BlockedTimeWindow,
  type ClassRoutine,
  type ClassScheduleException,
  type EffectiveClassSession,
  type WeekdayNumber,
} from '../../shared/classRoutine.ts';
import type { EnvironmentCategory } from '../../shared/environments.ts';
import type { SubcategoryEntity } from '../../shared/recurrenceEngine.ts';
import type { SleepOverride, SleepScheduleDay } from '../../shared/sleepSchedule.ts';
import type { PerformanceProfile } from '../../shared/adaptiveLearning.ts';
import type {
  SchedulingConflictDiagnostic,
  SchedulingPreferences,
  TaskScheduleExplanation,
} from '../../shared/schedulingPreferences.ts';
import {
  type ContextBlockGroup,
  type DailyCapacityBreakdown,
  type ExistingScheduledTask,
  type ExternalBusyBlock,
  type ProposedTaskInput,
  type RebalanceSummary,
  type ScheduledBreakBlock,
  type ScheduledTaskOutput,
  type ScheduleValidationReport,
  type TargetDeadlineContext,
  type UnscheduledTaskItem,
  type WeeklyBalanceSummary,
  optimizeWeeklyWorkload,
} from './weeklyOptimizer.ts';

export type {
  AvailabilityMode,
  BlockedTimeWindow,
  ClassRoutine,
  ClassScheduleException,
  ContextBlockGroup,
  DailyCapacityBreakdown,
  EffectiveClassSession,
  ExistingScheduledTask,
  ExternalBusyBlock,
  ProposedTaskInput,
  RebalanceSummary,
  RecurringWeekdayAvailability,
  ScheduledBreakBlock,
  ScheduledTaskOutput,
  ScheduleValidationReport,
  SchedulingConflictDiagnostic,
  SchedulingPreferences,
  TargetDeadlineContext,
  TaskScheduleExplanation,
  UnscheduledTaskItem,
  WeeklyBalanceSummary,
};

export { optimizeWeeklyWorkload };

export function validateAndResolveSchedule(params: {
  proposedTasks: ProposedTaskInput[];
  datesToPlan: string[];
  todayDate: string;
  monthKey: string;
  daysLeftInMonth: number;
  availableMinutes: number;
  weekendMinutes?: number;
  availabilityMode?: CapacityMode;
  dailyAvailabilityOverrides?: Record<string, number>;
  recurringWeeklyAvailability?: Partial<Record<WeekdayNumber, RecurringWeekdayAvailability>>;
  dailyEnergyOverrides?: Record<string, 'low' | 'balanced' | 'high'>;
  energyLevel?: 'low' | 'balanced' | 'high';
  recoveryBufferMinutes?: number;
  mode?: 'plan' | 'rebalance';
  includePendingTasks?: boolean;
  splitLongTasks?: boolean;
  maxSessionMinutes?: number;
  targets: TargetDeadlineContext[];
  existingTasks: ExistingScheduledTask[];
  externalBusyBlocks: ExternalBusyBlock[];
  classSessions?: EffectiveClassSession[];
  classRoutines?: ClassRoutine[];
  classExceptions?: ClassScheduleException[];
  blockedWindows?: BlockedTimeWindow[];
  sleepSchedules?: SleepScheduleDay[];
  sleepOverrides?: SleepOverride[];
  environmentCategories?: EnvironmentCategory[];
  subcategories?: SubcategoryEntity[];
  performanceProfile?: PerformanceProfile | null;
}): {
  tasks: ScheduledTaskOutput[];
  unscheduledTasks: UnscheduledTaskItem[];
  weeklySummary: WeeklyBalanceSummary;
  validationReport: ScheduleValidationReport;
  rebalanceSummary: RebalanceSummary;
  conflictDiagnostics: SchedulingConflictDiagnostic[];
} {
  return optimizeWeeklyWorkload(params);
}
