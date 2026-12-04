import type { TargetCategory } from '../src/types.ts';
import type { TaskExecutionLog } from './executionHistory.ts';

export type ConfidenceStage = 'initial' | 'learning' | 'developing' | 'established';

export type TimeWindowKey = 'morning' | 'afternoon' | 'evening';

export interface CategoryLearningMetric {
  category: TargetCategory;
  sampleCount: number;
  completedCount: number;
  partialCount: number;
  missedOrRescheduledCount: number;
  outlierExcludedCount: number;
  rawDurationRatio: number;
  boundedDurationMultiplier: number;
  completionRate: number;
  avgPlannedMinutes: number;
  avgActualMinutes: number;
  disabled: boolean;
  userOverrideMultiplier?: number;
}

export interface TimeWindowProductivityMetric {
  window: TimeWindowKey;
  sampleCount: number;
  completedCount: number;
  completionRate: number;
  avgDurationRatio: number;
}

export interface PerformanceProfile {
  id: 'default';
  ownerId: string;
  sampleSize: number;
  completedSampleSize: number;
  outlierExcludedCount: number;
  confidenceStage: ConfidenceStage;
  overallDurationMultiplier: number;
  preferredSessionMinutes: number;
  breakCadenceMinutes: number;
  bestTimeWindow?: TimeWindowKey;
  categoryMetrics: Record<TargetCategory, CategoryLearningMetric>;
  windowMetrics: TimeWindowProductivityMetric[];
  disabledCategories: TargetCategory[];
  explanations: string[];
  lastComputedAtIso: string;
  resetAtIso?: string;
}

export interface PerformanceSnapshot {
  id: string;
  ownerId: string;
  periodKey: string;
  periodType: 'weekly' | 'monthly';
  sampleSize: number;
  completionRate: number;
  overallDurationRatio: number;
  confidenceStage: ConfidenceStage;
  summaryNote: string;
  createdAtIso: string;
}

export interface SchedulingFeedback {
  id: string;
  ownerId: string;
  feedbackType: 'duration_override' | 'window_preference' | 'category_toggle' | 'reset';
  category?: TargetCategory;
  targetMultiplier?: number;
  preferredWindow?: TimeWindowKey;
  reason: string;
  createdAtIso: string;
}

const ALL_CATEGORIES: TargetCategory[] = [
  'reading',
  'skills',
  'business',
  'civic',
  'personal',
  'health',
];

const MEANINGFUL_OUTCOMES = new Set([
  'completed',
  'partial',
  'missed',
  'rescheduled',
  'split',
]);

export function resolveConfidenceStage(completedSampleSize: number): ConfidenceStage {
  if (completedSampleSize < 5) return 'initial';
  if (completedSampleSize < 15) return 'learning';
  if (completedSampleSize < 30) return 'developing';
  return 'established';
}

function getConfidenceShrinkageWeight(stage: ConfidenceStage): number {
  switch (stage) {
    case 'initial':
      return 0;
    case 'learning':
      return 0.35;
    case 'developing':
      return 0.65;
    case 'established':
      return 1;
  }
}

export function clampDurationMultiplier(value: number, min = 0.75, max = 1.35): number {
  if (!Number.isFinite(value)) return 1;
  return Number(Math.min(max, Math.max(min, value)).toFixed(3));
}

function extractHourWindow(log: TaskExecutionLog, timeZone = 'Asia/Dhaka'): TimeWindowKey | null {
  const iso = log.startedAtIso || log.completedAtIso;
  if (!iso) return null;
  const parsed = new Date(iso);
  if (Number.isNaN(parsed.getTime())) return null;
  try {
    const parts = new Intl.DateTimeFormat('en-GB', {
      timeZone,
      hour: '2-digit',
      hour12: false,
    }).formatToParts(parsed);
    const hStr = parts.find((p) => p.type === 'hour')?.value;
    const h = Number(hStr);
    if (!Number.isFinite(h)) return null;
    if (h < 12) return 'morning';
    if (h < 17) return 'afternoon';
    return 'evening';
  } catch {
    const h = parsed.getUTCHours();
    if (h < 12) return 'morning';
    if (h < 17) return 'afternoon';
    return 'evening';
  }
}

export function computePerformanceProfile(params: {
  ownerId: string;
  logs: TaskExecutionLog[];
  feedback?: SchedulingFeedback[];
  disabledCategories?: TargetCategory[];
  resetAtIso?: string;
  timeZone?: string;
  nowIso?: string;
}): PerformanceProfile {
  const nowIso = params.nowIso || new Date().toISOString();
  const feedback = params.feedback ?? [];

  // Respect latest reset timestamp without deleting underlying logs
  const latestResetFeedbackIso = feedback
    .filter((f) => f.feedbackType === 'reset')
    .map((f) => f.createdAtIso)
    .sort()
    .slice(-1)[0];

  const effectiveResetIso = [params.resetAtIso, latestResetFeedbackIso]
    .filter((v): v is string => Boolean(v))
    .sort()
    .slice(-1)[0];

  const activeLogs = effectiveResetIso
    ? params.logs.filter((l) => (l.createdAtIso || '') >= effectiveResetIso)
    : params.logs;

  const meaningfulLogs = activeLogs.filter((l) => MEANINGFUL_OUTCOMES.has(l.outcome));
  const completedOrPartial = meaningfulLogs.filter(
    (l) => l.outcome === 'completed' || l.outcome === 'partial'
  );

  // Determine disabled categories from explicit param OR latest toggle feedback
  const disabledSet = new Set<TargetCategory>(params.disabledCategories ?? []);
  const categoryOverrideByCat = new Map<TargetCategory, number>();
  let explicitWindowPref: TimeWindowKey | undefined;

  for (const fb of [...feedback].sort((a, b) => a.createdAtIso.localeCompare(b.createdAtIso))) {
    if (fb.feedbackType === 'duration_override' && fb.category && typeof fb.targetMultiplier === 'number') {
      categoryOverrideByCat.set(fb.category, clampDurationMultiplier(fb.targetMultiplier));
    }
    if (fb.feedbackType === 'window_preference' && fb.preferredWindow) {
      explicitWindowPref = fb.preferredWindow;
    }
  }

  let globalOutlierExcluded = 0;
  const globalRatios: number[] = [];
  const actualSessions: number[] = [];

  const categoryMetrics = {} as Record<TargetCategory, CategoryLearningMetric>;

  // First compute per-category raw metrics
  const perCatRaw = new Map<
    TargetCategory,
    {
      samples: TaskExecutionLog[];
      completed: TaskExecutionLog[];
      partial: TaskExecutionLog[];
      missedOrRescheduled: TaskExecutionLog[];
      ratios: number[];
      outliers: number;
      plannedSum: number;
      actualSum: number;
      actualCount: number;
    }
  >();

  for (const cat of ALL_CATEGORIES) {
    perCatRaw.set(cat, {
      samples: [],
      completed: [],
      partial: [],
      missedOrRescheduled: [],
      ratios: [],
      outliers: 0,
      plannedSum: 0,
      actualSum: 0,
      actualCount: 0,
    });
  }

  for (const log of meaningfulLogs) {
    const bucket = perCatRaw.get(log.category);
    if (!bucket) continue;
    bucket.samples.push(log);

    if (log.outcome === 'completed') bucket.completed.push(log);
    else if (log.outcome === 'partial') bucket.partial.push(log);
    else bucket.missedOrRescheduled.push(log);

    if (log.outcome === 'completed' || log.outcome === 'partial') {
      const planned = Math.max(1, log.plannedDurationMinutes || 0);
      const actual = Math.max(0, log.actualDurationMinutes || 0);
      bucket.plannedSum += planned;
      if (actual > 0) {
        const ratio = actual / planned;
        if (ratio > 2.5 || ratio < 0.25) {
          bucket.outliers += 1;
          globalOutlierExcluded += 1;
        } else {
          bucket.ratios.push(ratio);
          globalRatios.push(ratio);
          bucket.actualSum += actual;
          bucket.actualCount += 1;
          actualSessions.push(actual);
        }
      }
    }
  }

  const confidenceStage = resolveConfidenceStage(completedOrPartial.length);
  const globalShrinkage = getConfidenceShrinkageWeight(confidenceStage);

  const rawOverallRatio =
    globalRatios.length > 0
      ? globalRatios.reduce((s, r) => s + r, 0) / globalRatios.length
      : 1;
  const overallDurationMultiplier = clampDurationMultiplier(
    1 + (rawOverallRatio - 1) * globalShrinkage,
    0.8,
    1.3
  );

  for (const cat of ALL_CATEGORIES) {
    const b = perCatRaw.get(cat)!;
    const isDisabled = disabledSet.has(cat);
    const catDoneCount = b.completed.length + b.partial.length;
    const catStage = resolveConfidenceStage(catDoneCount);
    const catWeight = getConfidenceShrinkageWeight(catStage);

    const rawRatio =
      b.ratios.length > 0
        ? Number((b.ratios.reduce((s, r) => s + r, 0) / b.ratios.length).toFixed(3))
        : 1;

    const overrideMult = categoryOverrideByCat.get(cat);
    let boundedDurationMultiplier = 1;
    if (!isDisabled) {
      if (overrideMult !== undefined) {
        boundedDurationMultiplier = overrideMult;
      } else if (catWeight > 0 && b.ratios.length >= 3) {
        boundedDurationMultiplier = clampDurationMultiplier(1 + (rawRatio - 1) * catWeight);
      } else if (globalShrinkage > 0 && b.ratios.length > 0) {
        // Blend lightly with global shrinkage when small category count
        boundedDurationMultiplier = clampDurationMultiplier(
          1 + (rawRatio - 1) * Math.min(0.25, globalShrinkage * 0.4)
        );
      }
    }

    const totalDecided = b.samples.length;
    const completionRate =
      totalDecided > 0
        ? Number(((b.completed.length + b.partial.length * 0.5) / totalDecided).toFixed(3))
        : 0;

    categoryMetrics[cat] = {
      category: cat,
      sampleCount: totalDecided,
      completedCount: b.completed.length,
      partialCount: b.partial.length,
      missedOrRescheduledCount: b.missedOrRescheduled.length,
      outlierExcludedCount: b.outliers,
      rawDurationRatio: rawRatio,
      boundedDurationMultiplier,
      completionRate,
      avgPlannedMinutes:
        catDoneCount > 0 ? Math.round(b.plannedSum / catDoneCount) : 0,
      avgActualMinutes:
        b.actualCount > 0 ? Math.round(b.actualSum / b.actualCount) : 0,
      disabled: isDisabled,
      ...(overrideMult !== undefined ? { userOverrideMultiplier: overrideMult } : {}),
    };
  }

  // Time-of-day productivity analysis
  const windowStats = new Map<
    TimeWindowKey,
    { total: number; completed: number; ratios: number[] }
  >([
    ['morning', { total: 0, completed: 0, ratios: [] }],
    ['afternoon', { total: 0, completed: 0, ratios: [] }],
    ['evening', { total: 0, completed: 0, ratios: [] }],
  ]);

  for (const log of meaningfulLogs) {
    const win = extractHourWindow(log, params.timeZone || 'Asia/Dhaka');
    if (!win) continue;
    const st = windowStats.get(win)!;
    st.total += 1;
    if (log.outcome === 'completed' || log.outcome === 'partial') {
      st.completed += log.outcome === 'completed' ? 1 : 0.5;
      if (log.actualDurationMinutes > 0 && log.plannedDurationMinutes > 0) {
        const r = log.actualDurationMinutes / log.plannedDurationMinutes;
        if (r >= 0.25 && r <= 2.5) st.ratios.push(r);
      }
    }
  }

  const windowMetrics: TimeWindowProductivityMetric[] = (
    ['morning', 'afternoon', 'evening'] as const
  ).map((win) => {
    const st = windowStats.get(win)!;
    return {
      window: win,
      sampleCount: st.total,
      completedCount: Math.round(st.completed),
      completionRate: st.total > 0 ? Number((st.completed / st.total).toFixed(3)) : 0,
      avgDurationRatio:
        st.ratios.length > 0
          ? Number((st.ratios.reduce((s, r) => s + r, 0) / st.ratios.length).toFixed(3))
          : 1,
    };
  });

  let bestTimeWindow: TimeWindowKey | undefined = explicitWindowPref;
  if (!bestTimeWindow && confidenceStage !== 'initial') {
    const candidates = windowMetrics
      .filter((w) => w.sampleCount >= 3)
      .sort((a, b) => b.completionRate - a.completionRate || b.sampleCount - a.sampleCount);
    if (candidates.length > 0 && candidates[0].completionRate >= 0.5) {
      bestTimeWindow = candidates[0].window;
    }
  }

  // Session length & break cadence
  const sortedActual = [...actualSessions].sort((a, b) => a - b);
  const medianActual =
    sortedActual.length >= 5
      ? sortedActual[Math.floor(sortedActual.length / 2)]
      : 45;
  const preferredSessionMinutes = Math.min(90, Math.max(20, Math.round(medianActual / 5) * 5));
  const breakCadenceMinutes = preferredSessionMinutes >= 60 ? 15 : 10;

  // Transparent explanations (only real observed counts)
  const explanations: string[] = [];
  if (confidenceStage === 'initial') {
    explanations.push(
      `Initial Stage (${completedOrPartial.length}/5 completed sessions recorded): using neutral default scheduling weights until at least 5 completed/partial sessions are logged.`
    );
  } else {
    explanations.push(
      `${confidenceStage.charAt(0).toUpperCase() + confidenceStage.slice(1)} confidence based on ${completedOrPartial.length} completed/partial logs (${meaningfulLogs.length} total outcome logs).`
    );
    if (Math.abs(overallDurationMultiplier - 1) >= 0.04) {
      const pct = Math.round((overallDurationMultiplier - 1) * 100);
      explanations.push(
        `Overall pacing tends to take ${pct > 0 ? `${pct}% longer` : `${Math.abs(pct)}% faster`} than initial estimates (bounded multiplier ${overallDurationMultiplier.toFixed(2)}x).`
      );
    }
    if (bestTimeWindow) {
      const winObj = windowMetrics.find((w) => w.window === bestTimeWindow);
      if (winObj && winObj.sampleCount > 0) {
        explanations.push(
          `Highest completion consistency observed in the ${bestTimeWindow} (${Math.round(
            winObj.completionRate * 100
          )}% across ${winObj.sampleCount} logged tasks).`
        );
      } else if (explicitWindowPref) {
        explanations.push(`Preferred focus window set manually to ${explicitWindowPref}.`);
      }
    }
    for (const cat of ALL_CATEGORIES) {
      const m = categoryMetrics[cat];
      if (!m.disabled && m.sampleCount >= 3 && Math.abs(m.boundedDurationMultiplier - 1) >= 0.05) {
        const pct = Math.round((m.boundedDurationMultiplier - 1) * 100);
        explanations.push(
          `${cat}: ${pct > 0 ? `+${pct}%` : `${pct}%`} duration calibration (${m.completedCount + m.partialCount} completed/partial logs).`
        );
      }
    }
  }
  if (globalOutlierExcluded > 0) {
    explanations.push(
      `${globalOutlierExcluded} extreme duration outlier log(s) (>2.5x or <0.25x estimate) were excluded from ratio averages.`
    );
  }

  return {
    id: 'default',
    ownerId: params.ownerId,
    sampleSize: meaningfulLogs.length,
    completedSampleSize: completedOrPartial.length,
    outlierExcludedCount: globalOutlierExcluded,
    confidenceStage,
    overallDurationMultiplier,
    preferredSessionMinutes,
    breakCadenceMinutes,
    ...(bestTimeWindow ? { bestTimeWindow } : {}),
    categoryMetrics,
    windowMetrics,
    disabledCategories: ALL_CATEGORIES.filter((c) => disabledSet.has(c)),
    explanations,
    lastComputedAtIso: nowIso,
    ...(effectiveResetIso ? { resetAtIso: effectiveResetIso } : {}),
  };
}

export function applyAdaptiveDurationMultiplier(params: {
  estimatedMinutes: number;
  category: TargetCategory;
  profile?: PerformanceProfile | null;
}): { adjustedMinutes: number; multiplierApplied: number } {
  const base = Math.max(5, Math.min(720, Math.round(params.estimatedMinutes || 30)));
  const profile = params.profile;
  if (!profile || profile.confidenceStage === 'initial') {
    return { adjustedMinutes: base, multiplierApplied: 1 };
  }
  if (profile.disabledCategories.includes(params.category)) {
    return { adjustedMinutes: base, multiplierApplied: 1 };
  }
  const catMetric = profile.categoryMetrics?.[params.category];
  const mult = catMetric?.boundedDurationMultiplier ?? profile.overallDurationMultiplier ?? 1;
  const clampedMult = clampDurationMultiplier(mult, 0.75, 1.35);
  const rounded = Math.min(
    720,
    Math.max(10, Math.round((base * clampedMult) / 5) * 5)
  );
  return { adjustedMinutes: rounded, multiplierApplied: clampedMult };
}

export function buildAdaptiveLearningPromptSummary(profile?: PerformanceProfile | null): string {
  if (!profile || profile.confidenceStage === 'initial') {
    return 'Adaptive Learning: Initial stage (<5 execution logs); use neutral baseline duration estimates.';
  }
  const parts: string[] = [
    `Adaptive Learning (${profile.confidenceStage}, n=${profile.completedSampleSize} completed sessions):`,
    `overallMultiplier=${profile.overallDurationMultiplier.toFixed(2)}x`,
    `preferredSession=${profile.preferredSessionMinutes}m`,
  ];
  if (profile.bestTimeWindow) {
    parts.push(`bestFocusWindow=${profile.bestTimeWindow}`);
  }
  const activeCatAdjustments = Object.values(profile.categoryMetrics)
    .filter((m) => !m.disabled && Math.abs(m.boundedDurationMultiplier - 1) >= 0.04)
    .map((m) => `${m.category}:${m.boundedDurationMultiplier.toFixed(2)}x`);
  if (activeCatAdjustments.length > 0) {
    parts.push(`categoryCalibration=[${activeCatAdjustments.join(', ')}]`);
  }
  return parts.join(' | ');
}
