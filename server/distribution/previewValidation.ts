import { z } from 'zod';
import { isValidIsoDateStr } from '../../shared/capacityEngine.ts';

const ISO_DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
const MONTH_KEY_RE = /^\d{4}-(0[1-9]|1[0-2])$/;
const HHMM_RE = /^([01]\d|2[0-3]):[0-5]\d$/;
const HHMM_OR_24_RE = /^(([01]\d|2[0-3]):[0-5]\d|24:00)$/;
const FIRESTORE_ID_RE = /^[a-zA-Z0-9_-]+$/;

export const isoDateSchema = z
  .string()
  .trim()
  .regex(ISO_DATE_RE, 'Date must use YYYY-MM-DD format.')
  .refine((value) => isValidIsoDateStr(value), 'Date must be a valid calendar date.');

export const monthKeySchema = z
  .string()
  .trim()
  .regex(MONTH_KEY_RE, 'monthKey must use YYYY-MM format.');

export const hhmmSchema = z
  .string()
  .trim()
  .regex(HHMM_RE, 'Time must use 24-hour HH:MM format.');

export const hhmmOr24Schema = z
  .string()
  .trim()
  .regex(HHMM_OR_24_RE, 'Time must use HH:MM or 24:00 format.');

export const firestoreIdSchema = z
  .string()
  .trim()
  .min(1, 'Identifier cannot be empty.')
  .max(128, 'Identifier exceeds maximum length.')
  .regex(FIRESTORE_ID_RE, 'Identifier contains invalid characters.');

export const targetOrGeneralIdSchema = z.union([z.literal('general'), firestoreIdSchema]);

export const weekdayNumberSchema = z.union([
  z.literal(0),
  z.literal(1),
  z.literal(2),
  z.literal(3),
  z.literal(4),
  z.literal(5),
  z.literal(6),
]);

export const timeZoneSchema = z
  .string()
  .trim()
  .min(1, 'timeZone cannot be empty.')
  .max(100, 'timeZone exceeds maximum length.')
  .refine((tz) => {
    try {
      new Intl.DateTimeFormat('en-US', { timeZone: tz });
      return true;
    } catch {
      return false;
    }
  }, 'timeZone must be a valid IANA time zone identifier.');

export const targetCategorySchema = z.enum([
  'reading',
  'skills',
  'business',
  'civic',
  'personal',
  'health',
]);

export const targetPrioritySchema = z.enum(['critical', 'high', 'medium', 'low']);
export const timeBlockSchema = z.enum(['morning', 'afternoon', 'evening', 'anytime']);
export const energyLevelSchema = z.enum(['low', 'balanced', 'high']);
export const energyRequirementSchema = z.enum([
  'deep_focus',
  'moderate_focus',
  'light',
  'low_energy',
]);
export const difficultyLevelSchema = z.enum(['easy', 'moderate', 'challenging', 'intensive']);
export const taskExecutionStatusSchema = z.enum([
  'pending',
  'in_progress',
  'partially_complete',
  'unscheduled',
  'done',
  'cancelled',
]);
export const preferredTimeOfDaySchema = z.enum(['morning', 'afternoon', 'evening', 'any']);
export const taskFlexibilitySchema = z.enum(['fixed', 'flexible']);
export const availabilityModeSchema = z.enum(['focus_budget', 'raw_window']);
export const aiProviderSchema = z.enum(['gemini', 'anthropic', 'openai']);
export const colorTokenSchema = z.enum([
  'indigo',
  'sky',
  'amber',
  'emerald',
  'violet',
  'rose',
  'teal',
  'lime',
  'slate',
]);

const firestoreTimestampLikeSchema = z.union([
  z.string().max(64),
  z.number().finite(),
  z.strictObject({
    seconds: z.number().finite(),
    nanoseconds: z.number().finite(),
  }),
  z.strictObject({
    _seconds: z.number().finite(),
    _nanoseconds: z.number().finite(),
  }),
]);

export const schedulingPreferencesSchema = z.strictObject({
  workFrequency: z
    .enum(['daily', 'selected_days', 'specific_dates', 'flexible', 'deadline_based'])
    .optional(),
  selectedDays: z.array(weekdayNumberSchema).max(7).optional(),
  specificDates: z.array(isoDateSchema).max(31).optional(),
  completionUrgency: z
    .enum([
      'must_finish_today',
      'must_finish_this_week',
      'must_finish_before_deadline',
      'gradual',
      'no_strict_deadline',
    ])
    .optional(),
  deadlineDate: isoDateSchema.optional(),
  mustHappenDaily: z.boolean().optional(),
  cannotSkipConsecutiveDays: z.boolean().optional(),
  stepProgressionMode: z
    .enum(['auto', 'daily_independent', 'sequential_steps', 'daily_sequential'])
    .optional(),
  preferredTimeWindows: z
    .array(
      z.enum([
        'early_morning',
        'morning',
        'afternoon',
        'evening',
        'night',
        'custom_range',
        'anytime',
      ])
    )
    .max(7)
    .optional(),
  customTimeRange: z
    .strictObject({
      startHHMM: hhmmSchema,
      endHHMM: hhmmSchema,
    })
    .optional(),
  timeFlexibility: z.enum(['fixed_time', 'preferred_time', 'flexible']).optional(),
  excludedDays: z.array(weekdayNumberSchema).max(7).optional(),
  mustHappenBeforeTargetId: firestoreIdSchema.optional(),
  mustHappenAfterTargetId: firestoreIdSchema.optional(),
  minSessionMinutes: z.number().finite().min(5).max(360).optional(),
  maxSessionMinutes: z.number().finite().min(5).max(720).optional(),
  requiredBreakMinutes: z.number().finite().min(0).max(120).optional(),
  maxSessionsPerDay: z.number().int().min(1).max(12).optional(),
  customInstructions: z.string().max(400).optional(),
  preferenceSource: z
    .enum([
      'category_default',
      'subcategory_default',
      'target_explicit',
      'target_inherited',
      'task_explicit',
      'ai_recommended',
    ])
    .optional(),
});

export const inlineTargetSchema = z.strictObject({
  id: firestoreIdSchema,
  ownerId: firestoreIdSchema.optional(),
  monthKey: monthKeySchema.optional(),
  title: z.string().trim().min(1).max(160),
  description: z.string().max(600).nullable().optional(),
  category: targetCategorySchema,
  environmentCategoryId: firestoreIdSchema.optional(),
  subcategoryId: firestoreIdSchema.optional(),
  subcategory: z.string().max(80).optional(),
  unitLabel: z.string().trim().min(1).max(40),
  totalUnits: z.number().finite().min(1).max(100_000),
  completedUnits: z.number().finite().min(0).max(100_000),
  priority: targetPrioritySchema,
  startDate: isoDateSchema.optional(),
  dueDate: isoDateSchema.optional(),
  energyRequirement: energyRequirementSchema.optional(),
  difficultyLevel: difficultyLevelSchema.optional(),
  requiresPractice: z.boolean().optional(),
  practiceCompleted: z.boolean().optional(),
  requiresRepeatedAttempts: z.boolean().optional(),
  requiresRevision: z.boolean().optional(),
  hasAssignment: z.boolean().optional(),
  assignmentCompleted: z.boolean().optional(),
  assignmentDeadline: isoDateSchema.optional(),
  learningStrategy: z.string().max(400).optional(),
  selectedDays: z.array(weekdayNumberSchema).max(7).optional(),
  additionalContext: z.string().max(600).optional(),
  schedulingPreferences: schedulingPreferencesSchema.optional(),
  carriedOverFromMonth: monthKeySchema.optional(),
  carriedOverTargetId: firestoreIdSchema.optional(),
  remainingUnitsAtRollover: z.number().finite().min(0).max(100_000).optional(),
  paused: z.boolean().optional(),
  notes: z.string().max(1000).optional(),
  estimatedMinutesPerUnit: z.number().finite().min(1).max(1440).optional(),
  defaultSessionMinutes: z.number().finite().min(5).max(720).optional(),
  splittable: z.boolean().optional(),
  createdAt: firestoreTimestampLikeSchema.optional(),
  updatedAt: firestoreTimestampLikeSchema.optional(),
});

const taskRecurrenceSchema = z.strictObject({
  frequency: z.enum(['none', 'daily', 'weekdays', 'weekly', 'custom']),
  interval: z.number().int().min(1).max(365).optional(),
  daysOfWeek: z.array(weekdayNumberSchema).max(7).optional(),
  endDate: isoDateSchema.optional(),
});

const taskUnitSchema = z.strictObject({
  id: firestoreIdSchema,
  title: z.string().trim().min(1).max(160),
  status: z.enum(['pending', 'done']),
  estimatedMinutes: z.number().finite().min(1).max(720).optional(),
  energyRequirement: energyRequirementSchema.optional(),
});

const taskModuleSchema = z.strictObject({
  id: firestoreIdSchema,
  title: z.string().trim().min(1).max(160),
  description: z.string().max(600).optional(),
  estimatedMinutes: z.number().finite().min(1).max(720),
  actualMinutes: z.number().finite().min(0).max(1440).optional(),
  status: z.enum(['pending', 'in_progress', 'done']),
  priority: targetPrioritySchema.optional(),
  dueDate: isoDateSchema.optional(),
  energyRequirement: energyRequirementSchema.optional(),
  notes: z.string().max(600).optional(),
  units: z.array(taskUnitSchema).max(50).optional(),
});

const scheduleExplanationSchema = z.strictObject({
  preferenceMatch: z.enum([
    'exact_preferred',
    'fallback_window',
    'fixed_locked',
    'flexible_fit',
    'conflict_unscheduled',
  ]),
  summary: z.string().max(400),
  appliedConstraints: z.array(z.string().max(160)).max(12),
  preferenceSource: z
    .enum([
      'category_default',
      'subcategory_default',
      'target_explicit',
      'target_inherited',
      'task_explicit',
      'ai_recommended',
    ])
    .optional(),
});

export const inlineTaskSchema = z.strictObject({
  id: firestoreIdSchema,
  ownerId: firestoreIdSchema.optional(),
  targetId: targetOrGeneralIdSchema,
  monthKey: monthKeySchema.optional(),
  dayDate: isoDateSchema,
  title: z.string().trim().min(1).max(180),
  category: targetCategorySchema,
  environmentCategoryId: firestoreIdSchema.optional(),
  subcategoryId: firestoreIdSchema.optional(),
  subcategory: z.string().max(80).optional(),
  plannedUnits: z.number().finite().min(0.25).max(100_000),
  completedUnits: z.number().finite().min(0).max(100_000).optional(),
  unitLabel: z.string().trim().min(1).max(40),
  estimatedMinutes: z.number().finite().min(1).max(960),
  timeBlock: timeBlockSchema,
  scheduledTime: hhmmSchema.optional(),
  endTime: hhmmOr24Schema.optional(),
  isDone: z.boolean(),
  status: taskExecutionStatusSchema.optional(),
  locked: z.boolean().optional(),
  priority: targetPrioritySchema.optional(),
  dueDate: isoDateSchema.optional(),
  dependsOnTaskIds: z.array(firestoreIdSchema).max(20).optional(),
  energyRequirement: energyRequirementSchema.optional(),
  preferredTimeOfDay: preferredTimeOfDaySchema.optional(),
  flexibility: taskFlexibilitySchema.optional(),
  schedulingPreferences: schedulingPreferencesSchema.optional(),
  splittable: z.boolean().optional(),
  recurrence: taskRecurrenceSchema.optional(),
  modules: z.array(taskModuleSchema).max(25).optional(),
  splitGroupId: z.string().max(128).optional(),
  partIndex: z.number().int().min(1).max(100).optional(),
  partTotal: z.number().int().min(1).max(100).optional(),
  parentTaskId: firestoreIdSchema.optional(),
  aiRationale: z.string().max(600).optional(),
  scheduleRevision: z.number().int().min(0).max(100_000).optional(),
  scheduleExplanation: scheduleExplanationSchema.optional(),
  revisionTag: z.string().max(120).optional(),
  startedAtIso: z.string().max(64).optional(),
  completedAtIso: z.string().max(64).optional(),
  actualDurationMinutes: z.number().finite().min(0).max(1440).optional(),
  carriedOverFromDate: isoDateSchema.optional(),
  createdAt: firestoreTimestampLikeSchema.optional(),
  updatedAt: firestoreTimestampLikeSchema.optional(),
});

export const aiProposalSchema = z.strictObject({
  targetId: firestoreIdSchema,
  title: z.string().trim().min(1).max(180),
  plannedUnits: z.number().finite().min(0.25).max(100_000),
  unitLabel: z.string().trim().min(1).max(40),
  estimatedMinutes: z.number().finite().min(1).max(960),
  dependsOnIndices: z.array(z.number().int().min(0).max(500)).max(20).optional(),
  rationale: z.string().max(600),
  splittable: z.boolean().optional(),
});

export const recurringWeekdayAvailabilitySchema = z.strictObject({
  enabled: z.boolean(),
  minutes: z.number().finite().min(0).max(960),
  startTime: hhmmSchema.optional(),
  endTime: hhmmSchema.optional(),
});

export const dailyAvailabilityOverridesSchema = z
  .record(isoDateSchema, z.number().finite().min(0).max(960))
  .refine((obj) => Object.keys(obj).length <= 90, 'Too many dailyAvailabilityOverrides entries.');

export const recurringWeeklyAvailabilitySchema = z.strictObject({
  '0': recurringWeekdayAvailabilitySchema.optional(),
  '1': recurringWeekdayAvailabilitySchema.optional(),
  '2': recurringWeekdayAvailabilitySchema.optional(),
  '3': recurringWeekdayAvailabilitySchema.optional(),
  '4': recurringWeekdayAvailabilitySchema.optional(),
  '5': recurringWeekdayAvailabilitySchema.optional(),
  '6': recurringWeekdayAvailabilitySchema.optional(),
});

export const externalBusyBlockSchema = z.strictObject({
  dayDate: isoDateSchema,
  startTime: hhmmSchema,
  endTime: hhmmOr24Schema,
  title: z.string().max(200).optional(),
  durationMinutes: z.number().finite().min(1).max(1440).optional(),
});

export const blockedWindowSchema = z.strictObject({
  id: firestoreIdSchema.optional(),
  dayDate: isoDateSchema,
  startTime: hhmmSchema,
  endTime: hhmmOr24Schema,
  title: z.string().trim().min(1).max(200),
  durationMinutes: z.number().finite().min(1).max(1440).optional(),
});

export const classRoutineSchema = z.strictObject({
  id: firestoreIdSchema,
  ownerId: firestoreIdSchema,
  courseName: z.string().trim().min(1).max(160),
  courseCode: z.string().trim().min(1).max(40),
  dayOfWeek: weekdayNumberSchema,
  startTime: hhmmSchema,
  endTime: hhmmOr24Schema,
  location: z.string().max(160),
  teacherName: z.string().max(120).optional(),
  semesterStartDate: isoDateSchema,
  semesterEndDate: isoDateSchema,
  prepBufferMinutes: z.number().finite().min(0).max(180),
  travelBufferMinutes: z.number().finite().min(0).max(180),
  enabled: z.boolean(),
  notes: z.string().max(600).optional(),
  createdAtIso: z.string().max(64).optional(),
  updatedAtIso: z.string().max(64).optional(),
});

export const classExceptionSchema = z.strictObject({
  id: firestoreIdSchema,
  ownerId: firestoreIdSchema,
  routineId: firestoreIdSchema.optional(),
  date: isoDateSchema,
  action: z.enum(['cancel', 'reschedule', 'modify', 'extra']),
  rescheduledToDate: isoDateSchema.optional(),
  overrideCourseName: z.string().max(160).optional(),
  overrideCourseCode: z.string().max(40).optional(),
  overrideStartTime: hhmmSchema.optional(),
  overrideEndTime: hhmmOr24Schema.optional(),
  overrideLocation: z.string().max(160).optional(),
  overrideTeacherName: z.string().max(120).optional(),
  overridePrepBufferMinutes: z.number().finite().min(0).max(180).optional(),
  overrideTravelBufferMinutes: z.number().finite().min(0).max(180).optional(),
  reason: z.string().max(400).optional(),
  createdAtIso: z.string().max(64).optional(),
  updatedAtIso: z.string().max(64).optional(),
});

export const classSessionSchema = z.strictObject({
  sessionKey: z.string().trim().min(1).max(160),
  date: isoDateSchema,
  dayOfWeek: weekdayNumberSchema,
  routineId: firestoreIdSchema.optional(),
  exceptionId: firestoreIdSchema.optional(),
  courseName: z.string().max(160),
  courseCode: z.string().max(40),
  classStartTime: hhmmSchema,
  classEndTime: hhmmOr24Schema,
  blockedStartTime: hhmmSchema,
  blockedEndTime: hhmmOr24Schema,
  prepBufferMinutes: z.number().finite().min(0).max(180),
  travelBufferMinutes: z.number().finite().min(0).max(180),
  classDurationMinutes: z.number().finite().min(1).max(1440),
  totalBlockedMinutes: z.number().finite().min(1).max(1440),
  location: z.string().max(160),
  teacherName: z.string().max(120).optional(),
  status: z.enum(['scheduled', 'modified', 'rescheduled', 'extra', 'cancelled']),
  isModified: z.boolean(),
  isExtra: z.boolean(),
  isCancelled: z.boolean(),
  originalDate: isoDateSchema.optional(),
  rescheduledToDate: isoDateSchema.optional(),
  reason: z.string().max(400).optional(),
});

export const sleepScheduleSchema = z.strictObject({
  id: firestoreIdSchema,
  ownerId: firestoreIdSchema,
  dayOfWeek: weekdayNumberSchema,
  sleepStartHHMM: hhmmSchema,
  wakeUpHHMM: hhmmSchema,
  targetSleepMinutes: z.number().finite().min(60).max(960).optional(),
  windDownMinutes: z.number().finite().min(0).max(180),
  wakePrepMinutes: z.number().finite().min(0).max(180),
  enabled: z.boolean(),
  updatedAtIso: z.string().max(64).optional(),
});

export const sleepOverrideSchema = z.strictObject({
  id: firestoreIdSchema,
  ownerId: firestoreIdSchema,
  date: isoDateSchema,
  sleepStartHHMM: hhmmSchema,
  wakeUpHHMM: hhmmSchema,
  windDownMinutes: z.number().finite().min(0).max(180),
  wakePrepMinutes: z.number().finite().min(0).max(180),
  isRestDay: z.boolean().optional(),
  note: z.string().max(400).optional(),
  updatedAtIso: z.string().max(64).optional(),
});

export const environmentCategorySchema = z.strictObject({
  id: firestoreIdSchema,
  ownerId: firestoreIdSchema,
  name: z.string().trim().min(1).max(100),
  slug: z.string().trim().min(1).max(100),
  description: z.string().max(400),
  subcategories: z.array(z.string().max(80)).max(50),
  color: colorTokenSchema,
  icon: z.string().max(64),
  defaultSessionMinutes: z.number().finite().min(5).max(720),
  defaultEnergyTier: energyRequirementSchema,
  defaultSchedulingPreferences: schedulingPreferencesSchema.optional(),
  sortOrder: z.number().int().min(0).max(1000),
  isDefaultSeed: z.boolean().optional(),
  archived: z.boolean().optional(),
  updatedAtIso: z.string().max(64).optional(),
});

const recurrenceConfigSchema = z.strictObject({
  intervalDays: z.number().int().min(1).max(365).optional(),
  weekdays: z.array(weekdayNumberSchema).max(7).optional(),
  sessionsPerWeek: z.number().int().min(1).max(7).optional(),
  specificDates: z.array(isoDateSchema).max(31).optional(),
  startDate: isoDateSchema.optional(),
  endDate: isoDateSchema.optional(),
  customRule: z
    .strictObject({
      kind: z.enum(['monthly_dates', 'nth_weekday_of_month', 'rrule_like']).optional(),
      daysOfMonth: z.array(z.number().int().min(1).max(31)).max(31).optional(),
      weekday: weekdayNumberSchema.optional(),
      nth: z.number().int().min(1).max(5).optional(),
      expression: z.string().max(200).optional(),
    })
    .optional(),
  excludedDates: z.array(isoDateSchema).max(60).optional(),
});

export const subcategorySchema = z.strictObject({
  id: firestoreIdSchema,
  ownerId: firestoreIdSchema,
  categoryId: z.string().trim().min(1).max(128),
  name: z.string().trim().min(1).max(100),
  slug: z.string().trim().min(1).max(100),
  description: z.string().max(400).optional(),
  icon: z.string().max(64).optional(),
  color: colorTokenSchema.optional(),
  sortOrder: z.number().int().min(0).max(1000),
  recurrenceType: z.enum([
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
  ]),
  recurrenceConfig: recurrenceConfigSchema,
  startDate: isoDateSchema.optional(),
  endDate: isoDateSchema.optional(),
  schedulingPreferences: schedulingPreferencesSchema.optional(),
  priority: targetPrioritySchema.optional(),
  status: z.enum(['active', 'inactive', 'archived']),
  customInstructions: z.string().max(400).optional(),
  isDefaultSeed: z.boolean().optional(),
  legacySeedKey: z.string().max(100).optional(),
});

const categoryLearningMetricSchema = z.strictObject({
  category: targetCategorySchema,
  sampleCount: z.number().finite().min(0).max(100_000),
  completedCount: z.number().finite().min(0).max(100_000),
  partialCount: z.number().finite().min(0).max(100_000),
  missedOrRescheduledCount: z.number().finite().min(0).max(100_000),
  outlierExcludedCount: z.number().finite().min(0).max(100_000),
  rawDurationRatio: z.number().finite().min(0.1).max(5),
  boundedDurationMultiplier: z.number().finite().min(0.5).max(2),
  completionRate: z.number().finite().min(0).max(1),
  avgPlannedMinutes: z.number().finite().min(0).max(960),
  avgActualMinutes: z.number().finite().min(0).max(960),
  disabled: z.boolean(),
  userOverrideMultiplier: z.number().finite().min(0.5).max(2).optional(),
});

export const performanceProfileSchema = z.strictObject({
  id: z.literal('default'),
  ownerId: firestoreIdSchema,
  sampleSize: z.number().finite().min(0).max(100_000),
  completedSampleSize: z.number().finite().min(0).max(100_000),
  outlierExcludedCount: z.number().finite().min(0).max(100_000),
  confidenceStage: z.enum(['initial', 'learning', 'developing', 'established']),
  overallDurationMultiplier: z.number().finite().min(0.5).max(2),
  preferredSessionMinutes: z.number().finite().min(5).max(360),
  breakCadenceMinutes: z.number().finite().min(0).max(120),
  bestTimeWindow: z.enum(['morning', 'afternoon', 'evening']).optional(),
  categoryMetrics: z.strictObject({
    reading: categoryLearningMetricSchema,
    skills: categoryLearningMetricSchema,
    business: categoryLearningMetricSchema,
    civic: categoryLearningMetricSchema,
    personal: categoryLearningMetricSchema,
    health: categoryLearningMetricSchema,
  }),
  windowMetrics: z
    .array(
      z.strictObject({
        window: z.enum(['morning', 'afternoon', 'evening']),
        sampleCount: z.number().finite().min(0).max(100_000),
        completedCount: z.number().finite().min(0).max(100_000),
        completionRate: z.number().finite().min(0).max(1),
        avgDurationRatio: z.number().finite().min(0.1).max(5),
      })
    )
    .max(6),
  disabledCategories: z.array(targetCategorySchema).max(6),
  explanations: z.array(z.string().max(400)).max(20),
  lastComputedAtIso: z.string().max(64),
  resetAtIso: z.string().max(64).optional(),
});

export const previewRequestSchema = z
  .strictObject({
    horizon: z.enum(['today', 'week', 'month', 'custom']).optional(),
    mode: z.enum(['plan', 'rebalance']).optional(),
    distributionMode: z.enum(['manual', 'ai']).optional(),
    todayDate: isoDateSchema.optional(),
    monthKey: monthKeySchema.optional(),
    datesToPlan: z.array(isoDateSchema).min(1).max(90).optional(),
    customStartDate: isoDateSchema.optional(),
    customEndDate: isoDateSchema.optional(),
    timeZone: timeZoneSchema.optional(),
    energyLevel: energyLevelSchema.optional(),
    situationNote: z.string().max(1000).optional(),
    availabilityMode: availabilityModeSchema.optional(),
    availableMinutes: z.number().finite().min(0).max(960).nullable().optional(),
    weekendMinutes: z.number().finite().min(0).max(960).nullable().optional(),
    weekendDays: z.array(weekdayNumberSchema).max(7).optional(),
    dailyAvailabilityOverrides: dailyAvailabilityOverridesSchema.optional(),
    recurringWeeklyAvailability: recurringWeeklyAvailabilitySchema.optional(),
    recoveryBufferMinutes: z.number().finite().min(0).max(180).optional(),
    loadFromFirestore: z.boolean().optional(),
    targets: z.array(inlineTargetSchema).max(100).optional(),
    existingTasks: z.array(inlineTaskSchema).max(500).optional(),
    includeBacklog: z.boolean().optional(),
    environmentCategories: z.array(environmentCategorySchema).max(50).optional(),
    subcategories: z.array(subcategorySchema).max(200).optional(),
    classRoutines: z.array(classRoutineSchema).max(100).optional(),
    classExceptions: z.array(classExceptionSchema).max(200).optional(),
    classSessions: z.array(classSessionSchema).max(300).optional(),
    externalBusyBlocks: z.array(externalBusyBlockSchema).max(500).optional(),
    blockedWindows: z.array(blockedWindowSchema).max(200).optional(),
    sleepSchedules: z.array(sleepScheduleSchema).max(14).optional(),
    sleepOverrides: z.array(sleepOverrideSchema).max(90).optional(),
    performanceProfile: performanceProfileSchema.nullable().optional(),
    preferredProvider: aiProviderSchema.optional(),
    preferredModel: z.string().trim().min(1).max(120).optional(),
    aiProposalsOverride: z.array(aiProposalSchema).max(200).optional(),
    unlimitedHorizon: z.boolean().optional(),
    maxHorizonDays: z.number().int().min(1).max(365).nullable().optional(),
    horizonChunkDays: z.number().int().min(1).max(30).nullable().optional(),
    idempotencyKey: z.string().trim().min(1).max(120).optional(),
    forceRefresh: z.boolean().optional(),
  })
  .superRefine((val, ctx) => {
    if (val.customStartDate && val.customEndDate && val.customEndDate < val.customStartDate) {
      ctx.addIssue({
        code: 'custom',
        path: ['customEndDate'],
        message: 'customEndDate must be on or after customStartDate.',
      });
    }
    if (val.targets) {
      const seenTargetIds = new Set<string>();
      for (let i = 0; i < val.targets.length; i++) {
        const id = val.targets[i].id;
        if (seenTargetIds.has(id)) {
          ctx.addIssue({
            code: 'custom',
            path: ['targets', i, 'id'],
            message: `Duplicate target id "${id}" in targets payload.`,
          });
          break;
        }
        seenTargetIds.add(id);
      }
    }
    if (val.existingTasks) {
      const seenTaskIds = new Set<string>();
      for (let i = 0; i < val.existingTasks.length; i++) {
        const id = val.existingTasks[i].id;
        if (seenTaskIds.has(id)) {
          ctx.addIssue({
            code: 'custom',
            path: ['existingTasks', i, 'id'],
            message: `Duplicate task id "${id}" in existingTasks payload.`,
          });
          break;
        }
        seenTaskIds.add(id);
      }
    }
  });

export type ValidatedPreviewPayload = z.infer<typeof previewRequestSchema>;

export const applyRequestSchema = z
  .strictObject({
    jobId: firestoreIdSchema.optional(),
    revisionId: firestoreIdSchema.optional(),
    idempotencyKey: z
      .string()
      .trim()
      .min(1, 'idempotencyKey cannot be empty.')
      .max(120, 'idempotencyKey exceeds maximum length.')
      .optional(),
    revisionTag: z
      .string()
      .trim()
      .min(1, 'revisionTag cannot be empty.')
      .max(128, 'revisionTag exceeds maximum length.')
      .optional(),
    triggerReason: z
      .string()
      .trim()
      .min(1, 'triggerReason cannot be empty.')
      .max(240, 'triggerReason exceeds maximum length.')
      .optional(),
    rollbackOnFailure: z.boolean().optional(),
    previewRequest: previewRequestSchema.optional(),
  })
  .superRefine((val, ctx) => {
    if (!val.jobId && !val.revisionId && !val.idempotencyKey && !val.previewRequest) {
      ctx.addIssue({
        code: 'custom',
        path: [],
        message:
          'jobId, revisionId, idempotencyKey, or previewRequest is required to apply a schedule.',
      });
    }
  });

export type ValidatedApplyPayload = z.infer<typeof applyRequestSchema>;

export function formatZodValidationError(
  error: z.ZodError,
  fallbackMessage = 'Invalid request payload.'
): string {
  const first = error.issues[0];
  if (!first) return fallbackMessage;
  const pathStr = first.path.length > 0 ? first.path.join('.') : 'body';
  if (first.code === 'unrecognized_keys' && 'keys' in first && Array.isArray(first.keys)) {
    return `Unexpected field(s) at ${pathStr}: ${first.keys.join(', ')}.`;
  }
  return first.path.length > 0 ? `Invalid field "${pathStr}": ${first.message}` : first.message;
}

export function formatPreviewValidationError(error: z.ZodError): string {
  return formatZodValidationError(error, 'Invalid schedule preview payload.');
}

export function formatApplyValidationError(error: z.ZodError): string {
  return formatZodValidationError(error, 'Invalid schedule apply payload.');
}
