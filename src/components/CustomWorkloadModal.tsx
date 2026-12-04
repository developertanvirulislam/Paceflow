import React, { useEffect, useMemo, useState } from 'react';
import {
  AlertTriangle,
  ArrowRight,
  Calendar,
  CheckCircle2,
  Layers,
  ListTodo,
  Plus,
  Sparkles,
  X,
} from 'lucide-react';
import type { AvailabilityMode } from '../../shared/capacityEngine';
import { computeEffectiveClassSessions } from '../../shared/classRoutine';
import { inferEnvironmentIdForTask, resolveSubcategoryForItem } from '../../shared/environments';
import { addDaysToIsoDate } from '../../shared/sleepSchedule';
import { validateCustomWorkload } from '../services/apiClient';
import type {
  CalendarBusyBlockInput,
  ClassRoutine,
  ClassScheduleException,
  CustomTaskOverloadAlternative,
  CustomWorkloadValidationResponse,
  DailyTask,
  EnergyRequirement,
  EnvironmentCategory,
  MonthlyTarget,
  SleepOverride,
  SleepScheduleDay,
  SubcategoryEntity,
  TargetCategory,
  TargetPriority,
  TaskMeasurementUnit,
  TaskModule,
  TaskRecurrence,
  TimeBlock,
} from '../types';
import { getTaskScheduledTime } from '../utils/alarmUtils';
import { formatMinutes } from '../utils/dateUtils';
import { useI18n } from '../i18n';

interface CustomWorkloadModalProps {
  isOpen: boolean;
  initialDate: string;
  todayDate: string;
  monthKey: string;
  targets: MonthlyTarget[];
  tasks: DailyTask[];
  environmentCategories: EnvironmentCategory[];
  subcategories?: SubcategoryEntity[];
  classRoutines: ClassRoutine[];
  classExceptions: ClassScheduleException[];
  sleepSchedules: SleepScheduleDay[];
  sleepOverrides: SleepOverride[];
  externalBusyBlocks: CalendarBusyBlockInput[];
  dailyCapacityMinutes: number;
  weekendCapacityMinutes: number;
  availabilityMode?: AvailabilityMode;
  onCreateCustomTask: (input: {
    targetId?: string;
    monthKey?: string;
    dayDate: string;
    title: string;
    description?: string;
    notes?: string;
    category: TargetCategory;
    environmentCategoryId?: string;
    subcategoryId?: string;
    subcategory?: string;
    measurementUnit?: TaskMeasurementUnit;
    plannedUnits: number;
    unitLabel: string;
    estimatedMinutes: number;
    priority?: TargetPriority;
    energyRequirement?: EnergyRequirement;
    timeBlock?: TimeBlock;
    scheduledTime?: string;
    dueDate?: string;
    recurrence?: TaskRecurrence;
    modules?: TaskModule[];
    status?: 'pending' | 'unscheduled';
    rescheduleOtherTask?: {
      task: DailyTask;
      newDayDate: string;
      newScheduledTime: string;
    };
  }) => Promise<string | null>;
  onScheduleBacklogTask: (
    task: DailyTask,
    dayDate: string,
    scheduledTime: string,
    timeBlock?: TimeBlock
  ) => Promise<void>;
  onClose: () => void;
}

type AddSourceMode = 'new' | 'backlog' | 'target' | 'module';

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

export function CustomWorkloadModal({
  isOpen,
  initialDate,
  todayDate,
  monthKey,
  targets,
  tasks,
  environmentCategories,
  subcategories = [],
  classRoutines,
  classExceptions,
  sleepSchedules,
  sleepOverrides,
  externalBusyBlocks,
  dailyCapacityMinutes,
  weekendCapacityMinutes,
  availabilityMode = 'focus_budget',
  onCreateCustomTask,
  onScheduleBacklogTask,
  onClose,
}: CustomWorkloadModalProps) {
  const { language, t } = useI18n();
  const [sourceMode, setSourceMode] = useState<AddSourceMode>('new');
  const [selectedBacklogId, setSelectedBacklogId] = useState('');
  const [selectedModuleKey, setSelectedModuleKey] = useState('');

  const [dayDate, setDayDate] = useState(initialDate || todayDate);
  const [title, setTitle] = useState('');
  const [description, setDescription] = useState('');
  const [category, setCategory] = useState<TargetCategory>('skills');
  const [environmentCategoryId, setEnvironmentCategoryId] = useState('');
  const [subcategoryId, setSubcategoryId] = useState('');
  const [subcategory, setSubcategory] = useState('');
  const [targetId, setTargetId] = useState('general');
  const [priority, setPriority] = useState<TargetPriority>('high');
  const [estimatedMinutes, setEstimatedMinutes] = useState(45);
  const [energyRequirement, setEnergyRequirement] = useState<EnergyRequirement>('moderate_focus');
  const [scheduledTime, setScheduledTime] = useState('');
  const [dueDate, setDueDate] = useState('');
  const [measurementUnit, setMeasurementUnit] = useState<TaskMeasurementUnit>('units');
  const [plannedUnits, setPlannedUnits] = useState(1);
  const [unitLabel, setUnitLabel] = useState('units');
  const [notes, setNotes] = useState('');
  const [recurrenceFreq, setRecurrenceFreq] = useState<TaskRecurrence['frequency']>('none');

  const [validating, setValidating] = useState(false);
  const [validation, setValidation] = useState<CustomWorkloadValidationResponse | null>(null);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const tomorrowDate = useMemo(() => addDaysToIsoDate(todayDate, 1), [todayDate]);
  const activeEnvs = useMemo(
    () => environmentCategories.filter((c) => !c.archived),
    [environmentCategories]
  );
  const availableSubcategories = useMemo(
    () =>
      [...subcategories]
        .filter((s) => (!environmentCategoryId || s.categoryId === environmentCategoryId) && s.status === 'active')
        .sort((a, b) => a.sortOrder - b.sortOrder),
    [subcategories, environmentCategoryId]
  );
  const activeTargets = useMemo(
    () => targets.filter((t) => !t.paused),
    [targets]
  );
  const backlogTasks = useMemo(
    () => tasks.filter((t) => t.status === 'unscheduled' && !t.isDone),
    [tasks]
  );
  const availableModuleOptions = useMemo(() => {
    const items: Array<{ key: string; task: DailyTask; mod: TaskModule }> = [];
    for (const t of tasks) {
      if (t.isDone || !t.modules?.length) continue;
      for (const m of t.modules) {
        if (m.status !== 'done') {
          items.push({ key: `${t.id}::${m.id}`, task: t, mod: m });
        }
      }
    }
    return items;
  }, [tasks]);

  useEffect(() => {
    if (!isOpen) return;
    setDayDate(initialDate || todayDate);
    setSourceMode('new');
    setTitle('');
    setDescription('');
    setTargetId('general');
    setPriority('high');
    setEstimatedMinutes(45);
    setEnergyRequirement('moderate_focus');
    setScheduledTime('');
    setDueDate('');
    setMeasurementUnit('units');
    setPlannedUnits(1);
    setUnitLabel('units');
    setNotes('');
    setRecurrenceFreq('none');
    setSelectedBacklogId(backlogTasks[0]?.id || '');
    setSelectedModuleKey(availableModuleOptions[0]?.key || '');
    setEnvironmentCategoryId(activeEnvs[0]?.id || '');
    setSubcategoryId('');
    setSubcategory('');
    setValidation(null);
    setError(null);
  }, [isOpen, initialDate, todayDate]);

  const applyTargetPreset = (tid: string) => {
    setTargetId(tid);
    const tgt = activeTargets.find((t) => t.id === tid);
    if (!tgt) return;
    setCategory(tgt.category);
    setUnitLabel(tgt.unitLabel || 'units');
    const envId =
      tgt.environmentCategoryId || inferEnvironmentIdForTask({ category: tgt.category, title: tgt.title });
    setEnvironmentCategoryId(envId);
    const matchedSub = resolveSubcategoryForItem({
      subcategoryId: tgt.subcategoryId,
      subcategoryName: tgt.subcategory,
      categoryId: envId,
      subcategories,
    });
    setSubcategoryId(matchedSub?.id || tgt.subcategoryId || '');
    setSubcategory(matchedSub?.name || tgt.subcategory || '');
    if (tgt.energyRequirement) setEnergyRequirement(tgt.energyRequirement);
    if (tgt.dueDate) setDueDate(tgt.dueDate);
    if (!title.trim()) {
      setTitle(`${tgt.title} — Focused Session`);
    }
  };

  const applyModulePreset = (key: string) => {
    setSelectedModuleKey(key);
    const match = availableModuleOptions.find((x) => x.key === key);
    if (!match) return;
    setTitle(`${match.task.title}: ${match.mod.title}`);
    setDescription(match.mod.description || '');
    setCategory(match.task.category);
    setTargetId(match.task.targetId || 'general');
    const envId =
      match.task.environmentCategoryId ||
      inferEnvironmentIdForTask({ category: match.task.category, title: match.task.title });
    setEnvironmentCategoryId(envId);
    const matchedSub = resolveSubcategoryForItem({
      subcategoryId: match.task.subcategoryId,
      subcategoryName: match.task.subcategory,
      categoryId: envId,
      subcategories,
    });
    setSubcategoryId(matchedSub?.id || match.task.subcategoryId || '');
    setSubcategory(matchedSub?.name || match.task.subcategory || '');
    setEstimatedMinutes(Math.max(10, match.mod.estimatedMinutes));
    setEnergyRequirement(match.mod.energyRequirement || match.task.energyRequirement || 'moderate_focus');
    setPriority(match.mod.priority || match.task.priority || 'high');
    setPlannedUnits(1);
    setUnitLabel('modules');
    setMeasurementUnit('modules');
  };

  const selectedBacklogTask = useMemo(
    () => backlogTasks.find((t) => t.id === selectedBacklogId) || null,
    [backlogTasks, selectedBacklogId]
  );

  const runServerValidation = async (overrideDate?: string, overrideTime?: string) => {
    const checkDate = overrideDate || dayDate;
    const isBacklog = sourceMode === 'backlog' && selectedBacklogTask;
    const checkDuration = isBacklog ? selectedBacklogTask.estimatedMinutes : estimatedMinutes;
    const checkTitle = isBacklog ? selectedBacklogTask.title : title.trim() || 'Custom Task';
    const checkEnvId = isBacklog
      ? selectedBacklogTask.environmentCategoryId
      : environmentCategoryId || inferEnvironmentIdForTask({ category, title: checkTitle });
    const checkSubId = isBacklog
      ? selectedBacklogTask.subcategoryId
      : subcategoryId || undefined;
    const checkSubName = isBacklog
      ? selectedBacklogTask.subcategory
      : subcategory.trim() || undefined;
    const checkDue = isBacklog ? selectedBacklogTask.dueDate : dueDate || undefined;
    const checkTime = (overrideTime ?? scheduledTime).trim() || undefined;

    const horizonDates: string[] = [];
    for (let i = 0; i < 7; i++) {
      horizonDates.push(addDaysToIsoDate(checkDate, i));
    }

    const classSessions = computeEffectiveClassSessions({
      routines: classRoutines,
      exceptions: classExceptions,
      dates: horizonDates,
    });

    setValidating(true);
    setError(null);
    try {
      const res = await validateCustomWorkload({
        todayDate,
        dayDate: checkDate,
        title: checkTitle,
        estimatedMinutes: Math.max(5, checkDuration),
        plannedUnits: isBacklog ? selectedBacklogTask.plannedUnits : plannedUnits,
        startTime: checkTime,
        scheduledTime: checkTime,
        priority: isBacklog ? selectedBacklogTask.priority : priority,
        dueDate: checkDue,
        environmentCategoryId: checkEnvId,
        subcategoryId: checkSubId,
        subcategory: checkSubName,
        environmentCategories,
        subcategories,
        ignoreTaskId: isBacklog ? selectedBacklogTask.id : undefined,
        availableMinutes: dailyCapacityMinutes,
        weekendMinutes: weekendCapacityMinutes,
        availabilityMode,
        classSessions,
        classRoutines,
        classExceptions,
        sleepSchedules,
        sleepOverrides,
        externalBusyBlocks,
        existingTasks: tasks
          .filter((t) => t.status !== 'unscheduled' && t.status !== 'cancelled')
          .map((t) => ({
            id: t.id,
            targetId: t.targetId,
            dayDate: t.dayDate,
            title: t.title,
            estimatedMinutes: t.estimatedMinutes,
            scheduledTime: getTaskScheduledTime(t),
            timeBlock: t.timeBlock,
            environmentCategoryId: t.environmentCategoryId,
            subcategoryId: t.subcategoryId,
            subcategory: t.subcategory,
            isDone: t.isDone,
            status: t.status,
            locked: t.locked,
            priority: t.priority,
            dueDate: t.dueDate,
            dependsOnTaskIds: t.dependsOnTaskIds,
            preferredTimeOfDay: t.preferredTimeOfDay,
            flexibility: t.flexibility,
            schedulingPreferences: t.schedulingPreferences,
          })),
        candidateDates: horizonDates,
      });
      setValidation(res);
      return res;
    } catch (err) {
      setError(err instanceof Error ? err.message : t('customWork.errCapacityCheck'));
      return null;
    } finally {
      setValidating(false);
    }
  };

  if (!isOpen) return null;

  const commitCreation = async (opts: {
    targetDate: string;
    targetTime?: string;
    asBacklog?: boolean;
    rescheduleOther?: CustomTaskOverloadAlternative;
  }) => {
    setSaving(true);
    setError(null);
    try {
      if (sourceMode === 'backlog' && selectedBacklogTask) {
        if (!opts.asBacklog) {
          await onScheduleBacklogTask(
            selectedBacklogTask,
            opts.targetDate,
            opts.targetTime || validation?.suggestedStartTime || '09:00'
          );
        }
        onClose();
        return;
      }

      const otherTask = opts.rescheduleOther?.targetTaskId
        ? tasks.find((t) => t.id === opts.rescheduleOther?.targetTaskId)
        : undefined;

      await onCreateCustomTask({
        targetId: targetId || 'general',
        monthKey: opts.targetDate.slice(0, 7) || monthKey,
        dayDate: opts.targetDate,
        title: title.trim() || 'Custom Activity',
        description: description.trim() || undefined,
        notes: notes.trim() || undefined,
        category,
        environmentCategoryId:
          environmentCategoryId ||
          inferEnvironmentIdForTask({ category, title: title.trim() || 'Custom' }),
        ...(subcategoryId ? { subcategoryId } : {}),
        ...(subcategory.trim() ? { subcategory: subcategory.trim() } : {}),
        measurementUnit,
        plannedUnits: Math.max(0, Number(plannedUnits) || 0),
        unitLabel: unitLabel.trim() || measurementUnit,
        estimatedMinutes: Math.max(5, Number(estimatedMinutes) || 30),
        priority,
        energyRequirement,
        scheduledTime: opts.targetTime || validation?.suggestedStartTime || scheduledTime || undefined,
        dueDate: dueDate || undefined,
        recurrence:
          recurrenceFreq !== 'none' ? { frequency: recurrenceFreq } : undefined,
        status: opts.asBacklog ? 'unscheduled' : 'pending',
        ...(otherTask && opts.rescheduleOther?.targetTaskNewDate && opts.rescheduleOther?.targetTaskNewTime
          ? {
              rescheduleOtherTask: {
                task: otherTask,
                newDayDate: opts.rescheduleOther.targetTaskNewDate,
                newScheduledTime: opts.rescheduleOther.targetTaskNewTime,
              },
            }
          : {}),
      });
      onClose();
    } catch (err) {
      setError(err instanceof Error ? err.message : t('customWork.errSaveFailed'));
    } finally {
      setSaving(false);
    }
  };

  const handlePrimarySubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (sourceMode !== 'backlog' && !title.trim()) {
      setError(t('customWork.errTitleReq'));
      return;
    }
    if (sourceMode === 'backlog' && !selectedBacklogTask) {
      setError(t('customWork.errBacklogReq'));
      return;
    }
    const res = await runServerValidation();
    if (!res) return;
    if (res.canScheduleDirectly && res.conflicts.length === 0) {
      await commitCreation({
        targetDate: res.dayDate,
        targetTime: scheduledTime.trim() || res.suggestedStartTime,
      });
    }
  };

  const handleApplyAlternative = async (alt: CustomTaskOverloadAlternative) => {
    if (alt.kind === 'save_as_backlog') {
      await commitCreation({ targetDate: dayDate, asBacklog: true });
      return;
    }
    if (alt.kind === 'move_new_to_another_day' && alt.suggestedDate) {
      await commitCreation({
        targetDate: alt.suggestedDate,
        targetTime: alt.suggestedStartTime || '09:00',
      });
      return;
    }
    if (alt.kind === 'move_other_task') {
      await commitCreation({
        targetDate: dayDate,
        targetTime: scheduledTime.trim() || validation?.suggestedStartTime || '09:00',
        rescheduleOther: alt,
      });
      return;
    }
    if (alt.kind === 'split_new_task' && alt.splitSessions && alt.splitSessions.length >= 2) {
      setSaving(true);
      try {
        for (let i = 0; i < alt.splitSessions.length; i++) {
          const s = alt.splitSessions[i];
          await onCreateCustomTask({
            targetId: targetId || 'general',
            monthKey: s.dayDate.slice(0, 7),
            dayDate: s.dayDate,
            title: `${title.trim() || 'Custom Task'} (Part ${i + 1}/${alt.splitSessions.length})`,
            description: description.trim() || undefined,
            notes: notes.trim() || undefined,
            category,
            environmentCategoryId:
              environmentCategoryId || inferEnvironmentIdForTask({ category, title }),
            ...(subcategoryId ? { subcategoryId } : {}),
            ...(subcategory.trim() ? { subcategory: subcategory.trim() } : {}),
            measurementUnit,
            plannedUnits: Math.max(1, Math.round(plannedUnits / alt.splitSessions.length)),
            unitLabel: unitLabel.trim() || measurementUnit,
            estimatedMinutes: s.estimatedMinutes,
            priority,
            energyRequirement,
            scheduledTime: s.startTime,
            dueDate: dueDate || undefined,
            status: 'pending',
          });
        }
        onClose();
      } finally {
        setSaving(false);
      }
    }
  };

  return (
    <div
      role="dialog"
      aria-modal="true"
      aria-labelledby="custom-workload-title"
      className="fixed inset-0 z-50 flex items-center justify-center bg-slate-950/60 backdrop-blur-xs p-4 overflow-y-auto"
    >
      <div className="w-full max-w-2xl rounded-xl border border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-900 shadow-xl overflow-hidden my-auto">
        <div className="px-5 py-4 border-b border-slate-200 dark:border-slate-800 flex items-center justify-between gap-3">
          <div>
            <h2
              id="custom-workload-title"
              className="font-display text-base font-semibold text-slate-900 dark:text-slate-100"
            >
              {t('customWork.title')}
            </h2>
            <p className="text-xs text-slate-500 dark:text-slate-400">
              {t('customWork.subtitle')}
            </p>
          </div>
          <button
            type="button"
            onClick={onClose}
            className="p-2 rounded-lg text-slate-400 hover:text-slate-700 dark:hover:text-slate-200 hover:bg-slate-100 dark:hover:bg-slate-800 cursor-pointer"
            aria-label={t('customWork.closeAria')}
          >
            <X className="w-4 h-4" />
          </button>
        </div>

        <form onSubmit={handlePrimarySubmit} className="p-5 space-y-4 max-h-[82vh] overflow-y-auto">
          {/* Source Mode Switcher */}
          <div className="grid grid-cols-2 sm:grid-cols-4 gap-1 p-1 bg-slate-100 dark:bg-slate-950 border border-slate-200 dark:border-slate-800 rounded-lg">
            {(
              [
                ['new', t('customWork.tabNew'), Plus],
                ['backlog', t('customWork.tabBacklog', { count: backlogTasks.length }), ListTodo],
                ['target', t('customWork.tabGoal'), Layers],
                ['module', t('customWork.tabModule', { count: availableModuleOptions.length }), Sparkles],
              ] as const
            ).map(([id, label, Icon]) => (
              <button
                key={id}
                type="button"
                onClick={() => {
                  setSourceMode(id);
                  setValidation(null);
                  setError(null);
                }}
                className={`inline-flex items-center justify-center gap-1.5 py-2 px-2 text-xs font-medium rounded-md transition-colors cursor-pointer ${
                  sourceMode === id
                    ? 'bg-white dark:bg-slate-800 text-slate-900 dark:text-slate-100 shadow-xs'
                    : 'text-slate-600 dark:text-slate-400'
                }`}
              >
                <Icon className="w-3.5 h-3.5 shrink-0" />
                <span className="truncate">{label}</span>
              </button>
            ))}
          </div>

          {/* Target Day Selector */}
          <div className="flex flex-wrap items-center gap-2">
            <span className="text-xs font-medium text-slate-600 dark:text-slate-400">{t('customWork.scheduleDateLabel')}</span>
            <button
              type="button"
              onClick={() => {
                setDayDate(todayDate);
                setValidation(null);
              }}
              className={`px-2.5 py-1.5 text-xs rounded-lg border cursor-pointer ${
                dayDate === todayDate
                  ? 'border-slate-900 dark:border-blue-500 bg-slate-900 dark:bg-blue-600 text-white'
                  : 'border-slate-200 dark:border-slate-700 text-slate-700 dark:text-slate-200'
              }`}
            >
              {t('customWork.todayBtn')}
            </button>
            <button
              type="button"
              onClick={() => {
                setDayDate(tomorrowDate);
                setValidation(null);
              }}
              className={`px-2.5 py-1.5 text-xs rounded-lg border cursor-pointer ${
                dayDate === tomorrowDate
                  ? 'border-slate-900 dark:border-blue-500 bg-slate-900 dark:bg-blue-600 text-white'
                  : 'border-slate-200 dark:border-slate-700 text-slate-700 dark:text-slate-200'
              }`}
            >
              {t('customWork.tomorrowBtn')}
            </button>
            <input
              type="date"
              value={dayDate}
              onChange={(e) => {
                setDayDate(e.target.value);
                setValidation(null);
              }}
              className="font-mono tabular-nums rounded-lg border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-950 px-2.5 py-1.5 text-xs text-slate-900 dark:text-slate-100"
            />
          </div>

          {sourceMode === 'backlog' ? (
            <div className="space-y-3">
              <label className="block text-xs font-medium text-slate-600 dark:text-slate-400">
                {t('customWork.pickBacklogLabel')}
              </label>
              {backlogTasks.length === 0 ? (
                <p className="text-xs text-slate-500 dark:text-slate-400 rounded-lg border border-slate-200 dark:border-slate-800 p-4">
                  {t('customWork.emptyBacklog')}
                </p>
              ) : (
                <select
                  value={selectedBacklogId}
                  onChange={(e) => {
                    setSelectedBacklogId(e.target.value);
                    setValidation(null);
                  }}
                  className="w-full rounded-lg border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-950 px-3 py-2 text-sm text-slate-900 dark:text-slate-100"
                >
                  {backlogTasks.map((tItem) => (
                    <option key={tItem.id} value={tItem.id}>
                      {tItem.title} ({formatMinutes(tItem.estimatedMinutes)} · {tItem.priority ? t(`priority.${tItem.priority}`) : t('priority.medium')})
                    </option>
                  ))}
                </select>
              )}
              <div>
                <label className="block text-xs font-medium text-slate-600 dark:text-slate-400 mb-1">
                  {t('customWork.startTimeOptLong')}
                </label>
                <input
                  type="time"
                  value={scheduledTime}
                  onChange={(e) => {
                    setScheduledTime(e.target.value);
                    setValidation(null);
                  }}
                  className="font-mono tabular-nums rounded-lg border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-950 px-3 py-2 text-xs text-slate-900 dark:text-slate-100"
                />
              </div>
            </div>
          ) : (
            <div className="space-y-4">
              {sourceMode === 'target' && (
                <div>
                  <label className="block text-xs font-medium text-slate-600 dark:text-slate-400 mb-1">
                    {t('customWork.selectGoalLabel')}
                  </label>
                  <select
                    value={targetId}
                    onChange={(e) => applyTargetPreset(e.target.value)}
                    className="w-full rounded-lg border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-950 px-3 py-2 text-sm text-slate-900 dark:text-slate-100"
                  >
                    <option value="general">{t('customWork.standaloneGoalOpt')}</option>
                    {activeTargets.map((tgt) => (
                      <option key={tgt.id} value={tgt.id}>
                        {tgt.title} {t('customWork.remainingUnitsOpt', { count: Math.max(0, tgt.totalUnits - tgt.completedUnits), unit: tgt.unitLabel })}
                      </option>
                    ))}
                  </select>
                </div>
              )}

              {sourceMode === 'module' && (
                <div>
                  <label className="block text-xs font-medium text-slate-600 dark:text-slate-400 mb-1">
                    {t('customWork.pickModuleLabel')}
                  </label>
                  {availableModuleOptions.length === 0 ? (
                    <p className="text-xs text-slate-500 dark:text-slate-400">
                      {t('customWork.noPendingModules')}
                    </p>
                  ) : (
                    <select
                      value={selectedModuleKey}
                      onChange={(e) => applyModulePreset(e.target.value)}
                      className="w-full rounded-lg border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-950 px-3 py-2 text-sm text-slate-900 dark:text-slate-100"
                    >
                      {availableModuleOptions.map((item) => (
                        <option key={item.key} value={item.key}>
                          {item.task.title} → {item.mod.title} ({item.mod.estimatedMinutes}{language === 'bn' ? 'মি' : 'm'})
                        </option>
                      ))}
                    </select>
                  )}
                </div>
              )}

              <div className="grid grid-cols-1 sm:grid-cols-12 gap-3">
                <div className="sm:col-span-6">
                  <label className="block text-xs font-medium text-slate-600 dark:text-slate-400 mb-1">
                    {t('customWork.taskTitleLabel')}
                  </label>
                  <input
                    type="text"
                    value={title}
                    onChange={(e) => {
                      setTitle(e.target.value);
                      setValidation(null);
                    }}
                    placeholder={t('customWork.taskTitlePlaceholder')}
                    className="w-full rounded-lg border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-950 px-3 py-2 text-sm text-slate-900 dark:text-slate-100 focus:outline-none focus:ring-2 focus:ring-blue-600"
                  />
                </div>
                <div className="sm:col-span-3">
                  <label className="block text-xs font-medium text-slate-600 dark:text-slate-400 mb-1">
                    {t('customWork.categoryLabel')}
                  </label>
                  <select
                    value={environmentCategoryId}
                    onChange={(e) => {
                      setEnvironmentCategoryId(e.target.value);
                      setSubcategoryId('');
                      setSubcategory('');
                      setValidation(null);
                    }}
                    className="w-full rounded-lg border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-950 px-2.5 py-2 text-xs text-slate-900 dark:text-slate-100"
                  >
                    <option value="">{t('customWork.autoDetectOpt')}</option>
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
                  <select
                    value={subcategoryId}
                    onChange={(e) => {
                      const nextId = e.target.value;
                      const picked = subcategories.find((s) => s.id === nextId);
                      setSubcategoryId(nextId);
                      setSubcategory(picked ? picked.name : '');
                      setValidation(null);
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
                    onChange={(e) => {
                      setEstimatedMinutes(Math.max(5, Number(e.target.value) || 30));
                      setValidation(null);
                    }}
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
                    {t('customWork.startTimeShort')}
                  </label>
                  <input
                    type="time"
                    value={scheduledTime}
                    onChange={(e) => {
                      setScheduledTime(e.target.value);
                      setValidation(null);
                    }}
                    className="w-full font-mono tabular-nums rounded-lg border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-950 px-2.5 py-2 text-xs text-slate-900 dark:text-slate-100"
                  />
                </div>
              </div>

              <div className="grid grid-cols-2 sm:grid-cols-4 gap-3">
                <div>
                  <label className="block text-xs font-medium text-slate-600 dark:text-slate-400 mb-1">
                    {t('customWork.unitTypeLabel')}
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
                    {t('customWork.quantityLabel')}
                  </label>
                  <input
                    type="number"
                    min={0}
                    max={10000}
                    value={plannedUnits}
                    onChange={(e) => setPlannedUnits(Math.max(0, Number(e.target.value) || 0))}
                    className="w-full font-mono tabular-nums rounded-lg border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-950 px-2.5 py-2 text-xs text-slate-900 dark:text-slate-100"
                  />
                </div>
                <div>
                  <label className="block text-xs font-medium text-slate-600 dark:text-slate-400 mb-1">
                    {t('customWork.deadlineOpt')}
                  </label>
                  <input
                    type="date"
                    value={dueDate}
                    onChange={(e) => setDueDate(e.target.value)}
                    className="w-full font-mono tabular-nums rounded-lg border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-950 px-2.5 py-2 text-xs text-slate-900 dark:text-slate-100"
                  />
                </div>
                <div>
                  <label className="block text-xs font-medium text-slate-600 dark:text-slate-400 mb-1">
                    {t('customWork.recurrenceLabel')}
                  </label>
                  <select
                    value={recurrenceFreq}
                    onChange={(e) =>
                      setRecurrenceFreq(e.target.value as TaskRecurrence['frequency'])
                    }
                    className="w-full rounded-lg border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-950 px-2.5 py-2 text-xs text-slate-900 dark:text-slate-100"
                  >
                    <option value="none">{t('customWork.recOneTime')}</option>
                    <option value="daily">{t('customWork.recDaily')}</option>
                    <option value="weekdays">{t('customWork.recWeekdays')}</option>
                    <option value="weekly">{t('customWork.recWeekly')}</option>
                  </select>
                </div>
              </div>

              <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                <input
                  type="text"
                  maxLength={400}
                  value={description}
                  onChange={(e) => setDescription(e.target.value)}
                  placeholder={t('customWork.descPlaceholder')}
                  className="rounded-lg border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-950 px-3 py-2 text-xs text-slate-900 dark:text-slate-100"
                />
                <input
                  type="text"
                  maxLength={400}
                  value={notes}
                  onChange={(e) => setNotes(e.target.value)}
                  placeholder={t('customWork.notesPlaceholder')}
                  className="rounded-lg border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-950 px-3 py-2 text-xs text-slate-900 dark:text-slate-100"
                />
              </div>
            </div>
          )}

          {/* Validation & Overload Resolution Panel */}
          {validation && (
            <div
              className={`rounded-xl border p-4 space-y-3 ${
                validation.canScheduleDirectly && validation.conflicts.length === 0
                  ? 'border-emerald-200 dark:border-emerald-900/60 bg-emerald-50/60 dark:bg-emerald-950/20'
                  : 'border-amber-200 dark:border-amber-900/60 bg-amber-50/70 dark:bg-amber-950/25'
              }`}
            >
              <div className="flex flex-wrap items-center justify-between gap-2 text-xs">
                <span className="inline-flex items-center gap-1.5 font-semibold text-slate-900 dark:text-slate-100">
                  {validation.canScheduleDirectly && validation.conflicts.length === 0 ? (
                    <CheckCircle2 className="w-4 h-4 text-emerald-600 dark:text-emerald-400" />
                  ) : (
                    <AlertTriangle className="w-4 h-4 text-amber-600 dark:text-amber-400" />
                  )}
                  <span>
                    {validation.canScheduleDirectly && validation.conflicts.length === 0
                      ? t('customWork.fitsCleanly', { date: validation.dayDate, time: validation.suggestedStartTime })
                      : validation.overloadMinutes > 0
                      ? t('customWork.capacityExceeded', { amount: formatMinutes(validation.overloadMinutes) })
                      : t('customWork.conflictDetected')}
                  </span>
                </span>
                <span className="font-mono tabular-nums text-slate-600 dark:text-slate-300">
                  {validation.usedMinutesBefore}{language === 'bn' ? 'মি' : 'm'} → {validation.usedMinutesAfter}{language === 'bn' ? 'মি' : 'm'} /{' '}
                  {validation.dailyCapacityMinutes}{language === 'bn' ? 'মি' : 'm'}
                </span>
              </div>

              {validation.conflicts.map((c, idx) => (
                <p key={idx} className="text-xs text-amber-800 dark:text-amber-200">
                  {t('customWork.conflictLine', { type: c.type, title: c.title, start: c.startTime, end: c.endTime })}
                </p>
              ))}
              {validation.deadlineWarnings.map((w, idx) => (
                <p key={idx} className="text-xs text-amber-800 dark:text-amber-200">
                  {w}
                </p>
              ))}
              {validation.recurrenceWarnings?.map((w, idx) => (
                <p key={`rec-${idx}`} className="text-xs text-amber-800 dark:text-amber-200">
                  {w}
                </p>
              ))}

              {(!validation.canScheduleDirectly || validation.conflicts.length > 0) &&
                validation.alternatives.length > 0 && (
                  <div className="space-y-2 pt-1">
                    <p className="text-[11px] font-semibold text-slate-700 dark:text-slate-300">
                      {t('customWork.chooseResolution')}
                    </p>
                    <div className="grid grid-cols-1 gap-2">
                      {validation.alternatives.map((alt, idx) => (
                        <button
                          key={`${alt.kind}-${idx}`}
                          type="button"
                          disabled={saving}
                          onClick={() => void handleApplyAlternative(alt)}
                          className="text-left rounded-lg border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-900 px-3 py-2.5 hover:bg-slate-50 dark:hover:bg-slate-800 transition-colors cursor-pointer flex items-center justify-between gap-3"
                        >
                          <div>
                            <p className="text-xs font-semibold text-slate-900 dark:text-slate-100">
                              {alt.label}
                            </p>
                            <p className="text-[11px] text-slate-500 dark:text-slate-400">
                              {alt.description}
                            </p>
                          </div>
                          <ArrowRight className="w-4 h-4 text-blue-600 dark:text-blue-400 shrink-0" />
                        </button>
                      ))}
                    </div>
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
            <div className="flex items-center gap-2">
              <button
                type="button"
                disabled={validating || saving}
                onClick={() => void runServerValidation()}
                className="inline-flex items-center gap-1.5 px-3 py-2 text-xs font-medium rounded-lg border border-slate-200 dark:border-slate-700 text-slate-700 dark:text-slate-200 hover:bg-slate-50 dark:hover:bg-slate-800 cursor-pointer"
              >
                <Calendar className="w-3.5 h-3.5" />
                <span>{validating ? t('customWork.checkingBtn') : t('customWork.checkFitBtn')}</span>
              </button>
              {sourceMode !== 'backlog' && (
                <button
                  type="button"
                  disabled={saving || !title.trim()}
                  onClick={() => void commitCreation({ targetDate: dayDate, asBacklog: true })}
                  className="px-3 py-2 text-xs font-medium rounded-lg border border-slate-200 dark:border-slate-700 text-slate-600 dark:text-slate-300 hover:bg-slate-50 dark:hover:bg-slate-800 cursor-pointer disabled:opacity-50"
                >
                  {t('customWork.saveToBacklogBtn')}
                </button>
              )}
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
                disabled={saving || validating}
                className="px-4 py-2 text-xs font-medium rounded-lg bg-slate-900 dark:bg-blue-600 text-white hover:bg-slate-800 dark:hover:bg-blue-500 cursor-pointer disabled:opacity-50"
              >
                {saving
                  ? t('target.savingBtn')
                  : sourceMode === 'backlog'
                  ? t('customWork.scheduleBacklogBtn')
                  : t('customWork.addTaskBtn')}
              </button>
            </div>
          </div>
        </form>
      </div>
    </div>
  );
}
