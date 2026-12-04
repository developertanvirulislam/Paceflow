import React, { useMemo, useState } from 'react';
import {
  Archive,
  ArrowDown,
  ArrowUp,
  Calendar,
  Check,
  ChevronDown,
  ChevronUp,
  Edit3,
  GitMerge,
  Layers,
  PauseCircle,
  PlayCircle,
  Plus,
  RotateCcw,
  Sparkles,
  Trash2,
  X,
} from 'lucide-react';
import { type WeekdayNumber } from '../../shared/classRoutine';
import {
  ENERGY_TIER_LABELS,
  inferEnvironmentIdForTask,
  type EnergyTier,
  type EnvironmentCategory,
  type EnvironmentColorToken,
} from '../../shared/environments';
import {
  RECURRENCE_TYPE_LABELS,
  SUBCATEGORY_STATUS_LABELS,
  VALID_RECURRENCE_TYPES,
  formatRecurrenceSummary,
  getNextMatchingDates,
  sanitizeRecurrenceConfig,
  validateRecurrenceConfig,
  type CustomRecurrenceRule,
  type RecurrenceConfig,
  type RecurrenceType,
  type SubcategoryEntity,
  type SubcategoryStatus,
} from '../../shared/recurrenceEngine';
import type { DailyTask, MonthlyTarget, SchedulingPreferences, TargetPriority } from '../types';
import {
  ENVIRONMENT_COLOR_TOKENS,
  getEnvironmentStyle,
} from '../utils/environmentStyles';
import { SchedulingPreferencesEditor } from './SchedulingPreferencesEditor';

interface EnvironmentCategoriesViewProps {
  todayDate: string;
  environmentCategories: EnvironmentCategory[];
  subcategories: SubcategoryEntity[];
  targets: MonthlyTarget[];
  tasks: DailyTask[];
  onSaveCategory: (input: {
    id?: string;
    name: string;
    description: string;
    subcategories: string[];
    color: EnvironmentColorToken;
    icon?: string;
    defaultSessionMinutes: number;
    defaultEnergyTier: EnergyTier;
    defaultSchedulingPreferences?: SchedulingPreferences;
    sortOrder?: number;
    archived?: boolean;
  }) => Promise<string | null>;
  onArchiveCategory: (categoryId: string, archived: boolean) => Promise<void>;
  onReorderCategories: (orderedIds: string[]) => Promise<void>;
  onDeleteCategory: (categoryId: string, reassignToCategoryId?: string) => Promise<void>;
  onMergeCategories: (sourceCategoryId: string, targetCategoryId: string) => Promise<void>;
  onAssignLegacyItems: (params: {
    taskAssignments?: Array<{
      taskId: string;
      environmentCategoryId: string;
      subcategoryId?: string;
      subcategory?: string;
    }>;
    targetAssignments?: Array<{
      targetId: string;
      environmentCategoryId: string;
      subcategoryId?: string;
      subcategory?: string;
    }>;
  }) => Promise<void>;
  onSaveSubcategory: (input: {
    id?: string;
    categoryId: string;
    name: string;
    description?: string;
    icon?: string;
    color?: EnvironmentColorToken;
    sortOrder?: number;
    recurrenceType: RecurrenceType;
    recurrenceConfig: RecurrenceConfig;
    startDate?: string;
    endDate?: string;
    schedulingPreferences?: SchedulingPreferences;
    priority?: TargetPriority;
    status: SubcategoryStatus;
    customInstructions?: string;
  }) => Promise<string | null>;
  onToggleSubcategoryStatus: (subcategoryId: string, status: SubcategoryStatus) => Promise<void>;
  onReorderSubcategories: (categoryId: string, orderedIds: string[]) => Promise<void>;
  onDeleteSubcategorySafely: (
    subcategoryId: string,
    options?: { reassignToSubcategoryId?: string; archiveInstead?: boolean }
  ) => Promise<void>;
}

const COLOR_OPTIONS: EnvironmentColorToken[] = [
  'indigo',
  'sky',
  'amber',
  'emerald',
  'violet',
  'rose',
  'teal',
  'lime',
  'slate',
];

const ENERGY_OPTIONS: EnergyTier[] = [
  'deep_focus',
  'moderate_focus',
  'light',
  'low_energy',
];

const WEEKDAY_BUTTONS: Array<{ idx: WeekdayNumber; label: string }> = [
  { idx: 0, label: 'Sun' },
  { idx: 1, label: 'Mon' },
  { idx: 2, label: 'Tue' },
  { idx: 3, label: 'Wed' },
  { idx: 4, label: 'Thu' },
  { idx: 5, label: 'Fri' },
  { idx: 6, label: 'Sat' },
];

export const EnvironmentCategoriesView: React.FC<EnvironmentCategoriesViewProps> = ({
  todayDate,
  environmentCategories,
  subcategories,
  targets,
  tasks,
  onSaveCategory,
  onArchiveCategory,
  onReorderCategories,
  onDeleteCategory,
  onMergeCategories,
  onAssignLegacyItems,
  onSaveSubcategory,
  onToggleSubcategoryStatus,
  onReorderSubcategories,
  onDeleteSubcategorySafely,
}) => {
  const [showArchived, setShowArchived] = useState(false);
  const [actionError, setActionError] = useState<string | null>(null);
  const [expandedCategoryIds, setExpandedCategoryIds] = useState<Record<string, boolean>>({});

  // Category Create / Edit state
  const [editingId, setEditingId] = useState<string | null>(null);
  const [name, setName] = useState('');
  const [description, setDescription] = useState('');
  const [color, setColor] = useState<EnvironmentColorToken>('indigo');
  const [defaultSessionMinutes, setDefaultSessionMinutes] = useState(50);
  const [defaultEnergyTier, setDefaultEnergyTier] = useState<EnergyTier>('deep_focus');
  const [subcategoriesText, setSubcategoriesText] = useState('');
  const [categoryDefaultPrefs, setCategoryDefaultPrefs] = useState<SchedulingPreferences | undefined>(
    undefined
  );
  const [showCategoryPrefs, setShowCategoryPrefs] = useState(false);
  const [saving, setSaving] = useState(false);

  // Category safe delete state
  const [pendingDeleteCategoryId, setPendingDeleteCategoryId] = useState<string | null>(null);
  const [deleteCategoryReassignId, setDeleteCategoryReassignId] = useState('');
  const [deletingCategory, setDeletingCategory] = useState(false);

  // Subcategory Create / Edit state
  const [editingSubId, setEditingSubId] = useState<string | null>(null);
  const [subCategoryId, setSubCategoryId] = useState(
    () => environmentCategories.find((c) => !c.archived)?.id || 'env_business'
  );
  const [subName, setSubName] = useState('');
  const [subDescription, setSubDescription] = useState('');
  const [subStatus, setSubStatus] = useState<SubcategoryStatus>('active');
  const [subPriority, setSubPriority] = useState<TargetPriority>('medium');
  const [subStartDate, setSubStartDate] = useState('');
  const [subEndDate, setSubEndDate] = useState('');
  const [subRecurrenceType, setSubRecurrenceType] = useState<RecurrenceType>('flexible');
  const [subWeekdays, setSubWeekdays] = useState<WeekdayNumber[]>([1, 3, 5]);
  const [subSessionsPerWeek, setSubSessionsPerWeek] = useState(3);
  const [subIntervalDays, setSubIntervalDays] = useState(3);
  const [subSpecificDates, setSubSpecificDates] = useState<string[]>([]);
  const [newSubSpecificDate, setNewSubSpecificDate] = useState('');
  const [subExcludedDates, setSubExcludedDates] = useState<string[]>([]);
  const [newSubExcludedDate, setNewSubExcludedDate] = useState('');
  const [subCustomKind, setSubCustomKind] = useState<NonNullable<CustomRecurrenceRule['kind']>>('monthly_dates');
  const [subMonthlyDatesText, setSubMonthlyDatesText] = useState('1, 15');
  const [subNthWeek, setSubNthWeek] = useState<1 | 2 | 3 | 4 | -1>(1);
  const [subNthWeekday, setSubNthWeekday] = useState<WeekdayNumber>(5);
  const [subRruleExpression, setSubRruleExpression] = useState('FREQ=WEEKLY;BYDAY=SA,TU');
  const [subSchedulingPrefs, setSubSchedulingPrefs] = useState<SchedulingPreferences | undefined>(
    undefined
  );
  const [subCustomInstructions, setSubCustomInstructions] = useState('');
  const [showSubPrefs, setShowSubPrefs] = useState(false);
  const [savingSub, setSavingSub] = useState(false);
  const [subError, setSubError] = useState<string | null>(null);

  // Subcategory safe delete state
  const [pendingDeleteSubId, setPendingDeleteSubId] = useState<string | null>(null);
  const [deleteSubReassignId, setDeleteSubReassignId] = useState('');
  const [deletingSub, setDeletingSub] = useState(false);

  // Merge state
  const [mergeSourceId, setMergeSourceId] = useState('');
  const [mergeTargetId, setMergeTargetId] = useState('');
  const [merging, setMerging] = useState(false);

  // Legacy classifier overrides
  const [legacyTargetOverrides, setLegacyTargetOverrides] = useState<Record<string, string>>({});
  const [legacyTaskOverrides, setLegacyTaskOverrides] = useState<Record<string, string>>({});
  const [assigningLegacy, setAssigningLegacy] = useState(false);

  const activeCategories = useMemo(
    () =>
      [...environmentCategories]
        .filter((c) => !c.archived)
        .sort((a, b) => a.sortOrder - b.sortOrder),
    [environmentCategories]
  );

  const visibleCategories = useMemo(
    () =>
      [...environmentCategories]
        .filter((c) => showArchived || !c.archived)
        .sort((a, b) => a.sortOrder - b.sortOrder),
    [environmentCategories, showArchived]
  );

  const subcategoriesByCatId = useMemo(() => {
    const map = new Map<string, SubcategoryEntity[]>();
    for (const sub of subcategories) {
      if (!showArchived && sub.status === 'archived') continue;
      const list = map.get(sub.categoryId) ?? [];
      list.push(sub);
      map.set(sub.categoryId, list);
    }
    for (const [k, list] of map.entries()) {
      map.set(
        k,
        [...list].sort((a, b) => a.sortOrder - b.sortOrder)
      );
    }
    return map;
  }, [subcategories, showArchived]);

  const usageCounts = useMemo(() => {
    const targetCounts = new Map<string, number>();
    const taskCounts = new Map<string, number>();
    const subTargetCounts = new Map<string, number>();
    const subTaskCounts = new Map<string, number>();
    for (const t of targets) {
      if (t.environmentCategoryId) {
        targetCounts.set(t.environmentCategoryId, (targetCounts.get(t.environmentCategoryId) ?? 0) + 1);
      }
      if (t.subcategoryId) {
        subTargetCounts.set(t.subcategoryId, (subTargetCounts.get(t.subcategoryId) ?? 0) + 1);
      }
    }
    for (const task of tasks) {
      if (task.environmentCategoryId) {
        taskCounts.set(
          task.environmentCategoryId,
          (taskCounts.get(task.environmentCategoryId) ?? 0) + 1
        );
      }
      if (task.subcategoryId) {
        subTaskCounts.set(task.subcategoryId, (subTaskCounts.get(task.subcategoryId) ?? 0) + 1);
      }
    }
    return { targetCounts, taskCounts, subTargetCounts, subTaskCounts };
  }, [targets, tasks]);

  const uncategorizedTargets = useMemo(
    () => targets.filter((t) => !t.environmentCategoryId),
    [targets]
  );

  const uncategorizedTasks = useMemo(
    () => tasks.filter((t) => !t.environmentCategoryId && !t.isDone),
    [tasks]
  );

  // Build candidate RecurrenceConfig for Subcategory form + live preview
  const draftRecurrenceConfig: RecurrenceConfig = useMemo(() => {
    const base: RecurrenceConfig = {};
    if (subStartDate) base.startDate = subStartDate;
    if (subExcludedDates.length > 0) base.excludedDates = subExcludedDates;

    if (subRecurrenceType === 'selected_weekdays') {
      base.weekdays = subWeekdays;
    } else if (subRecurrenceType === 'weekly_frequency') {
      base.sessionsPerWeek = subSessionsPerWeek;
      if (subWeekdays.length > 0) base.weekdays = subWeekdays;
    } else if (subRecurrenceType === 'custom_interval') {
      base.intervalDays = subIntervalDays;
    } else if (subRecurrenceType === 'specific_dates') {
      base.specificDates = subSpecificDates;
    } else if (subRecurrenceType === 'custom_rule') {
      if (subCustomKind === 'monthly_dates') {
        const parsedDays = subMonthlyDatesText
          .split(',')
          .map((s) => Number(s.trim()))
          .filter((n) => Number.isInteger(n) && n >= 1 && n <= 31);
        base.customRule = { kind: 'monthly_dates', daysOfMonth: parsedDays };
      } else if (subCustomKind === 'nth_weekday_of_month') {
        base.customRule = {
          kind: 'nth_weekday_of_month',
          nth: subNthWeek,
          weekday: subNthWeekday,
        };
      } else {
        base.customRule = {
          kind: 'rrule_like',
          expression: subRruleExpression,
        };
      }
    }
    return sanitizeRecurrenceConfig(subRecurrenceType, base);
  }, [
    subRecurrenceType,
    subStartDate,
    subExcludedDates,
    subWeekdays,
    subSessionsPerWeek,
    subIntervalDays,
    subSpecificDates,
    subCustomKind,
    subMonthlyDatesText,
    subNthWeek,
    subNthWeekday,
    subRruleExpression,
  ]);

  const draftRecurrenceValidation = useMemo(
    () =>
      validateRecurrenceConfig(subRecurrenceType, draftRecurrenceConfig, {
        startDate: subStartDate || undefined,
        endDate: subEndDate || undefined,
      }),
    [subRecurrenceType, draftRecurrenceConfig, subStartDate, subEndDate]
  );

  const draftPreviewDates = useMemo(() => {
    if (!draftRecurrenceValidation.valid) return [];
    const startFrom = subStartDate && subStartDate > todayDate ? subStartDate : todayDate;
    return getNextMatchingDates({
      recurrenceType: subRecurrenceType,
      recurrenceConfig: draftRecurrenceConfig,
      fromDate: startFrom,
      count: 5,
      maxSearchDays: 90,
      endDate: subEndDate || undefined,
    });
  }, [
    draftRecurrenceValidation.valid,
    subRecurrenceType,
    draftRecurrenceConfig,
    subStartDate,
    subEndDate,
    todayDate,
  ]);

  const selectedSubParentCategory = useMemo(
    () => environmentCategories.find((c) => c.id === subCategoryId) ?? null,
    [environmentCategories, subCategoryId]
  );

  const resetForm = () => {
    setEditingId(null);
    setName('');
    setDescription('');
    setColor('indigo');
    setDefaultSessionMinutes(50);
    setDefaultEnergyTier('deep_focus');
    setSubcategoriesText('');
    setCategoryDefaultPrefs(undefined);
    setShowCategoryPrefs(false);
  };

  const resetSubForm = (preferredCategoryId?: string) => {
    setEditingSubId(null);
    setSubCategoryId(preferredCategoryId || activeCategories[0]?.id || 'env_business');
    setSubName('');
    setSubDescription('');
    setSubStatus('active');
    setSubPriority('medium');
    setSubStartDate('');
    setSubEndDate('');
    setSubRecurrenceType('flexible');
    setSubWeekdays([1, 3, 5]);
    setSubSessionsPerWeek(3);
    setSubIntervalDays(3);
    setSubSpecificDates([]);
    setNewSubSpecificDate('');
    setSubExcludedDates([]);
    setNewSubExcludedDate('');
    setSubCustomKind('monthly_dates');
    setSubMonthlyDatesText('1, 15');
    setSubNthWeek(1);
    setSubNthWeekday(5);
    setSubRruleExpression('FREQ=WEEKLY;BYDAY=SA,TU');
    setSubSchedulingPrefs(undefined);
    setSubCustomInstructions('');
    setShowSubPrefs(false);
    setSubError(null);
  };

  const handleEditStart = (cat: EnvironmentCategory) => {
    setEditingId(cat.id);
    setName(cat.name);
    setDescription(cat.description);
    setColor(cat.color);
    setDefaultSessionMinutes(cat.defaultSessionMinutes);
    setDefaultEnergyTier(cat.defaultEnergyTier);
    setSubcategoriesText(cat.subcategories.join(', '));
    setCategoryDefaultPrefs(cat.defaultSchedulingPreferences);
    setShowCategoryPrefs(Boolean(cat.defaultSchedulingPreferences));
  };

  const handleEditSubStart = (sub: SubcategoryEntity) => {
    setEditingSubId(sub.id);
    setSubCategoryId(sub.categoryId);
    setSubName(sub.name);
    setSubDescription(sub.description || '');
    setSubStatus(sub.status);
    setSubPriority(sub.priority || 'medium');
    setSubStartDate(sub.startDate || sub.recurrenceConfig.startDate || '');
    setSubEndDate(sub.endDate || '');
    setSubRecurrenceType(sub.recurrenceType);
    setSubWeekdays(sub.recurrenceConfig.weekdays ?? [1, 3, 5]);
    setSubSessionsPerWeek(sub.recurrenceConfig.sessionsPerWeek ?? 3);
    setSubIntervalDays(sub.recurrenceConfig.intervalDays ?? 3);
    setSubSpecificDates(sub.recurrenceConfig.specificDates ?? []);
    setSubExcludedDates(sub.recurrenceConfig.excludedDates ?? []);
    const cr = sub.recurrenceConfig.customRule;
    if (cr) {
      if (cr.kind) setSubCustomKind(cr.kind);
      if (cr.daysOfMonth?.length) setSubMonthlyDatesText(cr.daysOfMonth.join(', '));
      if (cr.nth === 1 || cr.nth === 2 || cr.nth === 3 || cr.nth === 4 || cr.nth === -1) {
        setSubNthWeek(cr.nth);
      }
      if (typeof cr.weekday === 'number') setSubNthWeekday(cr.weekday);
      if (cr.expression) setSubRruleExpression(cr.expression);
    }
    setSubSchedulingPrefs(sub.schedulingPreferences);
    setSubCustomInstructions(sub.customInstructions || '');
    setShowSubPrefs(Boolean(sub.schedulingPreferences));
    setSubError(null);
  };

  const handleSave = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!name.trim()) return;
    setSaving(true);
    setActionError(null);
    try {
      const subs = subcategoriesText
        .split(',')
        .map((s) => s.trim())
        .filter(Boolean);
      await onSaveCategory({
        id: editingId || undefined,
        name: name.trim(),
        description: description.trim(),
        subcategories: subs,
        color,
        defaultSessionMinutes,
        defaultEnergyTier,
        defaultSchedulingPreferences: categoryDefaultPrefs,
      });
      resetForm();
    } catch (err) {
      setActionError(err instanceof Error ? err.message : 'Unable to save category.');
    } finally {
      setSaving(false);
    }
  };

  const handleSaveSub = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!subName.trim()) {
      setSubError('Subcategory name is required.');
      return;
    }
    if (!draftRecurrenceValidation.valid) {
      setSubError(draftRecurrenceValidation.errors[0] || 'Invalid recurrence rule.');
      return;
    }
    setSavingSub(true);
    setSubError(null);
    try {
      await onSaveSubcategory({
        id: editingSubId || undefined,
        categoryId: subCategoryId,
        name: subName.trim(),
        description: subDescription.trim() || undefined,
        recurrenceType: subRecurrenceType,
        recurrenceConfig: draftRecurrenceConfig,
        startDate: subStartDate || undefined,
        endDate: subEndDate || undefined,
        schedulingPreferences: subSchedulingPrefs,
        priority: subPriority,
        status: subStatus,
        customInstructions: subCustomInstructions.trim() || undefined,
      });
      setExpandedCategoryIds((prev) => ({ ...prev, [subCategoryId]: true }));
      resetSubForm(subCategoryId);
    } catch (err) {
      setSubError(err instanceof Error ? err.message : 'Unable to save subcategory.');
    } finally {
      setSavingSub(false);
    }
  };

  const handleMoveCategory = async (catId: string, direction: -1 | 1) => {
    const idx = visibleCategories.findIndex((c) => c.id === catId);
    const swapIdx = idx + direction;
    if (idx < 0 || swapIdx < 0 || swapIdx >= visibleCategories.length) return;
    const ids = visibleCategories.map((c) => c.id);
    const [moved] = ids.splice(idx, 1);
    ids.splice(swapIdx, 0, moved);
    await onReorderCategories(ids);
  };

  const handleMoveSubcategory = async (categoryId: string, subId: string, direction: -1 | 1) => {
    const list = subcategoriesByCatId.get(categoryId) ?? [];
    const idx = list.findIndex((s) => s.id === subId);
    const swapIdx = idx + direction;
    if (idx < 0 || swapIdx < 0 || swapIdx >= list.length) return;
    const ids = list.map((s) => s.id);
    const [moved] = ids.splice(idx, 1);
    ids.splice(swapIdx, 0, moved);
    await onReorderSubcategories(categoryId, ids);
  };

  const handleConfirmDeleteCategory = async () => {
    if (!pendingDeleteCategoryId) return;
    setDeletingCategory(true);
    setActionError(null);
    try {
      await onDeleteCategory(
        pendingDeleteCategoryId,
        deleteCategoryReassignId || undefined
      );
      setPendingDeleteCategoryId(null);
      setDeleteCategoryReassignId('');
    } catch (err) {
      setActionError(err instanceof Error ? err.message : 'Unable to delete category.');
    } finally {
      setDeletingCategory(false);
    }
  };

  const handleConfirmDeleteSubcategory = async (archiveInstead: boolean) => {
    if (!pendingDeleteSubId) return;
    setDeletingSub(true);
    setActionError(null);
    try {
      await onDeleteSubcategorySafely(pendingDeleteSubId, {
        ...(archiveInstead
          ? { archiveInstead: true }
          : deleteSubReassignId
          ? { reassignToSubcategoryId: deleteSubReassignId }
          : {}),
      });
      setPendingDeleteSubId(null);
      setDeleteSubReassignId('');
    } catch (err) {
      setActionError(err instanceof Error ? err.message : 'Unable to update subcategory.');
    } finally {
      setDeletingSub(false);
    }
  };

  const mergeImpactCount = useMemo(() => {
    if (!mergeSourceId) return { targets: 0, tasks: 0 };
    return {
      targets: usageCounts.targetCounts.get(mergeSourceId) ?? 0,
      tasks: usageCounts.taskCounts.get(mergeSourceId) ?? 0,
    };
  }, [mergeSourceId, usageCounts]);

  const handleMerge = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!mergeSourceId || !mergeTargetId || mergeSourceId === mergeTargetId) return;
    setMerging(true);
    try {
      await onMergeCategories(mergeSourceId, mergeTargetId);
      setMergeSourceId('');
    } finally {
      setMerging(false);
    }
  };

  const getSuggestedEnvId = (
    item: {
      id: string;
      category?: string;
      title: string;
      targetId?: string;
    },
    isTask: boolean
  ): string => {
    const override = isTask ? legacyTaskOverrides[item.id] : legacyTargetOverrides[item.id];
    if (override) return override;
    if (isTask && item.targetId) {
      const parent = targets.find((t) => t.id === item.targetId);
      if (parent?.environmentCategoryId) return parent.environmentCategoryId;
    }
    const inferred = inferEnvironmentIdForTask({ category: item.category, title: item.title });
    if (activeCategories.some((c) => c.id === inferred)) return inferred;
    return activeCategories[0]?.id || 'env_admin';
  };

  const handleApplyLegacySuggestions = async () => {
    if (uncategorizedTargets.length === 0 && uncategorizedTasks.length === 0) return;
    setAssigningLegacy(true);
    try {
      await onAssignLegacyItems({
        targetAssignments: uncategorizedTargets.map((t) => ({
          targetId: t.id,
          environmentCategoryId: getSuggestedEnvId(t, false),
        })),
        taskAssignments: uncategorizedTasks.map((t) => ({
          taskId: t.id,
          environmentCategoryId: getSuggestedEnvId(t, true),
        })),
      });
      setLegacyTargetOverrides({});
      setLegacyTaskOverrides({});
    } finally {
      setAssigningLegacy(false);
    }
  };

  const toggleSubWeekday = (dayIdx: WeekdayNumber) => {
    setSubWeekdays((prev) =>
      prev.includes(dayIdx)
        ? prev.filter((d) => d !== dayIdx)
        : [...prev, dayIdx].sort((a, b) => a - b)
    );
  };

  return (
    <div className="space-y-6">
      {/* Header */}
      <div className="rounded-xl border border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-900 p-5 sm:p-6">
        <div className="flex flex-col sm:flex-row sm:items-center sm:justify-between gap-4">
          <div className="space-y-1">
            <div className="flex items-center gap-2">
              <Layers className="w-4 h-4 text-indigo-600 dark:text-indigo-400" />
              <h2 className="font-display text-lg font-semibold text-slate-900 dark:text-slate-100">
                Categories, Subcategories &amp; Recurrence Rules
              </h2>
            </div>
            <p className="text-xs text-slate-500 dark:text-slate-400 max-w-2xl">
              Organize life domains, separate distinct initiatives (such as Fabricode and Tara),
              configure 10 recurrence patterns, and define inherited scheduling defaults without losing historical tasks.
            </p>
          </div>
          <label className="inline-flex items-center gap-2 text-xs text-slate-600 dark:text-slate-300 cursor-pointer shrink-0">
            <input
              type="checkbox"
              checked={showArchived}
              onChange={(e) => setShowArchived(e.target.checked)}
              className="h-4 w-4 rounded border-slate-300 dark:border-slate-700 text-indigo-600 focus:ring-indigo-500"
            />
            Show archived (
            <span className="font-mono tabular-nums">
              {environmentCategories.filter((c) => c.archived).length +
                subcategories.filter((s) => s.status === 'archived').length}
            </span>
            )
          </label>
        </div>
        {actionError && (
          <p className="mt-3 text-xs text-red-600 dark:text-red-400 border border-red-200 dark:border-red-900/50 bg-red-50 dark:bg-red-950/30 rounded-lg px-3 py-2">
            {actionError}
          </p>
        )}
      </div>

      <div className="grid grid-cols-1 lg:grid-cols-12 gap-6">
        {/* Left: Category + Subcategory Directory */}
        <div className="lg:col-span-7 space-y-6">
          <div className="rounded-xl border border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-900 overflow-hidden">
            <div className="px-5 py-4 border-b border-slate-200 dark:border-slate-800 flex items-center justify-between">
              <h3 className="font-display text-sm font-semibold text-slate-900 dark:text-slate-100">
                Environment Categories &amp; Subcategories
              </h3>
              <span className="font-mono tabular-nums text-xs text-slate-500 dark:text-slate-400">
                {activeCategories.length} categories ·{' '}
                {subcategories.filter((s) => s.status === 'active').length} active subcategories
              </span>
            </div>

            <div className="divide-y divide-slate-200 dark:divide-slate-800">
              {visibleCategories.map((cat, catIdx) => {
                const style = getEnvironmentStyle(cat.color);
                const tCount = usageCounts.targetCounts.get(cat.id) ?? 0;
                const kCount = usageCounts.taskCounts.get(cat.id) ?? 0;
                const catSubs = subcategoriesByCatId.get(cat.id) ?? [];
                const isExpanded = expandedCategoryIds[cat.id] ?? true;
                const isDeletingThisCat = pendingDeleteCategoryId === cat.id;

                return (
                  <div
                    key={cat.id}
                    className={`p-4 sm:px-5 space-y-3 ${
                      cat.archived ? 'opacity-65 bg-slate-50 dark:bg-slate-950/50' : ''
                    }`}
                  >
                    <div className="flex items-start justify-between gap-3">
                      <div className="min-w-0 space-y-1">
                        <div className="flex flex-wrap items-center gap-2">
                          <span className={`w-2.5 h-2.5 rounded-xs shrink-0 ${style.dotClass}`} />
                          <span className="text-sm font-semibold text-slate-900 dark:text-slate-100">
                            {cat.name}
                          </span>
                          {cat.archived && (
                            <span className="text-[11px] font-medium text-amber-600 dark:text-amber-400">
                              · Archived
                            </span>
                          )}
                        </div>
                        {cat.description && (
                          <p className="text-xs text-slate-500 dark:text-slate-400">
                            {cat.description}
                          </p>
                        )}
                        <div className="flex flex-wrap items-center gap-x-2 gap-y-1 text-xs text-slate-500 dark:text-slate-400 font-mono tabular-nums">
                          <span>{cat.defaultSessionMinutes}m session</span>
                          <span aria-hidden="true">·</span>
                          <span className="font-sans">{ENERGY_TIER_LABELS[cat.defaultEnergyTier]}</span>
                          <span aria-hidden="true">·</span>
                          <span>{catSubs.length} subcategories</span>
                          <span aria-hidden="true">·</span>
                          <span>{tCount} goals</span>
                          <span aria-hidden="true">·</span>
                          <span>{kCount} tasks</span>
                        </div>
                      </div>

                      <div className="flex items-center gap-1 shrink-0">
                        <button
                          type="button"
                          disabled={catIdx === 0}
                          onClick={() => void handleMoveCategory(cat.id, -1)}
                          title="Move category up"
                          className="p-1.5 text-slate-400 hover:text-slate-800 dark:hover:text-slate-200 disabled:opacity-30 cursor-pointer"
                        >
                          <ArrowUp className="w-3.5 h-3.5" />
                        </button>
                        <button
                          type="button"
                          disabled={catIdx === visibleCategories.length - 1}
                          onClick={() => void handleMoveCategory(cat.id, 1)}
                          title="Move category down"
                          className="p-1.5 text-slate-400 hover:text-slate-800 dark:hover:text-slate-200 disabled:opacity-30 cursor-pointer"
                        >
                          <ArrowDown className="w-3.5 h-3.5" />
                        </button>
                        <button
                          type="button"
                          onClick={() => handleEditStart(cat)}
                          title="Edit category"
                          className="p-1.5 text-slate-400 hover:text-slate-800 dark:hover:text-slate-200 transition-colors cursor-pointer"
                        >
                          <Edit3 className="w-3.5 h-3.5" />
                        </button>
                        <button
                          type="button"
                          onClick={() => void onArchiveCategory(cat.id, !cat.archived)}
                          title={cat.archived ? 'Restore category' : 'Archive category'}
                          className="p-1.5 text-slate-400 hover:text-amber-600 dark:hover:text-amber-400 transition-colors cursor-pointer"
                        >
                          {cat.archived ? (
                            <RotateCcw className="w-3.5 h-3.5" />
                          ) : (
                            <Archive className="w-3.5 h-3.5" />
                          )}
                        </button>
                        {!cat.isDefaultSeed && (
                          <button
                            type="button"
                            onClick={() => {
                              setPendingDeleteCategoryId(isDeletingThisCat ? null : cat.id);
                              setDeleteCategoryReassignId(
                                activeCategories.find((other) => other.id !== cat.id)?.id || ''
                              );
                            }}
                            title="Delete category safely"
                            className="p-1.5 text-slate-400 hover:text-rose-600 dark:hover:text-rose-400 transition-colors cursor-pointer"
                          >
                            <Trash2 className="w-3.5 h-3.5" />
                          </button>
                        )}
                      </div>
                    </div>

                    {isDeletingThisCat && (
                      <div className="rounded-lg border border-rose-200 dark:border-rose-900/60 bg-rose-50/70 dark:bg-rose-950/30 p-3 space-y-2 text-xs">
                        <p className="font-medium text-rose-800 dark:text-rose-200">
                          Delete &ldquo;{cat.name}&rdquo;?
                          {(catSubs.length > 0 || tCount > 0 || kCount > 0) &&
                            ` Reassign ${catSubs.length} subcategory(s), ${tCount} goal(s), and ${kCount} task(s) first:`}
                        </p>
                        {(catSubs.length > 0 || tCount > 0 || kCount > 0) && (
                          <select
                            value={deleteCategoryReassignId}
                            onChange={(e) => setDeleteCategoryReassignId(e.target.value)}
                            className="w-full rounded-lg border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-900 px-2.5 py-1.5 text-xs"
                          >
                            <option value="">Select destination category...</option>
                            {activeCategories
                              .filter((other) => other.id !== cat.id)
                              .map((other) => (
                                <option key={other.id} value={other.id}>
                                  {other.name}
                                </option>
                              ))}
                          </select>
                        )}
                        <div className="flex flex-wrap gap-2">
                          <button
                            type="button"
                            disabled={
                              deletingCategory ||
                              ((catSubs.length > 0 || tCount > 0 || kCount > 0) &&
                                !deleteCategoryReassignId)
                            }
                            onClick={() => void handleConfirmDeleteCategory()}
                            className="px-2.5 py-1 rounded-md bg-rose-600 text-white font-medium hover:bg-rose-500 disabled:opacity-40 cursor-pointer"
                          >
                            {deletingCategory ? 'Deleting...' : 'Confirm Safe Delete'}
                          </button>
                          <button
                            type="button"
                            onClick={() => setPendingDeleteCategoryId(null)}
                            className="px-2.5 py-1 rounded-md border border-slate-300 dark:border-slate-700 text-slate-700 dark:text-slate-200 cursor-pointer"
                          >
                            Cancel
                          </button>
                        </div>
                      </div>
                    )}

                    {/* Subcategories & Recurrence Rules */}
                    <div className="rounded-lg border border-slate-200 dark:border-slate-800 bg-slate-50/70 dark:bg-slate-950/40 overflow-hidden">
                      <div className="px-3 py-2 flex items-center justify-between gap-2">
                        <button
                          type="button"
                          onClick={() =>
                            setExpandedCategoryIds((prev) => ({
                              ...prev,
                              [cat.id]: !isExpanded,
                            }))
                          }
                          className="inline-flex items-center gap-1.5 text-xs font-medium text-slate-700 dark:text-slate-200 cursor-pointer"
                        >
                          {isExpanded ? (
                            <ChevronUp className="w-3.5 h-3.5 text-slate-400" />
                          ) : (
                            <ChevronDown className="w-3.5 h-3.5 text-slate-400" />
                          )}
                          <span>
                            Subcategories (<span className="font-mono tabular-nums">{catSubs.length}</span>)
                          </span>
                        </button>
                        <button
                          type="button"
                          onClick={() => resetSubForm(cat.id)}
                          className="inline-flex items-center gap-1 text-[11px] font-medium text-indigo-600 dark:text-indigo-400 hover:underline cursor-pointer"
                        >
                          <Plus className="w-3 h-3" />
                          <span>Add Subcategory</span>
                        </button>
                      </div>

                      {isExpanded && (
                        <div className="divide-y divide-slate-200/80 dark:divide-slate-800 border-t border-slate-200 dark:border-slate-800">
                          {catSubs.length === 0 ? (
                            <p className="px-3 py-2.5 text-[11px] text-slate-500 dark:text-slate-400">
                              No subcategories yet. Add one on the right to attach dedicated recurrence rules.
                            </p>
                          ) : (
                            catSubs.map((sub, subIdx) => {
                              const subTargetCount = usageCounts.subTargetCounts.get(sub.id) ?? 0;
                              const subTaskCount = usageCounts.subTaskCounts.get(sub.id) ?? 0;
                              const isDeletingSub = pendingDeleteSubId === sub.id;
                              return (
                                <div key={sub.id} className="px-3 py-2.5 space-y-2 bg-white/70 dark:bg-slate-900/60">
                                  <div className="flex items-start justify-between gap-2">
                                    <div className="min-w-0 space-y-0.5">
                                      <div className="flex flex-wrap items-center gap-2">
                                        <span className="text-xs font-semibold text-slate-900 dark:text-slate-100">
                                          {sub.name}
                                        </span>
                                        <span
                                          className={`px-1.5 py-0.5 rounded-sm text-[10px] font-mono uppercase ${
                                            sub.status === 'active'
                                              ? 'bg-emerald-50 dark:bg-emerald-950/40 text-emerald-700 dark:text-emerald-300 border border-emerald-200 dark:border-emerald-800'
                                              : sub.status === 'inactive'
                                              ? 'bg-amber-50 dark:bg-amber-950/40 text-amber-700 dark:text-amber-300 border border-amber-200 dark:border-amber-800'
                                              : 'bg-slate-100 dark:bg-slate-800 text-slate-600 dark:text-slate-400 border border-slate-200 dark:border-slate-700'
                                          }`}
                                        >
                                          {SUBCATEGORY_STATUS_LABELS[sub.status]}
                                        </span>
                                        {sub.priority && (
                                          <span className="text-[10px] font-mono uppercase text-slate-500 dark:text-slate-400">
                                            {sub.priority}
                                          </span>
                                        )}
                                      </div>
                                      <p className="text-[11px] font-mono text-slate-600 dark:text-slate-300">
                                        {formatRecurrenceSummary(sub.recurrenceType, sub.recurrenceConfig)}
                                        {sub.endDate ? ` · Ends ${sub.endDate}` : ''}
                                      </p>
                                      <p className="text-[11px] font-mono tabular-nums text-slate-400 dark:text-slate-500">
                                        {subTargetCount} targets · {subTaskCount} tasks
                                        {sub.description ? ` · ${sub.description}` : ''}
                                      </p>
                                    </div>

                                    <div className="flex items-center gap-1 shrink-0">
                                      <button
                                        type="button"
                                        disabled={subIdx === 0}
                                        onClick={() => void handleMoveSubcategory(cat.id, sub.id, -1)}
                                        title="Move subcategory up"
                                        className="p-1 text-slate-400 hover:text-slate-800 dark:hover:text-slate-200 disabled:opacity-30 cursor-pointer"
                                      >
                                        <ArrowUp className="w-3 h-3" />
                                      </button>
                                      <button
                                        type="button"
                                        disabled={subIdx === catSubs.length - 1}
                                        onClick={() => void handleMoveSubcategory(cat.id, sub.id, 1)}
                                        title="Move subcategory down"
                                        className="p-1 text-slate-400 hover:text-slate-800 dark:hover:text-slate-200 disabled:opacity-30 cursor-pointer"
                                      >
                                        <ArrowDown className="w-3 h-3" />
                                      </button>
                                      <button
                                        type="button"
                                        onClick={() =>
                                          void onToggleSubcategoryStatus(
                                            sub.id,
                                            sub.status === 'active' ? 'inactive' : 'active'
                                          )
                                        }
                                        title={sub.status === 'active' ? 'Pause subcategory' : 'Activate subcategory'}
                                        className="p-1 text-slate-400 hover:text-amber-600 dark:hover:text-amber-400 cursor-pointer"
                                      >
                                        {sub.status === 'active' ? (
                                          <PauseCircle className="w-3.5 h-3.5" />
                                        ) : (
                                          <PlayCircle className="w-3.5 h-3.5" />
                                        )}
                                      </button>
                                      <button
                                        type="button"
                                        onClick={() => handleEditSubStart(sub)}
                                        title="Edit subcategory & recurrence"
                                        className="p-1 text-slate-400 hover:text-slate-800 dark:hover:text-slate-200 cursor-pointer"
                                      >
                                        <Edit3 className="w-3.5 h-3.5" />
                                      </button>
                                      <button
                                        type="button"
                                        onClick={() => {
                                          setPendingDeleteSubId(isDeletingSub ? null : sub.id);
                                          setDeleteSubReassignId(
                                            subcategories.find(
                                              (other) => other.id !== sub.id && other.status !== 'archived'
                                            )?.id || ''
                                          );
                                        }}
                                        title="Archive or safely delete subcategory"
                                        className="p-1 text-slate-400 hover:text-rose-600 dark:hover:text-rose-400 cursor-pointer"
                                      >
                                        <Trash2 className="w-3.5 h-3.5" />
                                      </button>
                                    </div>
                                  </div>

                                  {isDeletingSub && (
                                    <div className="rounded-md border border-amber-200 dark:border-amber-900/60 bg-amber-50/70 dark:bg-amber-950/30 p-2.5 space-y-2 text-[11px]">
                                      <p className="font-medium text-amber-900 dark:text-amber-200">
                                        {sub.name} has <span className="font-mono tabular-nums">{subTargetCount}</span> target(s) and{' '}
                                        <span className="font-mono tabular-nums">{subTaskCount}</span> task(s). Completed tasks stay preserved.
                                      </p>
                                      <select
                                        value={deleteSubReassignId}
                                        onChange={(e) => setDeleteSubReassignId(e.target.value)}
                                        className="w-full rounded border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-900 px-2 py-1 text-[11px]"
                                      >
                                        <option value="">Unlink pending items (or select replacement)...</option>
                                        {subcategories
                                          .filter((other) => other.id !== sub.id && other.status !== 'archived')
                                          .map((other) => (
                                            <option key={other.id} value={other.id}>
                                              Reassign to: {other.name}
                                            </option>
                                          ))}
                                      </select>
                                      <div className="flex flex-wrap gap-1.5">
                                        <button
                                          type="button"
                                          disabled={deletingSub}
                                          onClick={() => void handleConfirmDeleteSubcategory(true)}
                                          className="px-2 py-1 rounded bg-amber-600 text-white font-medium hover:bg-amber-500 cursor-pointer"
                                        >
                                          Archive Instead (Safest)
                                        </button>
                                        <button
                                          type="button"
                                          disabled={deletingSub}
                                          onClick={() => void handleConfirmDeleteSubcategory(false)}
                                          className="px-2 py-1 rounded bg-rose-600 text-white font-medium hover:bg-rose-500 cursor-pointer"
                                        >
                                          {deleteSubReassignId ? 'Reassign & Delete' : 'Unlink & Delete'}
                                        </button>
                                        <button
                                          type="button"
                                          onClick={() => setPendingDeleteSubId(null)}
                                          className="px-2 py-1 rounded border border-slate-300 dark:border-slate-700 text-slate-700 dark:text-slate-200 cursor-pointer"
                                        >
                                          Cancel
                                        </button>
                                      </div>
                                    </div>
                                  )}
                                </div>
                              );
                            })
                          )}
                        </div>
                      )}
                    </div>
                  </div>
                );
              })}
            </div>
          </div>

          {/* Legacy Uncategorized Classifier */}
          {(uncategorizedTargets.length > 0 || uncategorizedTasks.length > 0) && (
            <div className="rounded-xl border border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-900 overflow-hidden">
              <div className="px-5 py-4 border-b border-slate-200 dark:border-slate-800 flex flex-wrap items-center justify-between gap-3">
                <div className="flex items-center gap-2">
                  <Sparkles className="w-4 h-4 text-amber-600 dark:text-amber-400" />
                  <div>
                    <h3 className="font-display text-sm font-semibold text-slate-900 dark:text-slate-100">
                      Uncategorized Goals &amp; Tasks (<span className="font-mono tabular-nums">{uncategorizedTargets.length + uncategorizedTasks.length}</span>)
                    </h3>
                    <p className="text-xs text-slate-500 dark:text-slate-400">
                      Review suggested context environments before applying them safely.
                    </p>
                  </div>
                </div>
                <button
                  type="button"
                  onClick={handleApplyLegacySuggestions}
                  disabled={assigningLegacy}
                  className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg bg-slate-900 dark:bg-white text-white dark:text-slate-900 text-xs font-medium hover:bg-slate-800 dark:hover:bg-slate-100 disabled:opacity-50 cursor-pointer"
                >
                  <Check className="w-3.5 h-3.5" />
                  {assigningLegacy ? 'Applying…' : 'Apply Suggested Environments'}
                </button>
              </div>

              <div className="divide-y divide-slate-200 dark:divide-slate-800 max-h-80 overflow-y-auto">
                {uncategorizedTargets.map((target) => (
                  <div
                    key={target.id}
                    className="px-5 py-3 flex flex-col sm:flex-row sm:items-center justify-between gap-2 text-xs"
                  >
                    <div className="min-w-0">
                      <p className="font-medium text-slate-900 dark:text-slate-100 truncate">
                        Goal: {target.title}
                      </p>
                      <p className="text-slate-500 dark:text-slate-400 capitalize">
                        Legacy category: {target.category}
                      </p>
                    </div>
                    <select
                      value={getSuggestedEnvId(target, false)}
                      onChange={(e) =>
                        setLegacyTargetOverrides((prev) => ({
                          ...prev,
                          [target.id]: e.target.value,
                        }))
                      }
                      className="rounded-lg border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-950 px-2.5 py-1.5 text-xs text-slate-900 dark:text-slate-100 shrink-0"
                    >
                      {activeCategories.map((c) => (
                        <option key={c.id} value={c.id}>
                          {c.name}
                        </option>
                      ))}
                    </select>
                  </div>
                ))}

                {uncategorizedTasks.slice(0, 25).map((task) => (
                  <div
                    key={task.id}
                    className="px-5 py-3 flex flex-col sm:flex-row sm:items-center justify-between gap-2 text-xs"
                  >
                    <div className="min-w-0">
                      <p className="font-medium text-slate-900 dark:text-slate-100 truncate">
                        {task.title}
                      </p>
                      <p className="text-slate-500 dark:text-slate-400 font-mono tabular-nums">
                        {task.dayDate} · {task.category}
                      </p>
                    </div>
                    <select
                      value={getSuggestedEnvId(task, true)}
                      onChange={(e) =>
                        setLegacyTaskOverrides((prev) => ({
                          ...prev,
                          [task.id]: e.target.value,
                        }))
                      }
                      className="rounded-lg border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-950 px-2.5 py-1.5 text-xs text-slate-900 dark:text-slate-100 shrink-0"
                    >
                      {activeCategories.map((c) => (
                        <option key={c.id} value={c.id}>
                          {c.name}
                        </option>
                      ))}
                    </select>
                  </div>
                ))}
              </div>
            </div>
          )}
        </div>

        {/* Right: Subcategory & Recurrence Editor, Category Editor, Safe Merge */}
        <div className="lg:col-span-5 space-y-6">
          {/* Subcategory & 10-Type Recurrence Form */}
          <div className="rounded-xl border border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-900 overflow-hidden">
            <div className="px-5 py-4 border-b border-slate-200 dark:border-slate-800 flex items-center justify-between">
              <div className="flex items-center gap-2">
                <Calendar className="w-4 h-4 text-indigo-600 dark:text-indigo-400" />
                <h3 className="font-display text-sm font-semibold text-slate-900 dark:text-slate-100">
                  {editingSubId ? 'Edit Subcategory & Recurrence' : 'Create Subcategory & Recurrence'}
                </h3>
              </div>
              {editingSubId && (
                <button
                  type="button"
                  onClick={() => resetSubForm(subCategoryId)}
                  className="text-xs text-slate-500 hover:text-slate-800 dark:hover:text-slate-200 cursor-pointer"
                >
                  Cancel edit
                </button>
              )}
            </div>

            <form onSubmit={handleSaveSub} className="p-5 space-y-3.5">
              {subError && (
                <p className="text-xs text-red-600 dark:text-red-400 border border-red-200 dark:border-red-900/50 bg-red-50 dark:bg-red-950/30 rounded-lg px-3 py-2">
                  {subError}
                </p>
              )}

              <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                <div>
                  <label className="block text-xs font-medium text-slate-700 dark:text-slate-300 mb-1">
                    Parent Category
                  </label>
                  <select
                    value={subCategoryId}
                    onChange={(e) => setSubCategoryId(e.target.value)}
                    className="w-full rounded-lg border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-950 px-2.5 py-2 text-xs text-slate-900 dark:text-slate-100"
                  >
                    {activeCategories.map((c) => (
                      <option key={c.id} value={c.id}>
                        {c.name}
                      </option>
                    ))}
                  </select>
                </div>

                <div>
                  <label className="block text-xs font-medium text-slate-700 dark:text-slate-300 mb-1">
                    Subcategory Name
                  </label>
                  <input
                    type="text"
                    required
                    maxLength={80}
                    value={subName}
                    onChange={(e) => setSubName(e.target.value)}
                    placeholder="e.g., Fabricode, Tara, Tafseer"
                    className="w-full rounded-lg border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-950 px-3 py-2 text-xs text-slate-900 dark:text-slate-100"
                  />
                </div>
              </div>

              <div>
                <label className="block text-xs font-medium text-slate-700 dark:text-slate-300 mb-1">
                  Description (optional)
                </label>
                <input
                  type="text"
                  maxLength={240}
                  value={subDescription}
                  onChange={(e) => setSubDescription(e.target.value)}
                  placeholder="Scope or workflow notes for this subcategory"
                  className="w-full rounded-lg border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-950 px-3 py-1.5 text-xs text-slate-900 dark:text-slate-100"
                />
              </div>

              <div className="grid grid-cols-2 sm:grid-cols-4 gap-2.5">
                <div>
                  <label className="block text-[11px] font-medium text-slate-600 dark:text-slate-400 mb-1">
                    Status
                  </label>
                  <select
                    value={subStatus}
                    onChange={(e) => setSubStatus(e.target.value as SubcategoryStatus)}
                    className="w-full rounded-lg border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-950 px-2 py-1.5 text-xs"
                  >
                    <option value="active">Active</option>
                    <option value="inactive">Inactive</option>
                    <option value="archived">Archived</option>
                  </select>
                </div>
                <div>
                  <label className="block text-[11px] font-medium text-slate-600 dark:text-slate-400 mb-1">
                    Priority
                  </label>
                  <select
                    value={subPriority}
                    onChange={(e) => setSubPriority(e.target.value as TargetPriority)}
                    className="w-full rounded-lg border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-950 px-2 py-1.5 text-xs"
                  >
                    <option value="critical">Critical</option>
                    <option value="high">High</option>
                    <option value="medium">Medium</option>
                    <option value="low">Low</option>
                  </select>
                </div>
                <div>
                  <label className="block text-[11px] font-medium text-slate-600 dark:text-slate-400 mb-1">
                    Start Date
                  </label>
                  <input
                    type="date"
                    value={subStartDate}
                    onChange={(e) => setSubStartDate(e.target.value)}
                    className="w-full font-mono tabular-nums rounded-lg border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-950 px-2 py-1.5 text-xs"
                  />
                </div>
                <div>
                  <label className="block text-[11px] font-medium text-slate-600 dark:text-slate-400 mb-1">
                    End Date
                  </label>
                  <input
                    type="date"
                    value={subEndDate}
                    onChange={(e) => setSubEndDate(e.target.value)}
                    className="w-full font-mono tabular-nums rounded-lg border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-950 px-2 py-1.5 text-xs"
                  />
                </div>
              </div>

              {/* 10 Recurrence Types */}
              <div>
                <label className="block text-xs font-medium text-slate-700 dark:text-slate-300 mb-1">
                  Recurrence Pattern
                </label>
                <select
                  value={subRecurrenceType}
                  onChange={(e) => setSubRecurrenceType(e.target.value as RecurrenceType)}
                  className="w-full rounded-lg border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-950 px-2.5 py-2 text-xs text-slate-900 dark:text-slate-100"
                >
                  {VALID_RECURRENCE_TYPES.map((rt) => (
                    <option key={rt} value={rt}>
                      {RECURRENCE_TYPE_LABELS[rt]}
                    </option>
                  ))}
                </select>
              </div>

              {(subRecurrenceType === 'selected_weekdays' ||
                subRecurrenceType === 'weekly_frequency') && (
                <div className="space-y-2 rounded-lg border border-slate-200 dark:border-slate-800 p-3 bg-slate-50/70 dark:bg-slate-950/40">
                  {subRecurrenceType === 'weekly_frequency' && (
                    <div className="flex items-center justify-between gap-3">
                      <label className="text-xs font-medium text-slate-700 dark:text-slate-300">
                        Sessions per Week (1–7)
                      </label>
                      <input
                        type="number"
                        min={1}
                        max={7}
                        value={subSessionsPerWeek}
                        onChange={(e) =>
                          setSubSessionsPerWeek(Math.max(1, Math.min(7, Number(e.target.value) || 1)))
                        }
                        className="w-20 font-mono tabular-nums rounded-lg border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-900 px-2 py-1 text-xs"
                      />
                    </div>
                  )}
                  <div className="space-y-1">
                    <p className="text-[11px] font-medium text-slate-600 dark:text-slate-400">
                      {subRecurrenceType === 'weekly_frequency'
                        ? 'Preferred Weekdays (optional)'
                        : 'Selected Weekdays'}
                    </p>
                    <div className="flex flex-wrap gap-1.5">
                      {WEEKDAY_BUTTONS.map((d) => {
                        const active = subWeekdays.includes(d.idx);
                        return (
                          <button
                            key={d.idx}
                            type="button"
                            onClick={() => toggleSubWeekday(d.idx)}
                            className={`px-2 py-1 rounded-md text-[11px] font-medium border cursor-pointer ${
                              active
                                ? 'border-indigo-600 bg-indigo-600 text-white'
                                : 'border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-900 text-slate-700 dark:text-slate-300'
                            }`}
                          >
                            {d.label}
                          </button>
                        );
                      })}
                    </div>
                  </div>
                </div>
              )}

              {subRecurrenceType === 'custom_interval' && (
                <div className="grid grid-cols-2 gap-3 rounded-lg border border-slate-200 dark:border-slate-800 p-3 bg-slate-50/70 dark:bg-slate-950/40">
                  <div>
                    <label className="block text-[11px] font-medium text-slate-600 dark:text-slate-400 mb-1">
                      Every N Days (1–365)
                    </label>
                    <input
                      type="number"
                      min={1}
                      max={365}
                      value={subIntervalDays}
                      onChange={(e) =>
                        setSubIntervalDays(Math.max(1, Math.min(365, Number(e.target.value) || 1)))
                      }
                      className="w-full font-mono tabular-nums rounded-lg border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-900 px-2.5 py-1.5 text-xs"
                    />
                  </div>
                  <div>
                    <label className="block text-[11px] font-medium text-slate-600 dark:text-slate-400 mb-1">
                      Anchor Date (Start Date)
                    </label>
                    <input
                      type="date"
                      value={subStartDate || todayDate}
                      onChange={(e) => setSubStartDate(e.target.value)}
                      className="w-full font-mono tabular-nums rounded-lg border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-900 px-2.5 py-1.5 text-xs"
                    />
                  </div>
                </div>
              )}

              {subRecurrenceType === 'specific_dates' && (
                <div className="space-y-2 rounded-lg border border-slate-200 dark:border-slate-800 p-3 bg-slate-50/70 dark:bg-slate-950/40">
                  <div className="flex items-center gap-2">
                    <input
                      type="date"
                      value={newSubSpecificDate}
                      onChange={(e) => setNewSubSpecificDate(e.target.value)}
                      className="font-mono tabular-nums rounded-lg border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-900 px-2.5 py-1 text-xs"
                    />
                    <button
                      type="button"
                      disabled={!newSubSpecificDate}
                      onClick={() => {
                        if (!newSubSpecificDate) return;
                        setSubSpecificDates((prev) =>
                          Array.from(new Set([...prev, newSubSpecificDate])).sort()
                        );
                        setNewSubSpecificDate('');
                      }}
                      className="px-2.5 py-1 rounded-lg border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-900 text-xs font-medium cursor-pointer disabled:opacity-40"
                    >
                      Add Date
                    </button>
                  </div>
                  {subSpecificDates.length > 0 && (
                    <div className="flex flex-wrap gap-1.5">
                      {subSpecificDates.map((d) => (
                        <span
                          key={d}
                          className="inline-flex items-center gap-1 px-2 py-0.5 rounded-md border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-900 font-mono tabular-nums text-[11px]"
                        >
                          <span>{d}</span>
                          <button
                            type="button"
                            onClick={() =>
                              setSubSpecificDates((prev) => prev.filter((item) => item !== d))
                            }
                            className="text-slate-400 hover:text-rose-600 cursor-pointer"
                          >
                            <X className="w-3 h-3" />
                          </button>
                        </span>
                      ))}
                    </div>
                  )}
                </div>
              )}

              {subRecurrenceType === 'custom_rule' && (
                <div className="space-y-2.5 rounded-lg border border-slate-200 dark:border-slate-800 p-3 bg-slate-50/70 dark:bg-slate-950/40">
                  <select
                    value={subCustomKind}
                    onChange={(e) =>
                      setSubCustomKind(e.target.value as NonNullable<CustomRecurrenceRule['kind']>)
                    }
                    className="w-full rounded-lg border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-900 px-2.5 py-1.5 text-xs"
                  >
                    <option value="monthly_dates">Specific Days of Month (e.g., 1, 15)</option>
                    <option value="nth_weekday_of_month">Nth Weekday of Month (e.g., 1st Friday)</option>
                    <option value="rrule_like">RRULE Expression (FREQ=DAILY/WEEKLY)</option>
                  </select>

                  {subCustomKind === 'monthly_dates' && (
                    <input
                      type="text"
                      value={subMonthlyDatesText}
                      onChange={(e) => setSubMonthlyDatesText(e.target.value)}
                      placeholder="1, 15, 28"
                      className="w-full font-mono rounded-lg border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-900 px-2.5 py-1.5 text-xs"
                    />
                  )}

                  {subCustomKind === 'nth_weekday_of_month' && (
                    <div className="grid grid-cols-2 gap-2">
                      <select
                        value={subNthWeek}
                        onChange={(e) =>
                          setSubNthWeek(Number(e.target.value) as 1 | 2 | 3 | 4 | -1)
                        }
                        className="rounded-lg border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-900 px-2 py-1.5 text-xs"
                      >
                        <option value={1}>1st</option>
                        <option value={2}>2nd</option>
                        <option value={3}>3rd</option>
                        <option value={4}>4th</option>
                        <option value={-1}>Last</option>
                      </select>
                      <select
                        value={subNthWeekday}
                        onChange={(e) => setSubNthWeekday(Number(e.target.value) as WeekdayNumber)}
                        className="rounded-lg border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-900 px-2 py-1.5 text-xs"
                      >
                        {WEEKDAY_BUTTONS.map((d) => (
                          <option key={d.idx} value={d.idx}>
                            {d.label}
                          </option>
                        ))}
                      </select>
                    </div>
                  )}

                  {subCustomKind === 'rrule_like' && (
                    <input
                      type="text"
                      value={subRruleExpression}
                      onChange={(e) => setSubRruleExpression(e.target.value)}
                      placeholder="FREQ=WEEKLY;BYDAY=SA,TU or FREQ=DAILY;INTERVAL=3"
                      className="w-full font-mono rounded-lg border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-900 px-2.5 py-1.5 text-xs"
                    />
                  )}
                </div>
              )}

              {/* Optional Excluded Dates */}
              <div className="space-y-1.5">
                <p className="text-[11px] font-medium text-slate-600 dark:text-slate-400">
                  Excluded Dates (optional blackout days)
                </p>
                <div className="flex items-center gap-2">
                  <input
                    type="date"
                    value={newSubExcludedDate}
                    onChange={(e) => setNewSubExcludedDate(e.target.value)}
                    className="font-mono tabular-nums rounded-lg border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-950 px-2.5 py-1 text-xs"
                  />
                  <button
                    type="button"
                    disabled={!newSubExcludedDate}
                    onClick={() => {
                      if (!newSubExcludedDate) return;
                      setSubExcludedDates((prev) =>
                        Array.from(new Set([...prev, newSubExcludedDate])).sort()
                      );
                      setNewSubExcludedDate('');
                    }}
                    className="px-2.5 py-1 rounded-lg border border-slate-200 dark:border-slate-700 text-xs font-medium cursor-pointer disabled:opacity-40"
                  >
                    Exclude Date
                  </button>
                </div>
                {subExcludedDates.length > 0 && (
                  <div className="flex flex-wrap gap-1.5">
                    {subExcludedDates.map((d) => (
                      <span
                        key={d}
                        className="inline-flex items-center gap-1 px-2 py-0.5 rounded-md border border-rose-200 dark:border-rose-800 bg-rose-50 dark:bg-rose-950/30 font-mono tabular-nums text-[11px] text-rose-700 dark:text-rose-300"
                      >
                        <span>{d}</span>
                        <button
                          type="button"
                          onClick={() =>
                            setSubExcludedDates((prev) => prev.filter((item) => item !== d))
                          }
                          className="cursor-pointer"
                        >
                          <X className="w-3 h-3" />
                        </button>
                      </span>
                    ))}
                  </div>
                )}
              </div>

              {/* Live Recurrence Preview */}
              <div className="rounded-lg border border-slate-200 dark:border-slate-800 bg-slate-50/80 dark:bg-slate-950/50 p-3 space-y-1">
                <p className="text-[11px] font-semibold text-slate-700 dark:text-slate-200">
                  Preview: {formatRecurrenceSummary(subRecurrenceType, draftRecurrenceConfig)}
                </p>
                {!draftRecurrenceValidation.valid ? (
                  <p className="text-[11px] text-red-600 dark:text-red-400">
                    {draftRecurrenceValidation.errors.join(' ')}
                  </p>
                ) : (
                  <>
                    {draftRecurrenceValidation.warnings.map((w, idx) => (
                      <p key={idx} className="text-[11px] text-amber-600 dark:text-amber-400">
                        {w}
                      </p>
                    ))}
                    <p className="text-[11px] font-mono tabular-nums text-slate-500 dark:text-slate-400">
                      Next matching dates:{' '}
                      {draftPreviewDates.length > 0 ? draftPreviewDates.join(', ') : 'None in next 90 days'}
                    </p>
                  </>
                )}
              </div>

              <div>
                <label className="block text-[11px] font-medium text-slate-600 dark:text-slate-400 mb-1">
                  Subcategory AI Instructions (optional)
                </label>
                <input
                  type="text"
                  maxLength={400}
                  value={subCustomInstructions}
                  onChange={(e) => setSubCustomInstructions(e.target.value)}
                  placeholder="e.g., Keep Fabricode campaigns separate from Tara creative blocks"
                  className="w-full rounded-lg border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-950 px-3 py-1.5 text-xs"
                />
              </div>

              <button
                type="button"
                onClick={() => setShowSubPrefs((prev) => !prev)}
                className="text-xs font-medium text-indigo-600 dark:text-indigo-400 hover:underline cursor-pointer"
              >
                {showSubPrefs ? 'Hide Subcategory Scheduling Defaults' : '+ Configure Subcategory Scheduling Defaults'}
              </button>

              {showSubPrefs && (
                <SchedulingPreferencesEditor
                  mode="subcategory"
                  value={subSchedulingPrefs}
                  onChange={setSubSchedulingPrefs}
                  categoryPreferences={selectedSubParentCategory?.defaultSchedulingPreferences}
                  categoryName={selectedSubParentCategory?.name}
                  subcategoryName={subName || undefined}
                />
              )}

              <button
                type="submit"
                disabled={savingSub || !subName.trim() || !draftRecurrenceValidation.valid}
                className="w-full py-2 px-4 rounded-lg bg-indigo-600 text-white text-xs font-medium hover:bg-indigo-500 disabled:opacity-50 cursor-pointer"
              >
                {savingSub
                  ? 'Saving…'
                  : editingSubId
                  ? 'Update Subcategory & Recurrence'
                  : 'Create Subcategory'}
              </button>
            </form>
          </div>

          {/* Create / Edit Category Form */}
          <div className="rounded-xl border border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-900 overflow-hidden">
            <div className="px-5 py-4 border-b border-slate-200 dark:border-slate-800 flex items-center justify-between">
              <div className="flex items-center gap-2">
                <Plus className="w-4 h-4 text-indigo-600 dark:text-indigo-400" />
                <h3 className="font-display text-sm font-semibold text-slate-900 dark:text-slate-100">
                  {editingId ? 'Edit Environment Category' : 'Create Environment Category'}
                </h3>
              </div>
              {editingId && (
                <button
                  type="button"
                  onClick={resetForm}
                  className="text-xs text-slate-500 hover:text-slate-800 dark:hover:text-slate-200 cursor-pointer"
                >
                  Cancel edit
                </button>
              )}
            </div>

            <form onSubmit={handleSave} className="p-5 space-y-4">
              <div>
                <label className="block text-xs font-medium text-slate-700 dark:text-slate-300 mb-1">
                  Category Name
                </label>
                <input
                  type="text"
                  required
                  maxLength={80}
                  value={name}
                  onChange={(e) => setName(e.target.value)}
                  placeholder="e.g., Creative Direction & Brand"
                  className="w-full rounded-lg border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-950 px-3 py-2 text-xs text-slate-900 dark:text-slate-100"
                />
              </div>

              <div>
                <label className="block text-xs font-medium text-slate-700 dark:text-slate-300 mb-1">
                  Description
                </label>
                <textarea
                  rows={2}
                  maxLength={300}
                  value={description}
                  onChange={(e) => setDescription(e.target.value)}
                  placeholder="What types of work share this cognitive workspace?"
                  className="w-full rounded-lg border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-950 px-3 py-2 text-xs text-slate-900 dark:text-slate-100"
                />
              </div>

              <div className="grid grid-cols-2 gap-3">
                <div>
                  <label className="block text-xs font-medium text-slate-700 dark:text-slate-300 mb-1">
                    Color Accent
                  </label>
                  <select
                    value={color}
                    onChange={(e) => setColor(e.target.value as EnvironmentColorToken)}
                    className="w-full rounded-lg border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-950 px-2.5 py-2 text-xs text-slate-900 dark:text-slate-100"
                  >
                    {COLOR_OPTIONS.map((c) => (
                      <option key={c} value={c}>
                        {ENVIRONMENT_COLOR_TOKENS[c].label}
                      </option>
                    ))}
                  </select>
                </div>

                <div>
                  <label className="block text-xs font-medium text-slate-700 dark:text-slate-300 mb-1">
                    Default Session (min)
                  </label>
                  <input
                    type="number"
                    min={10}
                    max={240}
                    step={5}
                    value={defaultSessionMinutes}
                    onChange={(e) =>
                      setDefaultSessionMinutes(
                        Math.max(10, Math.min(240, Number(e.target.value) || 45))
                      )
                    }
                    className="w-full rounded-lg border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-950 px-2.5 py-2 text-xs font-mono tabular-nums text-slate-900 dark:text-slate-100"
                  />
                </div>
              </div>

              <div>
                <label className="block text-xs font-medium text-slate-700 dark:text-slate-300 mb-1">
                  Default Energy Requirement
                </label>
                <select
                  value={defaultEnergyTier}
                  onChange={(e) => setDefaultEnergyTier(e.target.value as EnergyTier)}
                  className="w-full rounded-lg border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-950 px-2.5 py-2 text-xs text-slate-900 dark:text-slate-100"
                >
                  {ENERGY_OPTIONS.map((tier) => (
                    <option key={tier} value={tier}>
                      {ENERGY_TIER_LABELS[tier]}
                    </option>
                  ))}
                </select>
              </div>

              <div>
                <label className="block text-xs font-medium text-slate-700 dark:text-slate-300 mb-1">
                  Legacy Subcategory Labels (comma separated)
                </label>
                <input
                  type="text"
                  value={subcategoriesText}
                  onChange={(e) => setSubcategoriesText(e.target.value)}
                  placeholder="e.g., Fabricode, Tara, Campaigns, Sourcing"
                  className="w-full rounded-lg border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-950 px-3 py-2 text-xs text-slate-900 dark:text-slate-100"
                />
              </div>

              <button
                type="button"
                onClick={() => setShowCategoryPrefs((prev) => !prev)}
                className="text-xs font-medium text-indigo-600 dark:text-indigo-400 hover:underline cursor-pointer"
              >
                {showCategoryPrefs
                  ? 'Hide Category Default Scheduling Preferences'
                  : '+ Configure Category Default Scheduling Preferences'}
              </button>

              {showCategoryPrefs && (
                <SchedulingPreferencesEditor
                  mode="category"
                  value={categoryDefaultPrefs}
                  onChange={setCategoryDefaultPrefs}
                  categoryName={name || undefined}
                />
              )}

              <button
                type="submit"
                disabled={saving || !name.trim()}
                className="w-full py-2 px-4 rounded-lg bg-slate-900 dark:bg-white text-white dark:text-slate-900 text-xs font-medium hover:bg-slate-800 dark:hover:bg-slate-100 disabled:opacity-50 cursor-pointer"
              >
                {saving
                  ? 'Saving…'
                  : editingId
                  ? 'Update Environment'
                  : 'Create Environment'}
              </button>
            </form>
          </div>

          {/* Safe Category Merge */}
          <div className="rounded-xl border border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-900 overflow-hidden">
            <div className="px-5 py-4 border-b border-slate-200 dark:border-slate-800 flex items-center gap-2">
              <GitMerge className="w-4 h-4 text-slate-600 dark:text-slate-300" />
              <h3 className="font-display text-sm font-semibold text-slate-900 dark:text-slate-100">
                Safe Category Merge
              </h3>
            </div>

            <form onSubmit={handleMerge} className="p-5 space-y-3">
              <p className="text-xs text-slate-500 dark:text-slate-400">
                Reassign all subcategories, goals, and tasks from one environment into another atomically without losing data.
              </p>

              <div className="space-y-2">
                <label className="block text-[11px] font-medium text-slate-500 dark:text-slate-400">
                  Source Category (will be archived/removed)
                </label>
                <select
                  value={mergeSourceId}
                  onChange={(e) => setMergeSourceId(e.target.value)}
                  className="w-full rounded-lg border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-950 px-2.5 py-2 text-xs text-slate-900 dark:text-slate-100"
                >
                  <option value="">Select source category…</option>
                  {activeCategories.map((c) => (
                    <option key={c.id} value={c.id}>
                      {c.name}
                    </option>
                  ))}
                </select>
              </div>

              <div className="space-y-2">
                <label className="block text-[11px] font-medium text-slate-500 dark:text-slate-400">
                  Destination Category
                </label>
                <select
                  value={mergeTargetId}
                  onChange={(e) => setMergeTargetId(e.target.value)}
                  className="w-full rounded-lg border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-950 px-2.5 py-2 text-xs text-slate-900 dark:text-slate-100"
                >
                  <option value="">Select destination category…</option>
                  {activeCategories
                    .filter((c) => c.id !== mergeSourceId)
                    .map((c) => (
                      <option key={c.id} value={c.id}>
                        {c.name}
                      </option>
                    ))}
                </select>
              </div>

              {mergeSourceId && (
                <p className="text-xs font-mono tabular-nums text-slate-600 dark:text-slate-300">
                  Will migrate {mergeImpactCount.targets} goal(s) and {mergeImpactCount.tasks} task(s).
                </p>
              )}

              <button
                type="submit"
                disabled={
                  merging ||
                  !mergeSourceId ||
                  !mergeTargetId ||
                  mergeSourceId === mergeTargetId
                }
                className="w-full py-2 px-4 rounded-lg border border-slate-200 dark:border-slate-700 text-xs font-medium text-slate-800 dark:text-slate-100 hover:bg-slate-50 dark:hover:bg-slate-800 disabled:opacity-50 cursor-pointer"
              >
                {merging ? 'Merging…' : 'Merge & Reassign Items'}
              </button>
            </form>
          </div>
        </div>
      </div>
    </div>
  );
};
