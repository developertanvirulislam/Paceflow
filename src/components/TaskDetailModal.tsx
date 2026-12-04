import React, { useEffect, useMemo, useState } from 'react';
import {
  AlertTriangle,
  ArrowRight,
  Check,
  CheckCircle2,
  Link2,
  Lock,
  MapPin,
  Plus,
  Search,
  Sparkles,
  Trash2,
  X,
} from 'lucide-react';
import { formatPlaceAlarmRuleSummary, type PlaceAlarm } from '../../shared/placeAlarm';
import { resolveSubcategoryForItem } from '../../shared/environments';
import {
  formatRecurrenceSummary,
  mergeRecurrenceWithPreferences,
  resolveEffectivePreferences,
  sanitizeSchedulingPreferences,
  validatePreferenceContradictions,
  type DailyTask,
  type EnergyRequirement,
  type EnvironmentCategory,
  type MonthlyTarget,
  type SchedulingPreferences,
  type SubcategoryEntity,
  type TargetPriority,
  type TaskMeasurementUnit,
  type TaskModule,
  type TimeBlock,
} from '../types';
import { useI18n } from '../i18n';
import { formatMinutes } from '../utils/dateUtils';
import { SchedulingPreferencesEditor } from './SchedulingPreferencesEditor';

interface TaskDetailModalProps {
  task: DailyTask | null;
  allTasks?: DailyTask[];
  targets?: MonthlyTarget[];
  dailyCapacityMinutes?: number;
  todayDate: string;
  environmentCategories: EnvironmentCategory[];
  subcategories?: SubcategoryEntity[];
  onSaveDetails: (
    taskId: string,
    patch: Partial<
      Pick<
        DailyTask,
        | 'title'
        | 'description'
        | 'notes'
        | 'environmentCategoryId'
        | 'subcategoryId'
        | 'subcategory'
        | 'priority'
        | 'estimatedMinutes'
        | 'energyRequirement'
        | 'dueDate'
        | 'measurementUnit'
        | 'unitLabel'
        | 'plannedUnits'
        | 'completedUnits'
        | 'modules'
        | 'dependsOnTaskIds'
        | 'preferredTimeOfDay'
        | 'flexibility'
        | 'schedulingPreferences'
      >
    >
  ) => Promise<void>;
  onMarkPartialComplete: (
    task: DailyTask,
    completedUnits: number,
    updatedModules?: TaskModule[]
  ) => Promise<void>;
  onToggleDone: (task: DailyTask) => Promise<void>;
  onSplitForEnergyUnits: (
    task: DailyTask,
    sessions: Array<{
      dayDate: string;
      scheduledTime: string;
      timeBlock?: TimeBlock;
      estimatedMinutes: number;
      plannedUnits: number;
      titleSuffix?: string;
      modules?: TaskModule[];
      status?: 'pending' | 'unscheduled';
    }>
  ) => Promise<void>;
  linkedPlaceAlarms?: PlaceAlarm[];
  onOpenPlaceAlarmModal?: (task: DailyTask, existingAlarm?: PlaceAlarm) => void;
  onTogglePlaceAlarmActive?: (alarmId: string, active: boolean) => Promise<void>;
  onClose: () => void;
}

const MEASUREMENT_UNITS: TaskMeasurementUnit[] = [
  'minutes',
  'hours',
  'modules',
  'units',
  'chapters',
  'pages',
  'sessions',
  'custom',
];

export function TaskDetailModal({
  task,
  allTasks = [],
  targets = [],
  dailyCapacityMinutes,
  todayDate,
  environmentCategories,
  subcategories = [],
  onSaveDetails,
  onMarkPartialComplete,
  onToggleDone,
  onSplitForEnergyUnits,
  linkedPlaceAlarms = [],
  onOpenPlaceAlarmModal,
  onTogglePlaceAlarmActive,
  onClose,
}: TaskDetailModalProps) {
  const { t } = useI18n();
  const [title, setTitle] = useState('');
  const [description, setDescription] = useState('');
  const [notes, setNotes] = useState('');
  const [environmentCategoryId, setEnvironmentCategoryId] = useState('');
  const [subcategoryId, setSubcategoryId] = useState('');
  const [subcategory, setSubcategory] = useState('');
  const [priority, setPriority] = useState<TargetPriority>('medium');
  const [estimatedMinutes, setEstimatedMinutes] = useState(30);
  const [energyRequirement, setEnergyRequirement] = useState<EnergyRequirement>('moderate_focus');
  const [dueDate, setDueDate] = useState('');
  const [measurementUnit, setMeasurementUnit] = useState<TaskMeasurementUnit>('units');
  const [unitLabel, setUnitLabel] = useState('units');
  const [plannedUnits, setPlannedUnits] = useState(1);
  const [completedUnits, setCompletedUnits] = useState(0);
  const [modules, setModules] = useState<TaskModule[]>([]);
  const [dependsOnTaskIds, setDependsOnTaskIds] = useState<string[]>([]);
  const [depSearch, setDepSearch] = useState('');
  const [schedulingPreferences, setSchedulingPreferences] = useState<
    SchedulingPreferences | undefined
  >(undefined);

  // New module draft
  const [newModTitle, setNewModTitle] = useState('');
  const [newModMins, setNewModMins] = useState(25);
  const [newModSubUnitsCount, setNewModSubUnitsCount] = useState(0);

  // Energy-based partial unit selector
  const [selectedTodayModIds, setSelectedTodayModIds] = useState<Set<string>>(new Set());
  const [partialUnitCountToday, setPartialUnitCountToday] = useState(1);

  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const activeEnvs = useMemo(
    () => environmentCategories.filter((c) => !c.archived),
    [environmentCategories]
  );

  const taskById = useMemo(
    () => new Map(allTasks.map((t) => [t.id, t])),
    [allTasks]
  );

  const cycleCandidateIds = useMemo(() => {
    const blocked = new Set<string>();
    if (!task) return blocked;
    // Any task `candidate` that already (transitively) depends on `task.id` cannot be a prerequisite of `task.id`
    const reverseAdj = new Map<string, string[]>();
    for (const candidate of allTasks) {
      for (const prereqId of candidate.dependsOnTaskIds ?? []) {
        const list = reverseAdj.get(prereqId) ?? [];
        list.push(candidate.id);
        reverseAdj.set(prereqId, list);
      }
    }
    const stack = [task.id];
    while (stack.length > 0) {
      const cur = stack.pop()!;
      for (const childId of reverseAdj.get(cur) ?? []) {
        if (!blocked.has(childId)) {
          blocked.add(childId);
          stack.push(childId);
        }
      }
    }
    return blocked;
  }, [task, allTasks]);

  const downstreamDependents = useMemo(() => {
    if (!task) return [];
    return allTasks.filter(
      (t) =>
        t.id !== task.id &&
        t.status !== 'cancelled' &&
        (t.dependsOnTaskIds ?? []).includes(task.id)
    );
  }, [task, allTasks]);

  const selectableDependencyTasks = useMemo(() => {
    if (!task) return [];
    const query = depSearch.trim().toLowerCase();
    return allTasks
      .filter((t) => {
        if (t.id === task.id || t.status === 'cancelled') return false;
        if (dependsOnTaskIds.includes(t.id)) return false;
        if (!query) return true;
        return (
          t.title.toLowerCase().includes(query) ||
          t.dayDate.includes(query)
        );
      })
      .sort((a, b) => {
        if (a.isDone !== b.isDone) return a.isDone ? 1 : -1;
        return a.dayDate.localeCompare(b.dayDate);
      })
      .slice(0, 12);
  }, [task, allTasks, dependsOnTaskIds, depSearch]);

  const parentTarget = useMemo(
    () =>
      task?.targetId ? targets.find((t) => t.id === task.targetId) ?? null : null,
    [targets, task?.targetId]
  );

  const selectedCategory = useMemo(
    () =>
      environmentCategories.find(
        (c) => c.id === (environmentCategoryId || parentTarget?.environmentCategoryId)
      ) ?? null,
    [environmentCategories, environmentCategoryId, parentTarget?.environmentCategoryId]
  );

  const selectedSubcategoryEntity = useMemo(
    () =>
      resolveSubcategoryForItem({
        subcategoryId: subcategoryId || undefined,
        subcategoryName: subcategory || undefined,
        categoryId: selectedCategory?.id,
        subcategories,
      }) ?? null,
    [subcategories, subcategoryId, subcategory, selectedCategory?.id]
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

  const availableSubcategories = useMemo(
    () =>
      [...subcategories]
        .filter((s) => {
          if (environmentCategoryId && s.categoryId !== environmentCategoryId) return false;
          return s.status === 'active' || s.id === subcategoryId;
        })
        .sort((a, b) => a.sortOrder - b.sortOrder),
    [subcategories, environmentCategoryId, subcategoryId]
  );

  useEffect(() => {
    if (!task) return;
    setTitle(task.title);
    setDescription(task.description || '');
    setNotes(task.notes || '');
    const envId = task.environmentCategoryId || parentTarget?.environmentCategoryId || '';
    setEnvironmentCategoryId(envId);
    const resolvedSub = resolveSubcategoryForItem({
      subcategoryId: task.subcategoryId ?? parentTarget?.subcategoryId,
      subcategoryName: task.subcategory ?? parentTarget?.subcategory,
      categoryId: envId || undefined,
      subcategories,
    });
    setSubcategoryId(resolvedSub?.id || task.subcategoryId || '');
    setSubcategory(resolvedSub?.name || task.subcategory || '');
    setPriority(task.priority || 'medium');
    setEstimatedMinutes(task.estimatedMinutes || 30);
    setEnergyRequirement(task.energyRequirement || 'moderate_focus');
    setDueDate(task.dueDate || '');
    setMeasurementUnit(task.measurementUnit || 'units');
    setUnitLabel(task.unitLabel || 'units');
    setPlannedUnits(task.plannedUnits || 1);
    setCompletedUnits(task.completedUnits || 0);
    setDependsOnTaskIds(Array.isArray(task.dependsOnTaskIds) ? [...task.dependsOnTaskIds] : []);
    setDepSearch('');
    setSchedulingPreferences(task.schedulingPreferences);
    const mods = task.modules ? [...task.modules] : [];
    setModules(mods);
    const pendingMods = mods.filter((m) => m.status !== 'done');
    setSelectedTodayModIds(new Set(pendingMods.slice(0, 1).map((m) => m.id)));
    const remUnits = Math.max(1, (task.plannedUnits || 1) - (task.completedUnits || 0));
    setPartialUnitCountToday(Math.max(1, Math.min(remUnits, Math.ceil(remUnits / 2))));
    setError(null);
  }, [task]);

  if (!task) return null;

  const doneModulesCount = modules.filter((m) => m.status === 'done').length;
  const pendingModules = modules.filter((m) => m.status !== 'done');
  const remainingUnits = Math.max(0, plannedUnits - completedUnits);

  const handleAddModule = () => {
    const clean = newModTitle.trim();
    if (!clean || modules.length >= 25) return;
    const modId = `mod_${Date.now()}_${modules.length}`;
    const units =
      newModSubUnitsCount > 0
        ? Array.from({ length: Math.min(20, newModSubUnitsCount) }, (_, idx) => ({
            id: `unit_${Date.now()}_${idx}`,
            title: `Unit ${idx + 1}`,
            status: 'pending' as const,
          }))
        : undefined;
    const nextMod: TaskModule = {
      id: modId,
      title: clean.slice(0, 160),
      estimatedMinutes: Math.min(720, Math.max(5, Math.round(newModMins || 20))),
      status: 'pending',
      ...(units ? { units } : {}),
    };
    const updated = [...modules, nextMod];
    setModules(updated);
    setEstimatedMinutes(updated.reduce((s, m) => s + m.estimatedMinutes, 0));
    setPlannedUnits(Math.max(plannedUnits, updated.length));
    setNewModTitle('');
    setNewModSubUnitsCount(0);
  };

  const handleToggleModuleStatus = (modId: string) => {
    const nextMods: TaskModule[] = modules.map((m) => {
      if (m.id !== modId) return m;
      const nextStatus: TaskModule['status'] = m.status === 'done' ? 'pending' : 'done';
      return { ...m, status: nextStatus };
    });
    setModules(nextMods);
    const doneCount = nextMods.filter((m) => m.status === 'done').length;
    setCompletedUnits(Math.max(task.completedUnits || 0, doneCount));
  };

  const handleToggleSubUnit = (modId: string, unitId: string) => {
    const nextMods: TaskModule[] = modules.map((m) => {
      if (m.id !== modId || !m.units) return m;
      const nextUnits = m.units.map((u) =>
        u.id === unitId
          ? { ...u, status: u.status === 'done' ? ('pending' as const) : ('done' as const) }
          : u
      );
      const allDone = nextUnits.every((u) => u.status === 'done');
      return {
        ...m,
        units: nextUnits,
        status: allDone ? ('done' as const) : m.status === 'done' ? ('in_progress' as const) : m.status,
      };
    });
    setModules(nextMods);
  };

  const handleRemovePendingModule = (modId: string) => {
    const targetMod = modules.find((m) => m.id === modId);
    if (!targetMod || targetMod.status === 'done') return; // Strictly preserve completed progress
    const updated = modules.filter((m) => m.id !== modId);
    setModules(updated);
    if (updated.length > 0) {
      setEstimatedMinutes(updated.reduce((s, m) => s + m.estimatedMinutes, 0));
    }
  };

  const handleSave = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!title.trim()) {
      setError(t('taskModal.errTitleEmpty'));
      return;
    }

    const cleanTaskPrefs = sanitizeSchedulingPreferences(schedulingPreferences);
    const resolved = resolveEffectivePreferences({
      categoryPreferences: selectedCategory?.defaultSchedulingPreferences,
      subcategoryPreferences: mergedSubcategoryPreferences,
      targetPreferences: parentTarget?.schedulingPreferences,
      targetSelectedDays: parentTarget?.selectedDays,
      taskPreferences: cleanTaskPrefs,
      legacyPreferredTimeOfDay: task.preferredTimeOfDay,
      legacyFlexibility: task.flexibility,
    });
    const blockingIssues = validatePreferenceContradictions(resolved.effective, {
      selfTargetId: parentTarget?.id,
      otherTargets: targets,
      dailyCapacityMinutes,
    }).filter((issue) => issue.severity === 'error');
    if (blockingIssues.length > 0) {
      setError(blockingIssues[0].message);
      return;
    }

    const firstWin = resolved.effective.preferredTimeWindows?.[0];
    const derivedPreferredTime: DailyTask['preferredTimeOfDay'] =
      firstWin === 'early_morning' || firstWin === 'morning'
        ? 'morning'
        : firstWin === 'afternoon'
        ? 'afternoon'
        : firstWin === 'evening' || firstWin === 'night'
        ? 'evening'
        : 'any';
    const derivedFlex: DailyTask['flexibility'] =
      resolved.effective.timeFlexibility === 'fixed_time' ? 'fixed' : 'flexible';

    setSaving(true);
    setError(null);
    try {
      // Strictly preserve completed progress minimum if existing task already completed more units
      const safeCompleted = Math.max(task.completedUnits || 0, Math.min(plannedUnits, completedUnits));
      await onSaveDetails(task.id, {
        title: title.trim(),
        description: description.trim(),
        notes: notes.trim(),
        ...(environmentCategoryId ? { environmentCategoryId } : {}),
        subcategoryId,
        subcategory: subcategory.trim(),
        priority,
        estimatedMinutes: Math.max(5, estimatedMinutes),
        energyRequirement,
        ...(dueDate ? { dueDate } : {}),
        measurementUnit,
        unitLabel: unitLabel.trim() || measurementUnit,
        plannedUnits,
        completedUnits: safeCompleted,
        modules,
        dependsOnTaskIds,
        schedulingPreferences: cleanTaskPrefs,
        preferredTimeOfDay: derivedPreferredTime,
        flexibility: derivedFlex,
      });
      onClose();
    } catch (err) {
      setError(err instanceof Error ? err.message : t('taskModal.errSaveFailed'));
    } finally {
      setSaving(false);
    }
  };

  const handleEnergyPartialSchedule = async () => {
    setSaving(true);
    setError(null);
    try {
      if (pendingModules.length >= 2 && selectedTodayModIds.size > 0 && selectedTodayModIds.size < pendingModules.length) {
        const todayMods = modules.filter((m) => m.status === 'done' || selectedTodayModIds.has(m.id));
        const backlogMods = modules.filter((m) => m.status !== 'done' && !selectedTodayModIds.has(m.id));
        const todayMins = Math.max(
          5,
          todayMods.filter((m) => m.status !== 'done').reduce((s, m) => s + m.estimatedMinutes, 0)
        );
        const backlogMins = Math.max(5, backlogMods.reduce((s, m) => s + m.estimatedMinutes, 0));
        await onSplitForEnergyUnits(task, [
          {
            dayDate: task.dayDate >= todayDate ? task.dayDate : todayDate,
            scheduledTime: task.scheduledTime || '09:00',
            timeBlock: task.timeBlock,
            estimatedMinutes: todayMins,
            plannedUnits: todayMods.length,
            titleSuffix: `(${todayMods.filter((m) => m.status !== 'done').length} mod today)`,
            modules: todayMods,
            status: 'pending',
          },
          {
            dayDate: task.dayDate >= todayDate ? task.dayDate : todayDate,
            scheduledTime: task.scheduledTime || '09:00',
            timeBlock: 'anytime',
            estimatedMinutes: backlogMins,
            plannedUnits: backlogMods.length,
            titleSuffix: `(Remaining ${backlogMods.length} mod backlog)`,
            modules: backlogMods,
            status: 'unscheduled',
          },
        ]);
        onClose();
        return;
      }

      if (remainingUnits >= 2 && partialUnitCountToday >= 1 && partialUnitCountToday < remainingUnits) {
        const backlogUnits = remainingUnits - partialUnitCountToday;
        const minsPerUnit = Math.max(5, Math.round(estimatedMinutes / Math.max(1, remainingUnits)));
        const todayMins = Math.max(5, minsPerUnit * partialUnitCountToday);
        const backlogMins = Math.max(5, estimatedMinutes - todayMins);
        await onSplitForEnergyUnits(task, [
          {
            dayDate: task.dayDate >= todayDate ? task.dayDate : todayDate,
            scheduledTime: task.scheduledTime || '09:00',
            timeBlock: task.timeBlock,
            estimatedMinutes: todayMins,
            plannedUnits: completedUnits + partialUnitCountToday,
            titleSuffix: `(${partialUnitCountToday} ${unitLabel} today)`,
            status: 'pending',
          },
          {
            dayDate: task.dayDate >= todayDate ? task.dayDate : todayDate,
            scheduledTime: task.scheduledTime || '09:00',
            timeBlock: 'anytime',
            estimatedMinutes: backlogMins,
            plannedUnits: backlogUnits,
            titleSuffix: `(Remaining ${backlogUnits} ${unitLabel})`,
            status: 'unscheduled',
          },
        ]);
        onClose();
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : t('taskModal.errSplitFailed'));
    } finally {
      setSaving(false);
    }
  };

  return (
    <div
      role="dialog"
      aria-modal="true"
      aria-labelledby="task-detail-title"
      className="fixed inset-0 z-50 flex items-center justify-center bg-slate-950/60 backdrop-blur-xs p-4 overflow-y-auto"
    >
      <div className="w-full max-w-2xl rounded-xl border border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-900 shadow-xl overflow-hidden my-auto">
        <div className="px-5 py-4 border-b border-slate-200 dark:border-slate-800 flex items-center justify-between gap-3">
          <div className="min-w-0">
            <h2
              id="task-detail-title"
              className="font-display text-base font-semibold text-slate-900 dark:text-slate-100 truncate"
            >
              {t('taskModal.heading')}
            </h2>
            <p className="text-xs font-mono tabular-nums text-slate-500 dark:text-slate-400">
              {t('taskModal.headerMeta', {
                done: completedUnits,
                planned: plannedUnits,
                unit: unitLabel,
                duration: formatMinutes(estimatedMinutes),
              })}
              {doneModulesCount > 0 ? t('taskModal.protectedModsSuffix', { count: doneModulesCount }) : ''}
            </p>
          </div>
          <button
            type="button"
            onClick={onClose}
            className="p-2 rounded-lg text-slate-400 hover:text-slate-700 dark:hover:text-slate-200 hover:bg-slate-100 dark:hover:bg-slate-800 cursor-pointer"
            aria-label={t('taskModal.closeAria')}
          >
            <X className="w-4 h-4" />
          </button>
        </div>

        <form onSubmit={handleSave} className="p-5 space-y-4 max-h-[82vh] overflow-y-auto">
          <div className="grid grid-cols-1 sm:grid-cols-12 gap-3">
            <div className="sm:col-span-6">
              <label className="block text-xs font-medium text-slate-600 dark:text-slate-400 mb-1">
                {t('taskModal.titleLabel')}
              </label>
              <input
                type="text"
                value={title}
                onChange={(e) => setTitle(e.target.value)}
                className="w-full rounded-lg border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-950 px-3 py-2 text-sm text-slate-900 dark:text-slate-100"
              />
            </div>
            <div className="sm:col-span-3">
              <label className="block text-xs font-medium text-slate-600 dark:text-slate-400 mb-1">
                {t('taskModal.environmentLabel')}
              </label>
              <select
                value={environmentCategoryId}
                onChange={(e) => {
                  const nextEnv = e.target.value;
                  setEnvironmentCategoryId(nextEnv);
                  if (selectedSubcategoryEntity && selectedSubcategoryEntity.categoryId !== nextEnv) {
                    setSubcategoryId('');
                    setSubcategory('');
                  }
                }}
                className="w-full rounded-lg border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-950 px-2.5 py-2 text-xs text-slate-900 dark:text-slate-100"
              >
                <option value="">{t('taskModal.defaultOpt')}</option>
                {activeEnvs.map((env) => (
                  <option key={env.id} value={env.id}>
                    {env.name}
                  </option>
                ))}
              </select>
            </div>
            <div className="sm:col-span-3">
              <label className="block text-xs font-medium text-slate-600 dark:text-slate-400 mb-1">
                {t('taskModal.subcategoryLabel')}
              </label>
              {availableSubcategories.length > 0 ? (
                <select
                  value={subcategoryId}
                  onChange={(e) => {
                    const nextId = e.target.value;
                    const picked = subcategories.find((s) => s.id === nextId);
                    setSubcategoryId(nextId);
                    setSubcategory(picked ? picked.name : '');
                    if (picked && !environmentCategoryId) {
                      setEnvironmentCategoryId(picked.categoryId);
                    }
                  }}
                  className="w-full rounded-lg border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-950 px-2.5 py-2 text-xs text-slate-900 dark:text-slate-100"
                >
                  <option value="">{t('taskModal.noneOpt')}</option>
                  {availableSubcategories.map((sub) => (
                    <option key={sub.id} value={sub.id}>
                      {sub.name}
                    </option>
                  ))}
                </select>
              ) : (
                <input
                  type="text"
                  maxLength={60}
                  value={subcategory}
                  onChange={(e) => {
                    setSubcategoryId('');
                    setSubcategory(e.target.value);
                  }}
                  placeholder={t('taskModal.optionalPlaceholder')}
                  className="w-full rounded-lg border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-950 px-2.5 py-2 text-xs text-slate-900 dark:text-slate-100"
                />
              )}
            </div>
          </div>

          <div className="grid grid-cols-2 sm:grid-cols-4 gap-3">
            <div>
              <label className="block text-xs font-medium text-slate-600 dark:text-slate-400 mb-1">
                {t('taskModal.priorityLabel')}
              </label>
              <select
                value={priority}
                onChange={(e) => setPriority(e.target.value as TargetPriority)}
                className="w-full rounded-lg border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-950 px-2.5 py-2 text-xs text-slate-900 dark:text-slate-100"
              >
                <option value="critical">{t('target.priorityCritical')}</option>
                <option value="high">{t('target.priorityHigh')}</option>
                <option value="medium">{t('target.priorityMedium')}</option>
                <option value="low">{t('target.priorityLow')}</option>
              </select>
            </div>
            <div>
              <label className="block text-xs font-medium text-slate-600 dark:text-slate-400 mb-1">
                {t('taskModal.durationMinLabel')}
              </label>
              <input
                type="number"
                min={5}
                max={720}
                step={5}
                value={estimatedMinutes}
                onChange={(e) => setEstimatedMinutes(Math.max(5, Number(e.target.value) || 30))}
                className="w-full font-mono tabular-nums rounded-lg border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-950 px-2.5 py-2 text-xs text-slate-900 dark:text-slate-100"
              />
            </div>
            <div>
              <label className="block text-xs font-medium text-slate-600 dark:text-slate-400 mb-1">
                {t('taskModal.energyReqShort')}
              </label>
              <select
                value={energyRequirement}
                onChange={(e) => setEnergyRequirement(e.target.value as EnergyRequirement)}
                className="w-full rounded-lg border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-950 px-2.5 py-2 text-xs text-slate-900 dark:text-slate-100"
              >
                <option value="deep_focus">{t('target.energyDeep')}</option>
                <option value="moderate_focus">{t('target.energyModerate')}</option>
                <option value="light">{t('taskModal.energyLightShort')}</option>
                <option value="low_energy">{t('target.energyLow')}</option>
              </select>
            </div>
            <div>
              <label className="block text-xs font-medium text-slate-600 dark:text-slate-400 mb-1">
                {t('taskModal.dueDateLabel')}
              </label>
              <input
                type="date"
                value={dueDate}
                onChange={(e) => setDueDate(e.target.value)}
                className="w-full font-mono tabular-nums rounded-lg border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-950 px-2.5 py-2 text-xs text-slate-900 dark:text-slate-100"
              />
            </div>
          </div>

          <div className="grid grid-cols-3 gap-3">
            <div>
              <label className="block text-xs font-medium text-slate-600 dark:text-slate-400 mb-1">
                {t('taskModal.measurementUnitLabel')}
              </label>
              <select
                value={measurementUnit}
                onChange={(e) => {
                  const u = e.target.value as TaskMeasurementUnit;
                  setMeasurementUnit(u);
                  if (u !== 'custom') setUnitLabel(u);
                }}
                className="w-full rounded-lg border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-950 px-2.5 py-2 text-xs text-slate-900 dark:text-slate-100"
              >
                {MEASUREMENT_UNITS.map((u) => (
                  <option key={u} value={u}>
                    {u}
                  </option>
                ))}
              </select>
            </div>
            <div>
              <label className="block text-xs font-medium text-slate-600 dark:text-slate-400 mb-1">
                {t('taskModal.plannedUnitsLabel', { unit: unitLabel })}
              </label>
              <input
                type="number"
                min={task.completedUnits || 0}
                max={10000}
                value={plannedUnits}
                onChange={(e) =>
                  setPlannedUnits(Math.max(task.completedUnits || 0, Number(e.target.value) || 0))
                }
                className="w-full font-mono tabular-nums rounded-lg border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-950 px-2.5 py-2 text-xs text-slate-900 dark:text-slate-100"
              />
            </div>
            <div>
              <label className="block text-xs font-medium text-slate-600 dark:text-slate-400 mb-1">
                {t('taskModal.completedUnitsLabel', { unit: unitLabel })}
              </label>
              <input
                type="number"
                min={task.completedUnits || 0}
                max={plannedUnits}
                value={completedUnits}
                onChange={(e) =>
                  setCompletedUnits(
                    Math.min(plannedUnits, Math.max(task.completedUnits || 0, Number(e.target.value) || 0))
                  )
                }
                className="w-full font-mono tabular-nums rounded-lg border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-950 px-2.5 py-2 text-xs text-slate-900 dark:text-slate-100"
              />
            </div>
          </div>

          <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
            <textarea
              rows={2}
              maxLength={400}
              value={description}
              onChange={(e) => setDescription(e.target.value)}
              placeholder={t('taskModal.descPlaceholder')}
              className="rounded-lg border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-950 px-3 py-2 text-xs text-slate-900 dark:text-slate-100 resize-none"
            />
            <textarea
              rows={2}
              maxLength={400}
              value={notes}
              onChange={(e) => setNotes(e.target.value)}
              placeholder={t('taskModal.notesPlaceholder')}
              className="rounded-lg border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-950 px-3 py-2 text-xs text-slate-900 dark:text-slate-100 resize-none"
            />
          </div>

          {/* Modules & Sub-Units Hierarchy */}
          <div className="rounded-xl border border-slate-200 dark:border-slate-800 bg-slate-50/70 dark:bg-slate-950/50 p-4 space-y-3">
            <div className="flex items-center justify-between gap-2">
              <div>
                <h3 className="text-xs font-semibold text-slate-900 dark:text-slate-100">
                  {t('taskModal.modulesHeading', { count: modules.length })}
                </h3>
                <p className="text-[11px] text-slate-500 dark:text-slate-400">
                  {t('taskModal.modulesHint')}
                </p>
              </div>
            </div>

            {modules.length > 0 && (
              <div className="space-y-2">
                {modules.map((m) => {
                  const isCompleted = m.status === 'done';
                  return (
                    <div
                      key={m.id}
                      className="rounded-lg border border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-900 px-3 py-2.5 space-y-2"
                    >
                      <div className="flex items-center justify-between gap-2">
                        <div className="flex items-center gap-2 min-w-0 flex-1">
                          <button
                            type="button"
                            onClick={() => handleToggleModuleStatus(m.id)}
                            className={`w-4 h-4 rounded border flex items-center justify-center shrink-0 cursor-pointer ${
                              isCompleted
                                ? 'bg-green-600 border-green-600 text-white'
                                : 'border-slate-300 dark:border-slate-600'
                            }`}
                            aria-label={`Toggle ${m.title}`}
                          >
                            {isCompleted && <Check className="w-3 h-3 stroke-[2.5]" />}
                          </button>
                          <input
                            type="text"
                            disabled={isCompleted}
                            value={m.title}
                            onChange={(e) =>
                              setModules((prev) =>
                                prev.map((x) => (x.id === m.id ? { ...x, title: e.target.value } : x))
                              )
                            }
                            className={`text-xs font-medium bg-transparent focus:outline-none flex-1 min-w-0 ${
                              isCompleted
                                ? 'line-through text-slate-400'
                                : 'text-slate-900 dark:text-slate-100'
                            }`}
                          />
                        </div>
                        <div className="flex items-center gap-2 shrink-0">
                          <span className="font-mono text-[11px] text-slate-500">
                            {m.estimatedMinutes}m
                          </span>
                          {isCompleted ? (
                            <span className="inline-flex items-center gap-1 text-[10px] font-mono text-emerald-600 dark:text-emerald-400">
                              <Lock className="w-3 h-3" /> {t('taskModal.savedBadge')}
                            </span>
                          ) : (
                            <button
                              type="button"
                              onClick={() => handleRemovePendingModule(m.id)}
                              className="p-1 text-slate-400 hover:text-red-600 cursor-pointer"
                              aria-label={`Remove module ${m.title}`}
                            >
                              <Trash2 className="w-3.5 h-3.5" />
                            </button>
                          )}
                        </div>
                      </div>

                      {m.units && m.units.length > 0 && (
                        <div className="pl-6 flex flex-wrap gap-2">
                          {m.units.map((u) => (
                            <button
                              key={u.id}
                              type="button"
                              onClick={() => handleToggleSubUnit(m.id, u.id)}
                              className={`text-[11px] px-2 py-0.5 rounded border cursor-pointer ${
                                u.status === 'done'
                                  ? 'border-emerald-300 dark:border-emerald-800 bg-emerald-50 dark:bg-emerald-950/30 text-emerald-700 dark:text-emerald-300 line-through'
                                  : 'border-slate-200 dark:border-slate-700 text-slate-600 dark:text-slate-300'
                              }`}
                            >
                              {u.title}
                            </button>
                          ))}
                        </div>
                      )}
                    </div>
                  );
                })}
              </div>
            )}

            <div className="flex flex-wrap items-center gap-2 pt-1">
              <input
                type="text"
                value={newModTitle}
                onChange={(e) => setNewModTitle(e.target.value)}
                placeholder={t('taskModal.addModPlaceholder')}
                className="flex-1 min-w-[160px] rounded-lg border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-900 px-2.5 py-1.5 text-xs text-slate-900 dark:text-slate-100"
              />
              <input
                type="number"
                min={5}
                max={360}
                step={5}
                value={newModMins}
                onChange={(e) => setNewModMins(Math.max(5, Number(e.target.value) || 20))}
                className="w-16 font-mono tabular-nums rounded-lg border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-900 px-2 py-1.5 text-xs text-slate-900 dark:text-slate-100"
                title={t('taskModal.durationMinLabel')}
              />
              <input
                type="number"
                min={0}
                max={20}
                value={newModSubUnitsCount}
                onChange={(e) => setNewModSubUnitsCount(Math.max(0, Number(e.target.value) || 0))}
                placeholder={t('taskModal.subUnitsPlaceholder')}
                className="w-20 font-mono tabular-nums rounded-lg border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-900 px-2 py-1.5 text-xs text-slate-900 dark:text-slate-100"
              />
              <button
                type="button"
                onClick={handleAddModule}
                disabled={!newModTitle.trim()}
                className="inline-flex items-center gap-1 px-2.5 py-1.5 text-xs font-medium rounded-lg border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-900 text-slate-700 dark:text-slate-200 hover:bg-slate-100 dark:hover:bg-slate-800 cursor-pointer disabled:opacity-40"
              >
                <Plus className="w-3.5 h-3.5" />
                <span>{t('taskModal.addModuleBtn')}</span>
              </button>
            </div>
          </div>

          {/* Energy-Based Partial Unit / Module Selection */}
          {(pendingModules.length >= 2 || remainingUnits >= 2) && !task.isDone && (
            <div className="rounded-xl border border-blue-200 dark:border-blue-900/60 bg-blue-50/50 dark:bg-blue-950/20 p-4 space-y-2.5">
              <div className="flex items-center gap-1.5 text-xs font-semibold text-blue-900 dark:text-blue-200">
                <Sparkles className="w-3.5 h-3.5" />
                <span>{t('taskModal.energySplitTitle')}</span>
              </div>
              {pendingModules.length >= 2 ? (
                <div className="space-y-2">
                  <p className="text-[11px] text-slate-600 dark:text-slate-300">
                    {t('taskModal.energySplitModHint')}
                  </p>
                  <div className="flex flex-wrap gap-2">
                    {pendingModules.map((m) => {
                      const checked = selectedTodayModIds.has(m.id);
                      return (
                        <button
                          key={m.id}
                          type="button"
                          onClick={() => {
                            setSelectedTodayModIds((prev) => {
                              const next = new Set(prev);
                              if (next.has(m.id)) next.delete(m.id);
                              else next.add(m.id);
                              return next;
                            });
                          }}
                          className={`text-xs px-2.5 py-1 rounded-lg border cursor-pointer ${
                            checked
                              ? 'border-blue-600 bg-blue-600 text-white'
                              : 'border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-900 text-slate-700 dark:text-slate-200'
                          }`}
                        >
                          {m.title} ({m.estimatedMinutes}m)
                        </button>
                      );
                    })}
                  </div>
                  <button
                    type="button"
                    disabled={
                      saving ||
                      selectedTodayModIds.size === 0 ||
                      selectedTodayModIds.size >= pendingModules.length
                    }
                    onClick={() => void handleEnergyPartialSchedule()}
                    className="px-3 py-1.5 text-xs font-medium rounded-lg bg-blue-600 text-white hover:bg-blue-500 cursor-pointer disabled:opacity-40"
                  >
                    {t('taskModal.scheduleSelectedBtn')}
                  </button>
                </div>
              ) : (
                <div className="flex flex-wrap items-center gap-2 text-xs">
                  <span className="text-slate-600 dark:text-slate-300">{t('taskModal.doWord')}</span>
                  <input
                    type="number"
                    min={1}
                    max={Math.max(1, remainingUnits - 1)}
                    value={partialUnitCountToday}
                    onChange={(e) =>
                      setPartialUnitCountToday(
                        Math.min(remainingUnits - 1, Math.max(1, Number(e.target.value) || 1))
                      )
                    }
                    className="w-16 font-mono tabular-nums rounded border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-900 px-2 py-1 text-xs"
                  />
                  <span className="text-slate-600 dark:text-slate-300">
                    {t('taskModal.ofRemainingToday', { remaining: remainingUnits, unit: unitLabel })}
                  </span>
                  <button
                    type="button"
                    disabled={saving}
                    onClick={() => void handleEnergyPartialSchedule()}
                    className="px-3 py-1.5 text-xs font-medium rounded-lg bg-blue-600 text-white hover:bg-blue-500 cursor-pointer disabled:opacity-40"
                  >
                    {t('taskModal.splitTodayBacklogBtn')}
                  </button>
                </div>
              )}
            </div>
          )}

          {/* Task Execution Dependencies */}
          <div className="rounded-xl border border-slate-200 dark:border-slate-800 bg-slate-50/70 dark:bg-slate-950/50 p-4 space-y-3">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <div>
                <h3 className="text-xs font-semibold text-slate-900 dark:text-slate-100 flex items-center gap-1.5">
                  <Link2 className="w-3.5 h-3.5 text-blue-600 dark:text-blue-400" />
                  <span>{t('taskModal.depsHeading', { count: dependsOnTaskIds.length })}</span>
                </h3>
                <p className="text-[11px] text-slate-500 dark:text-slate-400">
                  {t('taskModal.depsHint', { title: title || task.title })}
                </p>
              </div>
            </div>

            {dependsOnTaskIds.length > 0 && (
              <div className="space-y-1.5">
                {dependsOnTaskIds.map((depId) => {
                  const prereq = taskById.get(depId);
                  return (
                    <div
                      key={depId}
                      className="rounded-lg border border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-900 px-3 py-2 flex items-center justify-between gap-2 text-xs"
                    >
                      <div className="flex items-center gap-2 min-w-0">
                        <span
                          className={`px-1.5 py-0.5 rounded text-[10px] font-mono font-semibold shrink-0 ${
                            prereq?.isDone
                              ? 'bg-emerald-50 dark:bg-emerald-950/40 text-emerald-700 dark:text-emerald-300 border border-emerald-200 dark:border-emerald-800'
                              : 'bg-amber-50 dark:bg-amber-950/40 text-amber-700 dark:text-amber-300 border border-amber-200 dark:border-amber-800'
                          }`}
                        >
                          {prereq ? (prereq.isDone ? t('taskModal.depDoneBadge') : t('taskModal.depMustFinishBadge')) : t('taskModal.depMissingBadge')}
                        </span>
                        <span className="font-medium text-slate-800 dark:text-slate-100 truncate">
                          {prereq ? prereq.title : depId}
                        </span>
                        {prereq && (
                          <span className="font-mono text-[11px] text-slate-400 shrink-0">
                            {prereq.status === 'unscheduled'
                              ? t('taskModal.backlogWord')
                              : `${prereq.dayDate}${prereq.scheduledTime ? ` ${prereq.scheduledTime}` : ''}`}
                          </span>
                        )}
                      </div>
                      <button
                        type="button"
                        onClick={() =>
                          setDependsOnTaskIds((prev) => prev.filter((id) => id !== depId))
                        }
                        className="p-1 rounded text-slate-400 hover:text-red-600 cursor-pointer shrink-0"
                        aria-label={`Remove prerequisite ${prereq?.title || depId}`}
                      >
                        <X className="w-3.5 h-3.5" />
                      </button>
                    </div>
                  );
                })}
                <div className="flex flex-wrap items-center gap-1.5 pt-1 text-[11px] text-slate-500 dark:text-slate-400">
                  <span>{t('taskModal.orderPrefix')}</span>
                  {dependsOnTaskIds.map((depId, idx) => (
                    <React.Fragment key={depId}>
                      {idx > 0 && <span>+</span>}
                      <span className="px-1.5 py-0.5 rounded bg-slate-200/70 dark:bg-slate-800 text-slate-700 dark:text-slate-300 truncate max-w-[160px]">
                        {taskById.get(depId)?.title || depId}
                      </span>
                    </React.Fragment>
                  ))}
                  <ArrowRight className="w-3 h-3 text-blue-500 shrink-0" />
                  <span className="px-1.5 py-0.5 rounded bg-blue-50 dark:bg-blue-950/40 text-blue-700 dark:text-blue-300 font-medium truncate max-w-[180px]">
                    {title || task.title}
                  </span>
                </div>
              </div>
            )}

            {dependsOnTaskIds.length < 10 && allTasks.length > 1 && (
              <div className="space-y-2">
                <div className="relative">
                  <Search className="w-3.5 h-3.5 text-slate-400 absolute left-2.5 top-1/2 -translate-y-1/2 pointer-events-none" />
                  <input
                    type="text"
                    value={depSearch}
                    onChange={(e) => setDepSearch(e.target.value)}
                    placeholder={t('taskModal.searchDepPlaceholder')}
                    className="w-full pl-8 pr-3 py-1.5 rounded-lg border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-900 text-xs text-slate-900 dark:text-slate-100"
                  />
                </div>
                {selectableDependencyTasks.length > 0 && (
                  <div className="max-h-36 overflow-y-auto rounded-lg border border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-900 divide-y divide-slate-100 dark:divide-slate-800">
                    {selectableDependencyTasks.map((candidate) => {
                      const wouldCycle = cycleCandidateIds.has(candidate.id);
                      return (
                        <button
                          key={candidate.id}
                          type="button"
                          disabled={wouldCycle}
                          onClick={() => {
                            if (wouldCycle || dependsOnTaskIds.length >= 10) return;
                            setDependsOnTaskIds((prev) =>
                              prev.includes(candidate.id) ? prev : [...prev, candidate.id]
                            );
                          }}
                          className={`w-full px-3 py-1.5 text-left flex items-center justify-between gap-2 text-xs transition-colors ${
                            wouldCycle
                              ? 'opacity-45 cursor-not-allowed bg-slate-50 dark:bg-slate-950'
                              : 'hover:bg-blue-50/70 dark:hover:bg-blue-950/30 cursor-pointer'
                          }`}
                        >
                          <div className="min-w-0 flex items-center gap-2">
                            <Plus className="w-3 h-3 text-blue-600 dark:text-blue-400 shrink-0" />
                            <span className="truncate text-slate-800 dark:text-slate-100">
                              {candidate.title}
                            </span>
                          </div>
                          <span className="text-[10px] font-mono text-slate-500 dark:text-slate-400 shrink-0 flex items-center gap-1">
                            {wouldCycle ? (
                              <>
                                <AlertTriangle className="w-3 h-3 text-amber-500" />
                                {t('taskModal.wouldCycle')}
                              </>
                            ) : candidate.isDone ? (
                              t('taskModal.doneWord')
                            ) : candidate.status === 'unscheduled' ? (
                              t('taskModal.backlogWord')
                            ) : (
                              `${candidate.dayDate}${candidate.scheduledTime ? ` · ${candidate.scheduledTime}` : ''}`
                            )}
                          </span>
                        </button>
                      );
                    })}
                  </div>
                )}
              </div>
            )}

            {downstreamDependents.length > 0 && (
              <div className="pt-1 border-t border-slate-200 dark:border-slate-800 text-[11px] text-slate-600 dark:text-slate-300 flex flex-wrap items-center gap-1.5">
                <span className="font-medium text-slate-500 dark:text-slate-400">
                  {t('taskModal.tasksWaitingLabel')}
                </span>
                {downstreamDependents.map((dep) => (
                  <span
                    key={dep.id}
                    className="px-2 py-0.5 rounded bg-indigo-50 dark:bg-indigo-950/30 border border-indigo-200 dark:border-indigo-800 text-indigo-700 dark:text-indigo-300"
                  >
                    {dep.title}
                  </span>
                ))}
              </div>
            )}
          </div>

          {/* Schedule Rationale (when planned by scheduler) */}
          {task.scheduleExplanation && (
            <div className="rounded-lg border border-slate-200 dark:border-slate-800 bg-slate-50/70 dark:bg-slate-950/50 px-3.5 py-2.5 space-y-1">
              <p className="text-[11px] font-semibold text-slate-800 dark:text-slate-200">
                {t('taskModal.scheduleRationaleTitle', {
                  match: task.scheduleExplanation.preferenceMatch.replace(/_/g, ' '),
                })}
              </p>
              <p className="text-xs text-slate-600 dark:text-slate-300">
                {task.scheduleExplanation.summary}
              </p>
              {task.scheduleExplanation.appliedConstraints.length > 0 && (
                <p className="text-[11px] font-mono text-slate-500 dark:text-slate-400">
                  {task.scheduleExplanation.appliedConstraints.join(' · ')}
                </p>
              )}
            </div>
          )}

          {/* Task-Level Scheduling Preferences (with Category -> Subcategory -> Target Inheritance & Reset) */}
          <SchedulingPreferencesEditor
            mode="task"
            value={schedulingPreferences}
            onChange={setSchedulingPreferences}
            allTargets={targets}
            parentTarget={parentTarget}
            categoryPreferences={selectedCategory?.defaultSchedulingPreferences}
            categoryName={selectedCategory?.name}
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
            legacyPreferredTimeOfDay={task.preferredTimeOfDay}
            legacyFlexibility={task.flexibility}
            dailyCapacityMinutes={dailyCapacityMinutes}
          />

          {/* Location Trigger (Place Alarm) */}
          {onOpenPlaceAlarmModal && (
            <div className="rounded-xl border border-indigo-200 dark:border-indigo-900/60 bg-indigo-50/40 dark:bg-indigo-950/20 p-4 space-y-2.5">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <div className="flex items-center gap-1.5 text-xs font-semibold text-indigo-900 dark:text-indigo-200">
                  <MapPin className="w-3.5 h-3.5 text-indigo-600 dark:text-indigo-400" />
                  <span>{t('taskModal.locationTriggerTitle')}</span>
                </div>
                <button
                  type="button"
                  onClick={() => onOpenPlaceAlarmModal(task)}
                  className="inline-flex items-center gap-1 px-2.5 py-1 rounded-lg border border-indigo-300 dark:border-indigo-700 bg-white dark:bg-slate-900 text-xs font-medium text-indigo-700 dark:text-indigo-300 hover:bg-indigo-50 dark:hover:bg-indigo-950/40 cursor-pointer"
                >
                  <Plus className="w-3.5 h-3.5" />
                  <span>{t('taskModal.attachPlaceAlarmBtn')}</span>
                </button>
              </div>

              {linkedPlaceAlarms.length === 0 ? (
                <p className="text-[11px] text-slate-600 dark:text-slate-400">
                  {t('taskModal.noPlaceAlarmHint')}
                </p>
              ) : (
                <div className="space-y-2">
                  {linkedPlaceAlarms.map((alarm) => (
                    <div
                      key={alarm.id}
                      className="rounded-lg border border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-900 px-3 py-2 flex flex-wrap items-center justify-between gap-2"
                    >
                      <div className="min-w-0">
                        <p className="text-xs font-semibold text-slate-900 dark:text-slate-100 truncate">
                          {alarm.locationName}
                        </p>
                        <p className="text-[11px] text-slate-500 dark:text-slate-400">
                          {formatPlaceAlarmRuleSummary(alarm)} · {alarm.active ? t('taskModal.activeWord') : t('taskModal.pausedWord')}
                        </p>
                      </div>
                      <div className="flex items-center gap-1.5 shrink-0">
                        {onTogglePlaceAlarmActive && (
                          <button
                            type="button"
                            onClick={() => void onTogglePlaceAlarmActive(alarm.id, !alarm.active)}
                            className="px-2 py-1 rounded-md border border-slate-200 dark:border-slate-700 text-[11px] font-medium text-slate-700 dark:text-slate-200 hover:bg-slate-50 dark:hover:bg-slate-800 cursor-pointer"
                          >
                            {alarm.active ? t('taskModal.pauseBtn') : t('taskModal.resumeBtn')}
                          </button>
                        )}
                        <button
                          type="button"
                          onClick={() => onOpenPlaceAlarmModal(task, alarm)}
                          className="px-2 py-1 rounded-md border border-indigo-200 dark:border-indigo-800 text-[11px] font-medium text-indigo-700 dark:text-indigo-300 hover:bg-indigo-50 dark:hover:bg-indigo-950/40 cursor-pointer"
                        >
                          {t('taskModal.editBtn')}
                        </button>
                      </div>
                    </div>
                  ))}
                </div>
              )}
            </div>
          )}

          {error && (
            <p className="text-xs text-red-600 dark:text-red-400 border border-red-200 dark:border-red-900/50 bg-red-50 dark:bg-red-950/30 rounded-lg px-3 py-2">
              {error}
            </p>
          )}

          <div className="pt-2 border-t border-slate-200 dark:border-slate-800 flex flex-wrap items-center justify-between gap-2">
            <div className="flex flex-wrap items-center gap-2">
              <button
                type="button"
                disabled={saving}
                onClick={async () => {
                  await onMarkPartialComplete(task, completedUnits, modules);
                  onClose();
                }}
                className="px-3 py-2 text-xs font-medium rounded-lg border border-amber-300 dark:border-amber-800 text-amber-800 dark:text-amber-300 hover:bg-amber-50 dark:hover:bg-amber-950/30 cursor-pointer"
              >
                {t('task.markPartial')}
              </button>
              <button
                type="button"
                disabled={saving}
                onClick={async () => {
                  await onToggleDone(task);
                  onClose();
                }}
                className="inline-flex items-center gap-1.5 px-3 py-2 text-xs font-medium rounded-lg border border-emerald-300 dark:border-emerald-800 text-emerald-700 dark:text-emerald-300 hover:bg-emerald-50 dark:hover:bg-emerald-950/30 cursor-pointer"
              >
                <CheckCircle2 className="w-3.5 h-3.5" />
                <span>{task.isDone ? t('taskModal.reopenTaskBtn') : t('taskModal.markCompleteBtn')}</span>
              </button>
            </div>

            <div className="flex items-center gap-2">
              <button
                type="button"
                onClick={onClose}
                className="px-3.5 py-2 text-xs font-medium rounded-lg border border-slate-200 dark:border-slate-700 text-slate-600 dark:text-slate-300 cursor-pointer"
              >
                {t('target.cancelBtn')}
              </button>
              <button
                type="submit"
                disabled={saving}
                className="px-4 py-2 text-xs font-medium rounded-lg bg-slate-900 dark:bg-blue-600 text-white hover:bg-slate-800 dark:hover:bg-blue-500 cursor-pointer disabled:opacity-50"
              >
                {saving ? t('target.savingBtn') : t('target.saveChangesBtn')}
              </button>
            </div>
          </div>
        </form>
      </div>
    </div>
  );
}
