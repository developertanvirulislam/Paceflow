import { FIELD_LIMITS, type MonthlyTarget } from '../src/types.ts';

export interface TargetGateValidationResult {
  allowed: boolean;
  reason?: string;
  pendingPractice: boolean;
  pendingAssignment: boolean;
}

export function validateTargetCompletionGate(params: {
  target: Pick<
    MonthlyTarget,
    'totalUnits' | 'requiresPractice' | 'practiceCompleted' | 'hasAssignment' | 'assignmentCompleted'
  >;
  nextCompletedUnits: number;
}): TargetGateValidationResult {
  const { target, nextCompletedUnits } = params;
  const pendingPractice = Boolean(target.requiresPractice && !target.practiceCompleted);
  const pendingAssignment = Boolean(target.hasAssignment && !target.assignmentCompleted);

  if ((pendingPractice || pendingAssignment) && nextCompletedUnits >= target.totalUnits) {
    return {
      allowed: false,
      pendingPractice,
      pendingAssignment,
      reason: 'Finish required practice/assignment gates before marking all units complete.',
    };
  }

  return {
    allowed: true,
    pendingPractice,
    pendingAssignment,
  };
}

export function buildCarryOverTargetFields(params: {
  target: MonthlyTarget;
  nextMonthKey: string;
  existingTargets: MonthlyTarget[];
  ownerId: string;
}):
  | { kind: 'existing'; existingId: string }
  | { kind: 'create'; payload: Record<string, unknown> } {
  const { target, nextMonthKey, existingTargets, ownerId } = params;
  const remaining = Math.max(0, target.totalUnits - target.completedUnits);
  if (remaining <= 0) {
    throw new Error('This target already has 0 remaining units to carry over.');
  }
  if (!/^\d{4}-\d{2}$/.test(nextMonthKey)) {
    throw new Error('Invalid destination month format.');
  }

  const existingRollover = existingTargets.find(
    (t) => t.monthKey === nextMonthKey && t.carriedOverTargetId === target.id
  );
  if (existingRollover) {
    return { kind: 'existing', existingId: existingRollover.id };
  }

  return {
    kind: 'create',
    payload: {
      ownerId,
      monthKey: nextMonthKey,
      title: target.title.trim().slice(0, FIELD_LIMITS.TITLE_MAX),
      ...(target.description?.trim()
        ? { description: target.description.trim().slice(0, 600) }
        : {}),
      category: target.category,
      ...(target.environmentCategoryId
        ? { environmentCategoryId: target.environmentCategoryId }
        : {}),
      ...(target.subcategory ? { subcategory: target.subcategory } : {}),
      unitLabel: target.unitLabel || 'units',
      totalUnits: Math.min(100000, Math.max(1, remaining)),
      completedUnits: 0,
      priority: target.priority,
      ...(target.energyRequirement ? { energyRequirement: target.energyRequirement } : {}),
      ...(target.difficultyLevel ? { difficultyLevel: target.difficultyLevel } : {}),
      ...(target.requiresPractice !== undefined
        ? {
            requiresPractice: target.requiresPractice,
            practiceCompleted: Boolean(target.practiceCompleted),
          }
        : {}),
      ...(target.requiresRepeatedAttempts !== undefined
        ? { requiresRepeatedAttempts: target.requiresRepeatedAttempts }
        : {}),
      ...(target.requiresRevision !== undefined
        ? { requiresRevision: target.requiresRevision }
        : {}),
      ...(target.hasAssignment !== undefined
        ? {
            hasAssignment: target.hasAssignment,
            assignmentCompleted: Boolean(target.assignmentCompleted),
          }
        : {}),
      ...(target.learningStrategy ? { learningStrategy: target.learningStrategy } : {}),
      ...(target.selectedDays && target.selectedDays.length > 0
        ? { selectedDays: target.selectedDays.slice(0, 7) }
        : {}),
      ...(target.schedulingPreferences
        ? { schedulingPreferences: target.schedulingPreferences }
        : {}),
      ...(target.additionalContext ? { additionalContext: target.additionalContext } : {}),
      carriedOverFromMonth: target.monthKey,
      carriedOverTargetId: target.id,
      remainingUnitsAtRollover: remaining,
      paused: false,
      notes: target.notes || '',
    },
  };
}
