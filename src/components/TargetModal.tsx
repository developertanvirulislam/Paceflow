import React, { useEffect, useMemo, useState } from 'react';
import { X } from 'lucide-react';
import { resolveSubcategoryForItem } from '../../shared/environments';
import {
  CATEGORY_LABELS,
  EnergyRequirement,
  EnvironmentCategory,
  FIELD_LIMITS,
  MonthlyTarget,
  SchedulingPreferences,
  SubcategoryEntity,
  TargetCategory,
  TargetPriority,
  formatRecurrenceSummary,
  mergeRecurrenceWithPreferences,
  resolveEffectivePreferences,
  sanitizeSchedulingPreferences,
  validatePreferenceContradictions,
} from '../types';
import { getTranslatedCategoryLabel, useI18n } from '../i18n';
import { SchedulingPreferencesEditor } from './SchedulingPreferencesEditor';
import { TargetPlanPanel } from './TargetPlanPanel';

interface TargetModalProps {
  isOpen: boolean;
  monthKey: string;
  editingTarget: MonthlyTarget | null;
  allTargets?: MonthlyTarget[];
  dailyCapacityMinutes?: number;
  environmentCategories?: EnvironmentCategory[];
  subcategories?: SubcategoryEntity[];
  onClose: () => void;
  onSave: (data: {
    monthKey: string;
    title: string;
    category: TargetCategory;
    environmentCategoryId?: string;
    subcategoryId?: string;
    subcategory?: string;
    unitLabel: string;
    totalUnits: number;
    completedUnits: number;
    priority: TargetPriority;
    startDate?: string;
    dueDate?: string;
    energyRequirement?: EnergyRequirement;
    difficultyLevel?: MonthlyTarget['difficultyLevel'];
    requiresPractice?: boolean;
    practiceCompleted?: boolean;
    requiresRepeatedAttempts?: boolean;
    requiresRevision?: boolean;
    hasAssignment?: boolean;
    assignmentCompleted?: boolean;
    assignmentDeadline?: string;
    learningStrategy?: string;
    selectedDays?: number[];
    additionalContext?: string;
    schedulingPreferences?: SchedulingPreferences;
    notes: string;
  }) => Promise<void>;
}

function localTodayIso(): string {
  const now = new Date();
  const pad = (n: number) => String(n).padStart(2, '0');
  return `${now.getFullYear()}-${pad(now.getMonth() + 1)}-${pad(now.getDate())}`;
}

const CATEGORIES: TargetCategory[] = ['reading', 'skills', 'business', 'civic', 'personal', 'health'];

export function TargetModal({
  isOpen,
  monthKey,
  editingTarget,
  allTargets = [],
  dailyCapacityMinutes,
  environmentCategories = [],
  subcategories = [],
  onClose,
  onSave,
}: TargetModalProps) {
  const { t } = useI18n();
  const [title, setTitle] = useState('');
  const [category, setCategory] = useState<TargetCategory>('reading');
  const [environmentCategoryId, setEnvironmentCategoryId] = useState('');
  const [subcategoryId, setSubcategoryId] = useState('');
  const [subcategory, setSubcategory] = useState('');
  const [pendingSubSwitchPrompt, setPendingSubSwitchPrompt] = useState(false);
  const [unitLabel, setUnitLabel] = useState('pages');
  const [startDate, setStartDate] = useState('');
  const [totalUnits, setTotalUnits] = useState('100');
  const [completedUnits, setCompletedUnits] = useState('0');
  const [priority, setPriority] = useState<TargetPriority>('high');
  const [dueDate, setDueDate] = useState('');
  const [energyRequirement, setEnergyRequirement] = useState<EnergyRequirement>('moderate_focus');
  const [difficultyLevel, setDifficultyLevel] =
    useState<NonNullable<MonthlyTarget['difficultyLevel']>>('moderate');
  const [requiresPractice, setRequiresPractice] = useState(false);
  const [practiceCompleted, setPracticeCompleted] = useState(false);
  const [requiresRepeatedAttempts, setRequiresRepeatedAttempts] = useState(false);
  const [requiresRevision, setRequiresRevision] = useState(false);
  const [hasAssignment, setHasAssignment] = useState(false);
  const [assignmentCompleted, setAssignmentCompleted] = useState(false);
  const [assignmentDeadline, setAssignmentDeadline] = useState('');
  const [learningStrategy, setLearningStrategy] = useState('');
  const [additionalContext, setAdditionalContext] = useState('');
  const [schedulingPreferences, setSchedulingPreferences] = useState<
    SchedulingPreferences | undefined
  >(undefined);
  const [notes, setNotes] = useState('');
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  /** Changes when the form is filled from another target, so that the plan fields start again from it. */
  const [formVersion, setFormVersion] = useState(0);

  const activeEnvs = useMemo(
    () => environmentCategories.filter((c) => !c.archived).sort((a, b) => a.sortOrder - b.sortOrder),
    [environmentCategories]
  );
  const selectedEnv = useMemo(
    () =>
      environmentCategories.find((c) => c.id === environmentCategoryId) ??
      activeEnvs.find((c) => c.id === environmentCategoryId),
    [environmentCategories, activeEnvs, environmentCategoryId]
  );

  const availableSubcategories = useMemo(() => {
    const filtered = subcategories.filter((s) => {
      if (environmentCategoryId && s.categoryId !== environmentCategoryId) return false;
      return s.status === 'active' || s.id === subcategoryId;
    });
    return [...filtered].sort((a, b) => a.sortOrder - b.sortOrder);
  }, [subcategories, environmentCategoryId, subcategoryId]);

  const selectedSubcategoryEntity = useMemo(
    () => subcategories.find((s) => s.id === subcategoryId) ?? null,
    [subcategories, subcategoryId]
  );

  const mergedSubcategoryPreferences = useMemo(
    () =>
      selectedSubcategoryEntity
        ? mergeRecurrenceWithPreferences(
            selectedSubcategoryEntity.schedulingPreferences,
            selectedSubcategoryEntity
          )
        : undefined,
    [selectedSubcategoryEntity]
  );

  useEffect(() => {
    if (editingTarget) {
      setTitle(editingTarget.title);
      setCategory(editingTarget.category);
      const envId = editingTarget.environmentCategoryId || '';
      setEnvironmentCategoryId(envId);
      const matchedSub = resolveSubcategoryForItem({
        subcategoryId: editingTarget.subcategoryId,
        subcategoryName: editingTarget.subcategory,
        categoryId: envId || undefined,
        subcategories,
      });
      setSubcategoryId(matchedSub?.id || editingTarget.subcategoryId || '');
      setSubcategory(matchedSub?.name || editingTarget.subcategory || '');
      setPendingSubSwitchPrompt(false);
      setUnitLabel(editingTarget.unitLabel);
      setStartDate(editingTarget.startDate || '');
      setTotalUnits(String(editingTarget.totalUnits));
      setCompletedUnits(String(editingTarget.completedUnits));
      setPriority(editingTarget.priority);
      setDueDate(editingTarget.dueDate || '');
      setEnergyRequirement(editingTarget.energyRequirement || 'moderate_focus');
      setDifficultyLevel(editingTarget.difficultyLevel || 'moderate');
      setRequiresPractice(Boolean(editingTarget.requiresPractice));
      setPracticeCompleted(Boolean(editingTarget.practiceCompleted));
      setRequiresRepeatedAttempts(Boolean(editingTarget.requiresRepeatedAttempts));
      setRequiresRevision(Boolean(editingTarget.requiresRevision));
      setHasAssignment(Boolean(editingTarget.hasAssignment));
      setAssignmentCompleted(Boolean(editingTarget.assignmentCompleted));
      setAssignmentDeadline(editingTarget.assignmentDeadline || '');
      setLearningStrategy(editingTarget.learningStrategy || '');
      setAdditionalContext(editingTarget.additionalContext || '');
      setSchedulingPreferences(
        editingTarget.schedulingPreferences ??
          (editingTarget.selectedDays?.length
            ? { workFrequency: 'selected_days', selectedDays: editingTarget.selectedDays }
            : undefined)
      );
      setNotes(editingTarget.notes);
    } else {
      setTitle('');
      setCategory('reading');
      setEnvironmentCategoryId(activeEnvs[0]?.id || '');
      setSubcategoryId('');
      setSubcategory('');
      setPendingSubSwitchPrompt(false);
      setUnitLabel('pages');
      setStartDate('');
      setTotalUnits('100');
      setCompletedUnits('0');
      setPriority('high');
      setDueDate('');
      setEnergyRequirement('moderate_focus');
      setDifficultyLevel('moderate');
      setRequiresPractice(false);
      setPracticeCompleted(false);
      setRequiresRepeatedAttempts(false);
      setRequiresRevision(false);
      setHasAssignment(false);
      setAssignmentCompleted(false);
      setAssignmentDeadline('');
      setLearningStrategy('');
      setAdditionalContext('');
      setSchedulingPreferences(undefined);
      setNotes('');
    }
    setError(null);
    setFormVersion((v) => v + 1);
  }, [editingTarget, isOpen]);

  if (!isOpen) return null;

  // A "by target date" plan and the target's due date are the same day; keep both fields equal.
  const changeDueDate = (next: string) => {
    setDueDate(next);
    setSchedulingPreferences((prev) =>
      prev?.workFrequency === 'deadline_based' ? { ...prev, deadlineDate: next || undefined } : prev
    );
  };
  const changePreferences = (next: SchedulingPreferences | undefined) => {
    setSchedulingPreferences(next);
    if (next?.workFrequency === 'deadline_based' && next.deadlineDate) setDueDate(next.deadlineDate);
  };

  const handleEnvironmentChange = (nextEnvId: string) => {
    setEnvironmentCategoryId(nextEnvId);
    if (selectedSubcategoryEntity && selectedSubcategoryEntity.categoryId !== nextEnvId) {
      setSubcategoryId('');
      setSubcategory('');
      setPendingSubSwitchPrompt(false);
    }
  };

  const handleSubcategorySelect = (nextSubId: string) => {
    const picked = subcategories.find((s) => s.id === nextSubId) ?? null;
    const hasExplicitOverrides = Boolean(
      schedulingPreferences &&
        Object.keys(schedulingPreferences).filter((k) => k !== 'preferenceSource').length > 0
    );
    if (
      editingTarget &&
      nextSubId !== (editingTarget.subcategoryId || '') &&
      hasExplicitOverrides
    ) {
      setPendingSubSwitchPrompt(true);
    } else {
      setPendingSubSwitchPrompt(false);
    }
    setSubcategoryId(nextSubId);
    setSubcategory(picked ? picked.name : '');
    if (picked && !environmentCategoryId) {
      setEnvironmentCategoryId(picked.categoryId);
    }
  };

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    const trimmedTitle = title.trim();
    const trimmedUnit = unitLabel.trim();
    const totalNum = Number(totalUnits);
    const completedNum = Number(completedUnits);

    if (!trimmedTitle) {
      setError(t('target.errTitleReq'));
      return;
    }
    if (!trimmedUnit) {
      setError(t('target.errUnitReq'));
      return;
    }
    if (!Number.isFinite(totalNum) || totalNum < 1) {
      setError(t('target.errTotalMin'));
      return;
    }
    if (!Number.isFinite(completedNum) || completedNum < 0) {
      setError(t('target.errCompletedNeg'));
      return;
    }
    if (
      completedNum >= totalNum &&
      ((requiresPractice && !practiceCompleted) || (hasAssignment && !assignmentCompleted))
    ) {
      setError(t('target.errGateBlocked'));
      return;
    }

    const cleanPrefs = sanitizeSchedulingPreferences(schedulingPreferences);
    if (cleanPrefs?.workFrequency === 'deadline_based' && !cleanPrefs.deadlineDate && !dueDate) {
      setError(t('plan.errDate'));
      return;
    }
    const resolvedPrefs = resolveEffectivePreferences({
      categoryPreferences: selectedEnv?.defaultSchedulingPreferences,
      subcategoryPreferences: mergedSubcategoryPreferences,
      targetPreferences: cleanPrefs,
    });
    const blockingIssues = validatePreferenceContradictions(resolvedPrefs.effective, {
      selfTargetId: editingTarget?.id,
      otherTargets: allTargets,
      dailyCapacityMinutes,
    }).filter((issue) => issue.severity === 'error');
    if (blockingIssues.length > 0) {
      setError(blockingIssues[0].message);
      return;
    }

    setSaving(true);
    setError(null);
    try {
      await onSave({
        monthKey,
        title: trimmedTitle.slice(0, FIELD_LIMITS.TITLE_MAX),
        category,
        environmentCategoryId: environmentCategoryId || '',
        subcategoryId,
        ...(subcategory.trim() ? { subcategory: subcategory.trim().slice(0, 60) } : { subcategory: '' }),
        unitLabel: trimmedUnit.slice(0, FIELD_LIMITS.UNIT_LABEL_MAX),
        totalUnits: Math.min(100000, Math.round(totalNum)),
        completedUnits: Math.min(100000, Math.round(completedNum)),
        priority,
        ...(startDate ? { startDate } : {}),
        dueDate: dueDate || '',
        energyRequirement,
        difficultyLevel,
        requiresPractice,
        practiceCompleted: requiresPractice ? practiceCompleted : false,
        requiresRepeatedAttempts,
        requiresRevision,
        hasAssignment,
        assignmentCompleted: hasAssignment ? assignmentCompleted : false,
        assignmentDeadline: hasAssignment && assignmentDeadline ? assignmentDeadline : '',
        learningStrategy: learningStrategy.trim().slice(0, 400),
        additionalContext: additionalContext.trim().slice(0, 600),
        selectedDays:
          cleanPrefs?.workFrequency === 'selected_days' && cleanPrefs.selectedDays?.length
            ? cleanPrefs.selectedDays
            : [],
        schedulingPreferences: cleanPrefs,
        notes: notes.trim().slice(0, FIELD_LIMITS.NOTES_MAX),
      });
      onClose();
    } catch (err: unknown) {
      setError(err instanceof Error ? err.message : t('target.errSaveFailed'));
    } finally {
      setSaving(false);
    }
  };

  return (
    <div
      className="fixed inset-0 z-50 flex items-center justify-center bg-slate-950/50 p-4"
      role="dialog"
      aria-modal="true"
      aria-labelledby="target-modal-title"
    >
      <div className="w-full max-w-2xl max-h-[92vh] flex flex-col rounded-xl border border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-900 shadow-lg overflow-hidden">
        <div className="flex items-center justify-between px-6 py-4 border-b border-slate-200 dark:border-slate-800 shrink-0">
          <h2
            id="target-modal-title"
            className="font-display text-base font-semibold text-slate-900 dark:text-slate-100"
          >
            {editingTarget ? t('target.editTitle') : t('target.newTitle')}
          </h2>
          <button
            type="button"
            onClick={onClose}
            className="p-2 rounded-lg text-slate-500 hover:text-slate-900 dark:hover:text-slate-100 hover:bg-slate-100 dark:hover:bg-slate-800 transition-colors cursor-pointer"
            aria-label={t('target.closeModalAria')}
          >
            <X className="w-4 h-4" />
          </button>
        </div>

        <form onSubmit={handleSubmit} className="p-6 space-y-4 overflow-y-auto">
          {error && (
            <p className="text-sm text-red-600 dark:text-red-400 border border-red-200 dark:border-red-900/50 bg-red-50 dark:bg-red-950/30 rounded-lg px-3 py-2">
              {error}
            </p>
          )}

          <div>
            <label className="block text-xs font-medium text-slate-600 dark:text-slate-400 mb-1.5">
              {t('target.titleLabel')}
            </label>
            <input
              type="text"
              value={title}
              maxLength={FIELD_LIMITS.TITLE_MAX}
              onChange={(e) => setTitle(e.target.value)}
              placeholder={t('target.titlePlaceholder')}
              className="w-full rounded-lg border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-950 px-3 py-2 text-sm text-slate-900 dark:text-slate-100 focus:outline-none focus:ring-2 focus:ring-blue-600"
            />
          </div>

          <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
            <div>
              <label className="block text-xs font-medium text-slate-600 dark:text-slate-400 mb-1.5">
                {t('target.categoryLabel')}
              </label>
              <select
                value={category}
                onChange={(e) => setCategory(e.target.value as TargetCategory)}
                className="w-full rounded-lg border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-950 px-3 py-2 text-sm text-slate-900 dark:text-slate-100 focus:outline-none focus:ring-2 focus:ring-blue-600"
              >
                {CATEGORIES.map((cat) => (
                  <option key={cat} value={cat}>
                    {getTranslatedCategoryLabel(cat, t) || CATEGORY_LABELS[cat]}
                  </option>
                ))}
              </select>
            </div>

            <div>
              <label className="block text-xs font-medium text-slate-600 dark:text-slate-400 mb-1.5">
                {t('target.priorityLabel')}
              </label>
              <select
                value={priority}
                onChange={(e) => setPriority(e.target.value as TargetPriority)}
                className="w-full rounded-lg border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-950 px-3 py-2 text-sm text-slate-900 dark:text-slate-100 focus:outline-none focus:ring-2 focus:ring-blue-600"
              >
                <option value="critical">{t('target.priorityCritical')}</option>
                <option value="high">{t('target.priorityHigh')}</option>
                <option value="medium">{t('target.priorityMedium')}</option>
                <option value="low">{t('target.priorityLow')}</option>
              </select>
            </div>
          </div>

          <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
            {activeEnvs.length > 0 && (
              <div>
                <label className="block text-xs font-medium text-slate-600 dark:text-slate-400 mb-1.5">
                  {t('target.envContextLabel')}
                </label>
                <select
                  value={environmentCategoryId}
                  onChange={(e) => handleEnvironmentChange(e.target.value)}
                  className="w-full rounded-lg border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-950 px-3 py-2 text-sm text-slate-900 dark:text-slate-100 focus:outline-none focus:ring-2 focus:ring-blue-600"
                >
                  <option value="">{t('target.autoDetectCat')}</option>
                  {activeEnvs.map((env) => (
                    <option key={env.id} value={env.id}>
                      {env.name}
                    </option>
                  ))}
                </select>
              </div>
            )}

            <div>
              <label className="block text-xs font-medium text-slate-600 dark:text-slate-400 mb-1.5">
                {t('target.subcategoryOpt')}
              </label>
              {availableSubcategories.length > 0 ? (
                <div className="space-y-1.5">
                  <select
                    value={subcategoryId}
                    onChange={(e) => handleSubcategorySelect(e.target.value)}
                    className="w-full rounded-lg border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-950 px-3 py-2 text-sm text-slate-900 dark:text-slate-100 focus:outline-none focus:ring-2 focus:ring-blue-600"
                  >
                    <option value="">{t('target.noneUseCatDefaults')}</option>
                    {availableSubcategories.map((sub) => (
                      <option key={sub.id} value={sub.id}>
                        {sub.name} · {formatRecurrenceSummary(sub.recurrenceType, sub.recurrenceConfig)}
                        {sub.status !== 'active' ? ` (${sub.status})` : ''}
                      </option>
                    ))}
                  </select>
                  {selectedSubcategoryEntity && (
                    <p className="text-[11px] font-mono text-slate-500 dark:text-slate-400">
                      {t('target.rulePrefix', {
                        rule: formatRecurrenceSummary(selectedSubcategoryEntity.recurrenceType, selectedSubcategoryEntity.recurrenceConfig),
                      })}
                      {selectedSubcategoryEntity.status !== 'active'
                        ? t('target.statusPausedSuffix', { status: selectedSubcategoryEntity.status })
                        : ''}
                    </p>
                  )}
                </div>
              ) : (
                <input
                  type="text"
                  maxLength={60}
                  value={subcategory}
                  onChange={(e) => {
                    setSubcategoryId('');
                    setSubcategory(e.target.value);
                  }}
                  placeholder={t('target.subcategoryPlaceholder')}
                  className="w-full rounded-lg border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-950 px-3 py-2 text-sm text-slate-900 dark:text-slate-100 focus:outline-none focus:ring-2 focus:ring-blue-600"
                />
              )}

              {pendingSubSwitchPrompt && (
                <div className="mt-2 rounded-lg border border-amber-200 dark:border-amber-900/60 bg-amber-50/70 dark:bg-amber-950/30 p-2.5 space-y-2 text-xs">
                  <p className="text-amber-800 dark:text-amber-200">
                    {t('target.subSwitchWarning')}
                  </p>
                  <div className="flex flex-wrap gap-2">
                    <button
                      type="button"
                      onClick={() => setPendingSubSwitchPrompt(false)}
                      className="px-2.5 py-1 rounded-md border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-900 text-slate-700 dark:text-slate-200 font-medium cursor-pointer"
                    >
                      {t('target.keepTargetOverrides')}
                    </button>
                    <button
                      type="button"
                      onClick={() => {
                        setSchedulingPreferences(undefined);
                        setPendingSubSwitchPrompt(false);
                      }}
                      className="px-2.5 py-1 rounded-md bg-amber-600 text-white font-medium hover:bg-amber-500 cursor-pointer"
                    >
                      {t('target.resetToSubDefaults')}
                    </button>
                  </div>
                </div>
              )}
            </div>

            <div>
              <label className="block text-xs font-medium text-slate-600 dark:text-slate-400 mb-1.5">
                {t('target.energyReqLabel')}
              </label>
              <select
                value={energyRequirement}
                onChange={(e) => setEnergyRequirement(e.target.value as EnergyRequirement)}
                className="w-full rounded-lg border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-950 px-3 py-2 text-sm text-slate-900 dark:text-slate-100 focus:outline-none focus:ring-2 focus:ring-blue-600"
              >
                <option value="deep_focus">{t('target.energyDeep')}</option>
                <option value="moderate_focus">{t('target.energyModerate')}</option>
                <option value="light">{t('target.energyLight')}</option>
                <option value="low_energy">{t('target.energyLow')}</option>
              </select>
            </div>

            <div>
              <label className="block text-xs font-medium text-slate-600 dark:text-slate-400 mb-1.5">
                {t('target.difficultyLabel')}
              </label>
              <select
                value={difficultyLevel}
                onChange={(e) =>
                  setDifficultyLevel(
                    e.target.value as NonNullable<MonthlyTarget['difficultyLevel']>
                  )
                }
                className="w-full rounded-lg border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-950 px-3 py-2 text-sm text-slate-900 dark:text-slate-100 focus:outline-none focus:ring-2 focus:ring-blue-600"
              >
                <option value="easy">{t('target.diffEasy')}</option>
                <option value="moderate">{t('target.diffModerate')}</option>
                <option value="challenging">{t('target.diffChallenging')}</option>
                <option value="intensive">{t('target.diffIntensive')}</option>
              </select>
            </div>

            <div>
              <label className="block text-xs font-medium text-slate-600 dark:text-slate-400 mb-1.5">
                {t('target.dueDateOpt')}
              </label>
              <input
                type="date"
                value={dueDate}
                onChange={(e) => changeDueDate(e.target.value)}
                className="w-full font-mono tabular-nums rounded-lg border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-950 px-3 py-2 text-sm text-slate-900 dark:text-slate-100 focus:outline-none focus:ring-2 focus:ring-blue-600"
              />
            </div>
          </div>

          <div className="grid grid-cols-1 sm:grid-cols-3 gap-4">
            <div>
              <label className="block text-xs font-medium text-slate-600 dark:text-slate-400 mb-1.5">
                {t('target.totalUnitsLabel')}
              </label>
              <input
                type="number"
                min={1}
                max={100000}
                value={totalUnits}
                onChange={(e) => setTotalUnits(e.target.value)}
                className="w-full font-mono tabular-nums rounded-lg border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-950 px-3 py-2 text-sm text-slate-900 dark:text-slate-100 focus:outline-none focus:ring-2 focus:ring-blue-600"
              />
            </div>

            <div>
              <label className="block text-xs font-medium text-slate-600 dark:text-slate-400 mb-1.5">
                {t('target.doneSoFarLabel')}
              </label>
              <input
                type="number"
                min={0}
                max={100000}
                value={completedUnits}
                onChange={(e) => setCompletedUnits(e.target.value)}
                className="w-full font-mono tabular-nums rounded-lg border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-950 px-3 py-2 text-sm text-slate-900 dark:text-slate-100 focus:outline-none focus:ring-2 focus:ring-blue-600"
              />
            </div>

            <div>
              <label className="block text-xs font-medium text-slate-600 dark:text-slate-400 mb-1.5">
                {t('target.unitLabelField')}
              </label>
              <input
                type="text"
                maxLength={FIELD_LIMITS.UNIT_LABEL_MAX}
                value={unitLabel}
                onChange={(e) => setUnitLabel(e.target.value)}
                placeholder={t('target.unitPlaceholder')}
                className="w-full rounded-lg border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-950 px-3 py-2 text-sm text-slate-900 dark:text-slate-100 focus:outline-none focus:ring-2 focus:ring-blue-600"
              />
            </div>
          </div>

          <TargetPlanPanel
            key={formVersion}
            prefs={schedulingPreferences}
            startDate={startDate}
            dueDate={dueDate}
            todayIso={localTodayIso()}
            remainingUnits={Math.max(0, (Number(totalUnits) || 0) - (Number(completedUnits) || 0))}
            unitLabel={unitLabel}
            onPrefsChange={changePreferences}
            onHabitApply={(change) => {
              setSchedulingPreferences(change.prefs);
              setStartDate(change.startDate);
              setTotalUnits(String(change.totalUnits));
              setUnitLabel(change.unitLabel);
            }}
            onTargetDateChange={changeDueDate}
          />

          {/* Target Context & Completion Gates */}
          <div className="border-t border-slate-200 dark:border-slate-800 pt-4 space-y-3">
            <p className="text-xs font-semibold text-slate-800 dark:text-slate-200">
              {t('target.gatesHeading')}
            </p>
            <div className="grid grid-cols-1 sm:grid-cols-2 gap-2.5 text-xs">
              <label className="flex items-center gap-2 text-slate-700 dark:text-slate-300 cursor-pointer">
                <input
                  type="checkbox"
                  checked={requiresPractice}
                  onChange={(e) => setRequiresPractice(e.target.checked)}
                  className="h-4 w-4 rounded border-slate-300 dark:border-slate-700"
                />
                <span>{t('target.requiresPractice')}</span>
              </label>
              {requiresPractice && (
                <label className="flex items-center gap-2 text-emerald-700 dark:text-emerald-400 cursor-pointer">
                  <input
                    type="checkbox"
                    checked={practiceCompleted}
                    onChange={(e) => setPracticeCompleted(e.target.checked)}
                    className="h-4 w-4 rounded border-slate-300 dark:border-slate-700"
                  />
                  <span>{t('target.practiceVerified')}</span>
                </label>
              )}

              <label className="flex items-center gap-2 text-slate-700 dark:text-slate-300 cursor-pointer">
                <input
                  type="checkbox"
                  checked={hasAssignment}
                  onChange={(e) => setHasAssignment(e.target.checked)}
                  className="h-4 w-4 rounded border-slate-300 dark:border-slate-700"
                />
                <span>{t('target.hasAssignment')}</span>
              </label>
              {hasAssignment && (
                <label className="flex items-center gap-2 text-emerald-700 dark:text-emerald-400 cursor-pointer">
                  <input
                    type="checkbox"
                    checked={assignmentCompleted}
                    onChange={(e) => setAssignmentCompleted(e.target.checked)}
                    className="h-4 w-4 rounded border-slate-300 dark:border-slate-700"
                  />
                  <span>{t('target.assignmentVerified')}</span>
                </label>
              )}

              <label className="flex items-center gap-2 text-slate-700 dark:text-slate-300 cursor-pointer">
                <input
                  type="checkbox"
                  checked={requiresRepeatedAttempts}
                  onChange={(e) => setRequiresRepeatedAttempts(e.target.checked)}
                  className="h-4 w-4 rounded border-slate-300 dark:border-slate-700"
                />
                <span>{t('target.requiresRepeated')}</span>
              </label>

              <label className="flex items-center gap-2 text-slate-700 dark:text-slate-300 cursor-pointer">
                <input
                  type="checkbox"
                  checked={requiresRevision}
                  onChange={(e) => setRequiresRevision(e.target.checked)}
                  className="h-4 w-4 rounded border-slate-300 dark:border-slate-700"
                />
                <span>{t('target.requiresRevision')}</span>
              </label>
            </div>

            {hasAssignment && (
              <div className="max-w-xs">
                <label className="block text-[11px] font-medium text-slate-500 dark:text-slate-400 mb-1">
                  {t('target.assignmentDeadlineOpt')}
                </label>
                <input
                  type="date"
                  value={assignmentDeadline}
                  onChange={(e) => setAssignmentDeadline(e.target.value)}
                  className="w-full font-mono tabular-nums rounded-lg border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-950 px-2.5 py-1.5 text-xs text-slate-900 dark:text-slate-100"
                />
              </div>
            )}

            <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
              <div>
                <label className="block text-[11px] font-medium text-slate-500 dark:text-slate-400 mb-1">
                  {t('target.strategyOpt')}
                </label>
                <input
                  type="text"
                  maxLength={400}
                  value={learningStrategy}
                  onChange={(e) => setLearningStrategy(e.target.value)}
                  placeholder={t('target.strategyPlaceholder')}
                  className="w-full rounded-lg border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-950 px-3 py-1.5 text-xs text-slate-900 dark:text-slate-100"
                />
              </div>
              <div>
                <label className="block text-[11px] font-medium text-slate-500 dark:text-slate-400 mb-1">
                  {t('target.aiContextOpt')}
                </label>
                <input
                  type="text"
                  maxLength={600}
                  value={additionalContext}
                  onChange={(e) => setAdditionalContext(e.target.value)}
                  placeholder={t('target.aiContextPlaceholder')}
                  className="w-full rounded-lg border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-950 px-3 py-1.5 text-xs text-slate-900 dark:text-slate-100"
                />
              </div>
            </div>
          </div>

          <SchedulingPreferencesEditor
            mode="target"
            value={schedulingPreferences}
            onChange={changePreferences}
            allTargets={allTargets}
            selfTargetId={editingTarget?.id}
            categoryPreferences={selectedEnv?.defaultSchedulingPreferences}
            categoryName={selectedEnv?.name}
            subcategoryPreferences={mergedSubcategoryPreferences}
            subcategoryName={selectedSubcategoryEntity?.name}
            subcategoryRecurrenceSummary={
              selectedSubcategoryEntity
                ? formatRecurrenceSummary(
                    selectedSubcategoryEntity.recurrenceType,
                    selectedSubcategoryEntity.recurrenceConfig
                  )
                : undefined
            }
            dailyCapacityMinutes={dailyCapacityMinutes}
          />

          <div>
            <label className="block text-xs font-medium text-slate-600 dark:text-slate-400 mb-1.5">
              {t('target.contextMilestonesLabel')}
            </label>
            <textarea
              rows={2}
              maxLength={FIELD_LIMITS.NOTES_MAX}
              value={notes}
              onChange={(e) => setNotes(e.target.value)}
              placeholder={t('target.notesPlaceholder')}
              className="w-full rounded-lg border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-950 px-3 py-2 text-sm text-slate-900 dark:text-slate-100 focus:outline-none focus:ring-2 focus:ring-blue-600 resize-none"
            />
          </div>

          <div className="flex items-center justify-end gap-3 pt-2 border-t border-slate-200 dark:border-slate-800">
            <button
              type="button"
              onClick={onClose}
              className="px-4 py-2 text-sm font-medium rounded-lg border border-slate-200 dark:border-slate-700 text-slate-700 dark:text-slate-300 hover:bg-slate-50 dark:hover:bg-slate-800 transition-colors cursor-pointer whitespace-nowrap"
            >
              {t('target.cancelBtn')}
            </button>
            <button
              type="submit"
              disabled={saving}
              className="px-4 py-2 text-sm font-medium rounded-lg bg-slate-900 dark:bg-blue-600 text-white hover:bg-slate-800 dark:hover:bg-blue-500 transition-colors cursor-pointer disabled:opacity-60 whitespace-nowrap"
            >
              {saving ? t('target.savingBtn') : editingTarget ? t('target.saveChangesBtn') : t('target.createTargetBtn')}
            </button>
          </div>
        </form>
      </div>
    </div>
  );
}
