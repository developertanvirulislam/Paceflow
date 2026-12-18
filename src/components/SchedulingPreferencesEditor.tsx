import React, { useMemo, useState } from 'react';
import {
  AlertTriangle,
  ArrowDown,
  ArrowUp,
  ChevronDown,
  ChevronUp,
  Clock,
  Plus,
  RotateCcw,
  SlidersHorizontal,
  X,
} from 'lucide-react';
import { useI18n } from '../i18n';
import {
  COMPLETION_URGENCY_LABELS,
  STEP_PROGRESSION_MODE_LABELS,
  TIME_FLEXIBILITY_LABELS,
  TIME_WINDOW_BOUNDS,
  WORK_FREQUENCY_LABELS,
  formatPreferenceSummary,
  resolveEffectivePreferences,
  sanitizeSchedulingPreferences,
  validatePreferenceContradictions,
  type CompletionUrgency,
  type MonthlyTarget,
  type PreferenceSource,
  type SchedulingPreferences,
  type StepProgressionMode,
  type TimeFlexibility,
  type TimeWindowKeyExtended,
  type WorkFrequency,
} from '../types';

const DAY_BUTTONS = [
  { idx: 0, label: 'Sun', bnLabel: 'রবি' },
  { idx: 1, label: 'Mon', bnLabel: 'সোম' },
  { idx: 2, label: 'Tue', bnLabel: 'মঙ্গল' },
  { idx: 3, label: 'Wed', bnLabel: 'বুধ' },
  { idx: 4, label: 'Thu', bnLabel: 'বৃহঃ' },
  { idx: 5, label: 'Fri', bnLabel: 'শুক্র' },
  { idx: 6, label: 'Sat', bnLabel: 'শনি' },
];

const BN_WORK_FREQUENCY: Record<WorkFrequency, string> = {
  flexible: 'নমনীয় (যেকোনো উপযুক্ত দিন)',
  daily: 'প্রতিদিন',
  selected_days: 'নির্বাচিত দিন',
  specific_dates: 'নির্দিষ্ট তারিখ',
  deadline_based: 'টার্গেট তারিখের মধ্যে',
};

const BN_URGENCY: Record<CompletionUrgency, string> = {
  no_strict_deadline: 'কঠোর ডেডলাইন নেই',
  gradual: 'ধীর ও নিয়মিত গতি',
  must_finish_before_deadline: 'ডেডলাইনের আগে শেষ করতে হবে',
  must_finish_this_week: 'এই সপ্তাহে শেষ করতে হবে',
  must_finish_today: 'আজই শেষ করতে হবে',
};

const BN_FLEXIBILITY: Record<TimeFlexibility, string> = {
  preferred_time: 'পছন্দের সময় (প্রয়োজনে সরানো যাবে)',
  fixed_time: 'নির্দিষ্ট সময় (কঠোর)',
  flexible: 'সম্পূর্ণ নমনীয়',
};

const BN_STEP_PROGRESSION: Record<StepProgressionMode, string> = {
  auto: 'স্বয়ংক্রিয় (পুনরাবৃত্তি অনুযায়ী নির্ধারিত)',
  daily_independent: 'দৈনিক নিয়মিত কাজ (প্রতিদিন আলাদা)',
  sequential_steps: 'ধারাবাহিক ধাপ (ধাপ ১ → ধাপ ২...)',
  daily_sequential: 'দৈনিক ধারাবাহিক ধাপ (দিনে ১টি করে)',
};

const BN_TIME_WINDOWS: Record<TimeWindowKeyExtended, string> = {
  early_morning: 'ভোর',
  morning: 'সকাল',
  afternoon: 'দুপুর/বিকাল',
  evening: 'সন্ধ্যা',
  night: 'রাত',
  custom_range: 'কাস্টম সময়',
  anytime: 'যেকোনো সময়',
};

const WINDOW_ORDER: TimeWindowKeyExtended[] = [
  'early_morning',
  'morning',
  'afternoon',
  'evening',
  'night',
  'custom_range',
  'anytime',
];

const FREQUENCIES: WorkFrequency[] = [
  'flexible',
  'daily',
  'selected_days',
  'specific_dates',
  'deadline_based',
];

const URGENCIES: CompletionUrgency[] = [
  'no_strict_deadline',
  'gradual',
  'must_finish_before_deadline',
  'must_finish_this_week',
  'must_finish_today',
];

const FLEXIBILITIES: TimeFlexibility[] = ['preferred_time', 'fixed_time', 'flexible'];

interface SchedulingPreferencesEditorProps {
  mode: 'category' | 'subcategory' | 'target' | 'task';
  value: SchedulingPreferences | undefined;
  onChange: (next: SchedulingPreferences | undefined) => void;
  allTargets?: MonthlyTarget[];
  selfTargetId?: string;
  parentTarget?: MonthlyTarget | null;
  categoryPreferences?: SchedulingPreferences;
  categoryName?: string;
  subcategoryPreferences?: SchedulingPreferences;
  subcategoryName?: string;
  subcategoryRecurrenceSummary?: string;
  legacyPreferredTimeOfDay?: 'morning' | 'afternoon' | 'evening' | 'any';
  legacyFlexibility?: 'fixed' | 'flexible';
  dailyCapacityMinutes?: number;
}

export function SchedulingPreferencesEditor({
  mode,
  value,
  onChange,
  allTargets = [],
  selfTargetId,
  parentTarget,
  categoryPreferences,
  categoryName,
  subcategoryPreferences,
  subcategoryName,
  subcategoryRecurrenceSummary,
  legacyPreferredTimeOfDay,
  legacyFlexibility,
  dailyCapacityMinutes,
}: SchedulingPreferencesEditorProps) {
  const { language, t } = useI18n();
  const isBn = language === 'bn';
  const [advancedOpen, setAdvancedOpen] = useState(false);
  const [newSpecificDate, setNewSpecificDate] = useState('');

  const resolved = useMemo(
    () =>
      resolveEffectivePreferences({
        categoryPreferences: mode === 'category' ? value : categoryPreferences,
        subcategoryPreferences:
          mode === 'subcategory'
            ? value
            : mode === 'category'
            ? undefined
            : subcategoryPreferences,
        targetPreferences:
          mode === 'target'
            ? value
            : mode === 'task'
            ? parentTarget?.schedulingPreferences
            : undefined,
        targetSelectedDays: mode === 'task' ? parentTarget?.selectedDays : undefined,
        taskPreferences: mode === 'task' ? value : undefined,
        legacyPreferredTimeOfDay: mode === 'task' ? legacyPreferredTimeOfDay : undefined,
        legacyFlexibility: mode === 'task' ? legacyFlexibility : undefined,
      }),
    [
      mode,
      categoryPreferences,
      subcategoryPreferences,
      parentTarget,
      value,
      legacyPreferredTimeOfDay,
      legacyFlexibility,
    ]
  );

  // In category mode, values come from value directly; in subcategory/target/task modes show resolved inheritance
  const displayPrefs: SchedulingPreferences = useMemo(
    () => (mode === 'category' ? value ?? {} : resolved.effective),
    [mode, value, resolved.effective]
  );

  const selectedWindows = displayPrefs.preferredTimeWindows ?? [];
  const selectedDays = displayPrefs.selectedDays ?? [];
  const specificDates = displayPrefs.specificDates ?? [];
  const excludedDays = displayPrefs.excludedDays ?? [];

  const targetTitleById = useMemo(
    () => new Map(allTargets.map((t) => [t.id, t.title])),
    [allTargets]
  );

  const otherTargets = useMemo(
    () =>
      allTargets.filter((t) => t.id !== selfTargetId && !t.paused),
    [allTargets, selfTargetId]
  );

  const validationIssues = useMemo(
    () =>
      validatePreferenceContradictions(displayPrefs, {
        selfTargetId: mode === 'target' ? selfTargetId : parentTarget?.id,
        otherTargets,
        dailyCapacityMinutes,
      }),
    [displayPrefs, mode, selfTargetId, parentTarget?.id, otherTargets, dailyCapacityMinutes]
  );

  const updatePref = (patch: Partial<SchedulingPreferences>) => {
    const sourceForMode: PreferenceSource =
      mode === 'category'
        ? 'category_default'
        : mode === 'subcategory'
        ? 'subcategory_default'
        : mode === 'target'
        ? 'target_explicit'
        : 'task_explicit';

    const base: SchedulingPreferences = {
      ...(value ?? {}),
      ...patch,
      preferenceSource: sourceForMode,
    };

    // Clean empty arrays/values before sanitizing
    if (patch.selectedDays && patch.selectedDays.length === 0) {
      delete base.selectedDays;
    }
    if (patch.specificDates && patch.specificDates.length === 0) {
      delete base.specificDates;
    }
    if (patch.excludedDays && patch.excludedDays.length === 0) {
      delete base.excludedDays;
    }
    if (patch.preferredTimeWindows && patch.preferredTimeWindows.length === 0) {
      delete base.preferredTimeWindows;
    }
    if (patch.customTimeRange === undefined && 'customTimeRange' in patch) {
      delete base.customTimeRange;
    }
    if (!base.deadlineDate) delete base.deadlineDate;
    if (!base.mustHappenBeforeTargetId) delete base.mustHappenBeforeTargetId;
    if (!base.mustHappenAfterTargetId) delete base.mustHappenAfterTargetId;
    if (!base.customInstructions?.trim()) delete base.customInstructions;

    onChange(sanitizeSchedulingPreferences(base));
  };

  const toggleDayInList = (
    field: 'selectedDays' | 'excludedDays',
    dayIndex: number
  ) => {
    const current = field === 'selectedDays' ? selectedDays : excludedDays;
    const exists = current.includes(dayIndex);
    const next = exists
      ? current.filter((d) => d !== dayIndex)
      : [...current, dayIndex].sort((a, b) => a - b);

    if (field === 'selectedDays') {
      updatePref({
        selectedDays: next,
        ...(next.length > 0 && displayPrefs.workFrequency !== 'selected_days'
          ? { workFrequency: 'selected_days' }
          : {}),
      });
    } else {
      updatePref({ excludedDays: next });
    }
  };

  const togglePreferredWindow = (win: TimeWindowKeyExtended) => {
    const exists = selectedWindows.includes(win);
    let next: TimeWindowKeyExtended[];
    if (exists) {
      next = selectedWindows.filter((w) => w !== win);
    } else if (win === 'anytime') {
      next = ['anytime'];
    } else {
      next = [...selectedWindows.filter((w) => w !== 'anytime'), win];
    }

    if (win === 'custom_range' && !exists && !displayPrefs.customTimeRange) {
      updatePref({
        preferredTimeWindows: next,
        customTimeRange: { startHHMM: '09:00', endHHMM: '11:30' },
      });
      return;
    }

    if (win === 'custom_range' && exists) {
      updatePref({
        preferredTimeWindows: next,
        customTimeRange: undefined,
      });
      return;
    }

    updatePref({ preferredTimeWindows: next });
  };

  const movePreferredWindow = (idx: number, direction: -1 | 1) => {
    const targetIdx = idx + direction;
    if (targetIdx < 0 || targetIdx >= selectedWindows.length) return;
    const copy = [...selectedWindows];
    const [moved] = copy.splice(idx, 1);
    copy.splice(targetIdx, 0, moved);
    updatePref({ preferredTimeWindows: copy });
  };

  const handleAddSpecificDate = () => {
    if (!/^\d{4}-\d{2}-\d{2}$/.test(newSpecificDate)) return;
    const merged = Array.from(new Set([...specificDates, newSpecificDate])).sort();
    updatePref({
      workFrequency: 'specific_dates',
      specificDates: merged,
    });
    setNewSpecificDate('');
  };

  const provenanceLabel = (source: PreferenceSource): string => {
    if (mode === 'category') {
      return categoryName
        ? t('prefs.catDefaultNamed', { name: categoryName })
        : t('prefs.catDefaultGeneric');
    }
    if (mode === 'subcategory') {
      const hasSubOverride =
        value &&
        Object.keys(value).filter((k) => k !== 'preferenceSource').length > 0;
      if (hasSubOverride) {
        return subcategoryName
          ? t('prefs.subDefaultNamed', { name: subcategoryName })
          : t('prefs.subDefaultGeneric');
      }
      return categoryName
        ? t('prefs.inheritedCatNamed', { name: categoryName })
        : t('prefs.systemDefaultHierarchy');
    }
    if (mode === 'target') {
      if (resolved.hasExplicitTargetOverride || source === 'target_explicit') {
        return t('prefs.explicitTarget');
      }
      if (source === 'subcategory_default') {
        return subcategoryName
          ? t('prefs.inheritedSubNamed', { name: subcategoryName })
          : t('prefs.inheritedSubGeneric');
      }
      if (source === 'category_default') {
        return categoryName
          ? t('prefs.inheritedCatNamed', { name: categoryName })
          : t('prefs.inheritedCatGeneric');
      }
      return t('prefs.systemDefaultSaveNote');
    }
    if (resolved.hasExplicitTaskOverride || source === 'task_explicit') {
      return t('prefs.explicitTask');
    }
    if (parentTarget && (source === 'target_inherited' || source === 'target_explicit')) {
      return t('prefs.inheritedTargetNamed', { title: parentTarget.title });
    }
    if (source === 'subcategory_default') {
      return subcategoryName
        ? t('prefs.inheritedSubNamed', { name: subcategoryName })
        : t('prefs.inheritedSubGeneric');
    }
    if (source === 'category_default') {
      return categoryName
        ? t('prefs.inheritedCatNamed', { name: categoryName })
        : t('prefs.inheritedCatGeneric');
    }
    return t('prefs.aiSystemDefault');
  };

  const hasParentDefault =
    Boolean(categoryPreferences && Object.keys(categoryPreferences).length > 0) ||
    Boolean(subcategoryPreferences && Object.keys(subcategoryPreferences).length > 0) ||
    Boolean(parentTarget?.schedulingPreferences && Object.keys(parentTarget.schedulingPreferences).length > 0);

  const inheritanceChainText = useMemo(() => {
    const parts: string[] = [];
    if (categoryName) parts.push(categoryName);
    if (subcategoryName) parts.push(subcategoryName);
    if (parentTarget && mode === 'task') parts.push(parentTarget.title);
    if (mode === 'target') parts.push(isBn ? 'টার্গেট' : 'Target');
    if (mode === 'task') parts.push(isBn ? 'কাজ' : 'Task');
    return parts.length > 0
      ? parts.join(' → ')
      : isBn
      ? 'ক্যাটাগরি → সাবক্যাটাগরি → টার্গেট → কাজ → সিস্টেম'
      : 'Category → Subcategory → Target → Task → System';
  }, [categoryName, subcategoryName, parentTarget, mode, isBn]);

  return (
    <div className="border-t border-slate-200 dark:border-slate-800 pt-4 space-y-3">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="space-y-0.5">
          <h3 className="text-xs font-semibold text-slate-900 dark:text-slate-100 flex items-center gap-1.5">
            <Clock className="w-3.5 h-3.5 text-blue-600 dark:text-blue-400" />
            <span>{t('prefs.title')}</span>
          </h3>
          <p className="text-[11px] text-slate-500 dark:text-slate-400">
            <span className="font-medium text-slate-700 dark:text-slate-300">
              {provenanceLabel(resolved.provenance)}
            </span>
            {' · '}
            {formatPreferenceSummary(displayPrefs, targetTitleById)}
          </p>
          <p className="text-[10px] font-mono text-slate-400 dark:text-slate-500">
            {t('prefs.hierarchyLabel')} {inheritanceChainText}
            {subcategoryRecurrenceSummary ? ` · ${subcategoryRecurrenceSummary}` : ''}
          </p>
        </div>

        <div className="flex items-center gap-1.5">
          {mode === 'task' && resolved.hasExplicitTaskOverride && (
            <button
              type="button"
              onClick={() => onChange(undefined)}
              className="inline-flex items-center gap-1 px-2.5 py-1 rounded-md border border-slate-200 dark:border-slate-700 text-[11px] font-medium text-slate-700 dark:text-slate-200 hover:bg-slate-50 dark:hover:bg-slate-800 cursor-pointer"
            >
              <RotateCcw className="w-3 h-3" />
              <span>{t('prefs.resetTaskOverrides')}</span>
            </button>
          )}
          {mode === 'target' && resolved.hasExplicitTargetOverride && hasParentDefault && (
            <button
              type="button"
              onClick={() => onChange(undefined)}
              className="inline-flex items-center gap-1 px-2.5 py-1 rounded-md border border-slate-200 dark:border-slate-700 text-[11px] font-medium text-slate-700 dark:text-slate-200 hover:bg-slate-50 dark:hover:bg-slate-800 cursor-pointer"
            >
              <RotateCcw className="w-3 h-3" />
              <span>{t('prefs.resetTargetDefault')}</span>
            </button>
          )}
        </div>
      </div>

      {/* Core Row: Frequency, Urgency, Flexibility */}
      <div className="grid grid-cols-1 sm:grid-cols-3 gap-3">
        <div>
          <label className="block text-[11px] font-medium text-slate-600 dark:text-slate-400 mb-1">
            {t('prefs.workFrequency')}
          </label>
          <select
            value={displayPrefs.workFrequency ?? 'flexible'}
            onChange={(e) => {
              const freq = e.target.value as WorkFrequency;
              updatePref({
                workFrequency: freq,
                mustHappenDaily: freq === 'daily' ? true : displayPrefs.mustHappenDaily && freq !== 'flexible' ? displayPrefs.mustHappenDaily : undefined,
              });
            }}
            className="w-full rounded-lg border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-950 px-2.5 py-1.5 text-xs text-slate-900 dark:text-slate-100 focus:outline-none focus:ring-2 focus:ring-blue-600"
          >
            {FREQUENCIES.map((freq) => (
              <option key={freq} value={freq}>
                {isBn ? BN_WORK_FREQUENCY[freq] : WORK_FREQUENCY_LABELS[freq]}
              </option>
            ))}
          </select>
        </div>

        <div>
          <label className="block text-[11px] font-medium text-slate-600 dark:text-slate-400 mb-1">
            {t('prefs.completionUrgency')}
          </label>
          <select
            value={displayPrefs.completionUrgency ?? 'no_strict_deadline'}
            onChange={(e) =>
              updatePref({ completionUrgency: e.target.value as CompletionUrgency })
            }
            className="w-full rounded-lg border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-950 px-2.5 py-1.5 text-xs text-slate-900 dark:text-slate-100 focus:outline-none focus:ring-2 focus:ring-blue-600"
          >
            {URGENCIES.map((urg) => (
              <option key={urg} value={urg}>
                {isBn ? BN_URGENCY[urg] : COMPLETION_URGENCY_LABELS[urg]}
              </option>
            ))}
          </select>
        </div>

        <div>
          <label className="block text-[11px] font-medium text-slate-600 dark:text-slate-400 mb-1">
            {t('prefs.timeFlexibility')}
          </label>
          <select
            value={displayPrefs.timeFlexibility ?? 'preferred_time'}
            onChange={(e) =>
              updatePref({ timeFlexibility: e.target.value as TimeFlexibility })
            }
            className="w-full rounded-lg border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-950 px-2.5 py-1.5 text-xs text-slate-900 dark:text-slate-100 focus:outline-none focus:ring-2 focus:ring-blue-600"
          >
            {FLEXIBILITIES.map((flex) => (
              <option key={flex} value={flex}>
                {isBn ? BN_FLEXIBILITY[flex] : TIME_FLEXIBILITY_LABELS[flex]}
              </option>
            ))}
          </select>
        </div>
      </div>

      {/* Conditional Selected Weekdays Selector */}
      {displayPrefs.workFrequency === 'selected_days' && (
        <div className="space-y-1.5">
          <p className="text-[11px] font-medium text-slate-600 dark:text-slate-400">
            {t('prefs.activeWeekdays')}
          </p>
          <div className="flex flex-wrap gap-1.5">
            {DAY_BUTTONS.map((d) => {
              const active = selectedDays.includes(d.idx);
              return (
                <button
                  key={d.idx}
                  type="button"
                  onClick={() => toggleDayInList('selectedDays', d.idx)}
                  className={`px-2.5 py-1 rounded-md text-xs font-medium border cursor-pointer transition-colors ${
                    active
                      ? 'border-blue-600 bg-blue-600 text-white'
                      : 'border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-950 text-slate-700 dark:text-slate-300 hover:bg-slate-50 dark:hover:bg-slate-800'
                  }`}
                >
                  {isBn ? d.bnLabel : d.label}
                </button>
              );
            })}
          </div>
        </div>
      )}

      {/* Conditional Specific Dates Selector */}
      {displayPrefs.workFrequency === 'specific_dates' && (
        <div className="space-y-2">
          <p className="text-[11px] font-medium text-slate-600 dark:text-slate-400">
            {t('prefs.scheduledDates')}
          </p>
          <div className="flex flex-wrap items-center gap-2">
            <input
              type="date"
              value={newSpecificDate}
              onChange={(e) => setNewSpecificDate(e.target.value)}
              className="font-mono tabular-nums rounded-lg border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-950 px-2.5 py-1 text-xs text-slate-900 dark:text-slate-100"
            />
            <button
              type="button"
              onClick={handleAddSpecificDate}
              disabled={!newSpecificDate}
              className="inline-flex items-center gap-1 px-2.5 py-1 rounded-lg border border-slate-200 dark:border-slate-700 text-xs font-medium text-slate-700 dark:text-slate-200 hover:bg-slate-50 dark:hover:bg-slate-800 cursor-pointer disabled:opacity-40"
            >
              <Plus className="w-3.5 h-3.5" />
              <span>{t('prefs.addDateBtn')}</span>
            </button>
          </div>
          {specificDates.length > 0 && (
            <div className="flex flex-wrap gap-1.5">
              {specificDates.map((dt) => (
                <span
                  key={dt}
                  className="inline-flex items-center gap-1.5 px-2 py-0.5 rounded-md border border-slate-200 dark:border-slate-700 bg-slate-50 dark:bg-slate-900 font-mono tabular-nums text-[11px] text-slate-700 dark:text-slate-200"
                >
                  <span>{dt}</span>
                  <button
                    type="button"
                    onClick={() =>
                      updatePref({
                        specificDates: specificDates.filter((d) => d !== dt),
                      })
                    }
                    className="text-slate-400 hover:text-red-600 cursor-pointer"
                    aria-label={`Remove ${dt}`}
                  >
                    <X className="w-3 h-3" />
                  </button>
                </span>
              ))}
            </div>
          )}
        </div>
      )}

      {/* Deadline Date when urgency requires deadline */}
      {(displayPrefs.completionUrgency === 'must_finish_before_deadline' ||
        displayPrefs.workFrequency === 'deadline_based' ||
        Boolean(displayPrefs.deadlineDate)) && (
        <div className="max-w-xs">
          <label className="block text-[11px] font-medium text-slate-600 dark:text-slate-400 mb-1">
            {t('prefs.strictDeadlineOpt')}
          </label>
          <input
            type="date"
            value={displayPrefs.deadlineDate ?? ''}
            onChange={(e) => updatePref({ deadlineDate: e.target.value || undefined })}
            className="w-full font-mono tabular-nums rounded-lg border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-950 px-2.5 py-1.5 text-xs text-slate-900 dark:text-slate-100"
          />
        </div>
      )}

      {/* Preferred Time Windows (Ordered) */}
      <div className="space-y-2">
        <div className="flex items-center justify-between gap-2">
          <p className="text-[11px] font-medium text-slate-600 dark:text-slate-400">
            {t('prefs.preferredWindowsHint')}
          </p>
        </div>
        <div className="flex flex-wrap gap-1.5">
          {WINDOW_ORDER.map((win) => {
            const activeIdx = selectedWindows.indexOf(win);
            const isSelected = activeIdx !== -1;
            return (
              <button
                key={win}
                type="button"
                onClick={() => togglePreferredWindow(win)}
                className={`px-2.5 py-1 rounded-md text-xs font-medium border cursor-pointer transition-colors ${
                  isSelected
                    ? 'border-blue-600 bg-blue-600 text-white'
                    : 'border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-950 text-slate-700 dark:text-slate-300 hover:bg-slate-50 dark:hover:bg-slate-800'
                }`}
              >
                {isSelected ? `#${activeIdx + 1} ` : ''}
                {isBn ? BN_TIME_WINDOWS[win] : TIME_WINDOW_BOUNDS[win].shortLabel}
              </button>
            );
          })}
        </div>

        {/* Ordered priority adjustment list when 2+ windows selected */}
        {selectedWindows.length >= 2 && (
          <div className="rounded-lg border border-slate-200 dark:border-slate-800 divide-y divide-slate-100 dark:divide-slate-800 bg-slate-50/70 dark:bg-slate-950/40">
            {selectedWindows.map((win, idx) => (
              <div
                key={win}
                className="px-2.5 py-1.5 flex items-center justify-between gap-2 text-xs"
              >
                <span className="font-mono text-slate-600 dark:text-slate-300">
                  #{idx + 1} · {isBn ? BN_TIME_WINDOWS[win] : TIME_WINDOW_BOUNDS[win].label}
                </span>
                <div className="flex items-center gap-1">
                  <button
                    type="button"
                    disabled={idx === 0}
                    onClick={() => movePreferredWindow(idx, -1)}
                    className="p-1 rounded text-slate-500 hover:text-slate-900 dark:hover:text-slate-100 disabled:opacity-30 cursor-pointer"
                    aria-label={`Move ${TIME_WINDOW_BOUNDS[win].shortLabel} earlier`}
                  >
                    <ArrowUp className="w-3.5 h-3.5" />
                  </button>
                  <button
                    type="button"
                    disabled={idx === selectedWindows.length - 1}
                    onClick={() => movePreferredWindow(idx, 1)}
                    className="p-1 rounded text-slate-500 hover:text-slate-900 dark:hover:text-slate-100 disabled:opacity-30 cursor-pointer"
                    aria-label={`Move ${TIME_WINDOW_BOUNDS[win].shortLabel} later`}
                  >
                    <ArrowDown className="w-3.5 h-3.5" />
                  </button>
                </div>
              </div>
            ))}
          </div>
        )}

        {/* Custom Time Range HH:MM inputs */}
        {(selectedWindows.includes('custom_range') || Boolean(displayPrefs.customTimeRange)) && (
          <div className="grid grid-cols-2 gap-3 max-w-sm pt-1">
              <div>
              <label className="block text-[11px] text-slate-500 dark:text-slate-400 mb-1">
                {t('prefs.customStartLabel')}
              </label>
              <input
                type="time"
                value={displayPrefs.customTimeRange?.startHHMM ?? '09:00'}
                onChange={(e) =>
                  updatePref({
                    preferredTimeWindows: selectedWindows.includes('custom_range')
                      ? selectedWindows
                      : ['custom_range', ...selectedWindows.filter((w) => w !== 'anytime')],
                    customTimeRange: {
                      startHHMM: e.target.value || '09:00',
                      endHHMM: displayPrefs.customTimeRange?.endHHMM ?? '11:30',
                    },
                  })
                }
                className="w-full font-mono tabular-nums rounded-lg border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-950 px-2.5 py-1.5 text-xs text-slate-900 dark:text-slate-100"
              />
            </div>
            <div>
              <label className="block text-[11px] text-slate-500 dark:text-slate-400 mb-1">
                {t('prefs.customEndLabel')}
              </label>
              <input
                type="time"
                value={displayPrefs.customTimeRange?.endHHMM ?? '11:30'}
                onChange={(e) =>
                  updatePref({
                    preferredTimeWindows: selectedWindows.includes('custom_range')
                      ? selectedWindows
                      : ['custom_range', ...selectedWindows.filter((w) => w !== 'anytime')],
                    customTimeRange: {
                      startHHMM: displayPrefs.customTimeRange?.startHHMM ?? '09:00',
                      endHHMM: e.target.value || '11:30',
                    },
                  })
                }
                className="w-full font-mono tabular-nums rounded-lg border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-950 px-2.5 py-1.5 text-xs text-slate-900 dark:text-slate-100"
              />
            </div>
          </div>
        )}
      </div>

      {/* Expandable Advanced Scheduling Rules */}
      <div className="rounded-lg border border-slate-200 dark:border-slate-800 bg-slate-50/60 dark:bg-slate-950/40">
        <button
          type="button"
          onClick={() => setAdvancedOpen((prev) => !prev)}
          className="w-full px-3 py-2 flex items-center justify-between text-xs font-medium text-slate-700 dark:text-slate-200 hover:bg-slate-100/70 dark:hover:bg-slate-900/60 cursor-pointer"
        >
          <span className="inline-flex items-center gap-1.5">
            <SlidersHorizontal className="w-3.5 h-3.5 text-slate-500" />
            <span>{t('prefs.advancedRulesBtn')}</span>
          </span>
          {advancedOpen ? (
            <ChevronUp className="w-4 h-4 text-slate-400" />
          ) : (
            <ChevronDown className="w-4 h-4 text-slate-400" />
          )}
        </button>

        {advancedOpen && (
          <div className="p-3 pt-2 border-t border-slate-200 dark:border-slate-800 space-y-3">
            <div className="grid grid-cols-1 sm:grid-cols-2 gap-2.5 text-xs">
              <label className="flex items-center gap-2 text-slate-700 dark:text-slate-300 cursor-pointer">
                <input
                  type="checkbox"
                  checked={Boolean(displayPrefs.mustHappenDaily)}
                  onChange={(e) =>
                    updatePref({
                      mustHappenDaily: e.target.checked,
                      ...(e.target.checked ? { workFrequency: 'daily' } : {}),
                    })
                  }
                  className="h-4 w-4 rounded border-slate-300 dark:border-slate-700"
                />
                <span>{t('prefs.mustHappenDaily')}</span>
              </label>
              <label className="flex items-center gap-2 text-slate-700 dark:text-slate-300 cursor-pointer">
                <input
                  type="checkbox"
                  checked={Boolean(displayPrefs.cannotSkipConsecutiveDays)}
                  onChange={(e) =>
                    updatePref({ cannotSkipConsecutiveDays: e.target.checked })
                  }
                  className="h-4 w-4 rounded border-slate-300 dark:border-slate-700"
                />
                <span>{t('prefs.cannotSkipConsecutive')}</span>
              </label>
            </div>

            {/* Excluded Weekdays */}
            <div className="space-y-1.5">
              <p className="text-[11px] font-medium text-slate-600 dark:text-slate-400">
                {t('prefs.excludedWeekdaysHint')}
              </p>
              <div className="flex flex-wrap gap-1.5">
                {DAY_BUTTONS.map((d) => {
                  const excluded = excludedDays.includes(d.idx);
                  return (
                    <button
                      key={d.idx}
                      type="button"
                      onClick={() => toggleDayInList('excludedDays', d.idx)}
                      className={`px-2 py-1 rounded-md text-[11px] font-medium border cursor-pointer transition-colors ${
                        excluded
                          ? 'border-red-500 bg-red-600 text-white'
                          : 'border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-900 text-slate-600 dark:text-slate-300 hover:bg-slate-50 dark:hover:bg-slate-800'
                      }`}
                    >
                      {isBn ? d.bnLabel : d.label}
                    </button>
                  );
                })}
              </div>
            </div>

            {/* Step Progression Mode */}
            <div>
              <label className="block text-[11px] font-medium text-slate-600 dark:text-slate-400 mb-1">
                {t('prefs.stepProgressionLabel')}
              </label>
              <select
                value={displayPrefs.stepProgressionMode ?? 'auto'}
                onChange={(e) => {
                  const val = e.target.value as StepProgressionMode;
                  updatePref({
                    stepProgressionMode: val === 'auto' ? undefined : val,
                  });
                }}
                className="w-full rounded-lg border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-900 px-2.5 py-1.5 text-xs text-slate-900 dark:text-slate-100"
              >
                {(Object.keys(STEP_PROGRESSION_MODE_LABELS) as StepProgressionMode[]).map(
                  (modeKey) => (
                    <option key={modeKey} value={modeKey}>
                      {isBn ? BN_STEP_PROGRESSION[modeKey] : STEP_PROGRESSION_MODE_LABELS[modeKey]}
                    </option>
                  )
                )}
              </select>
            </div>

            {/* Target Execution Ordering */}
            {otherTargets.length > 0 && (
              <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                <div>
                  <label className="block text-[11px] font-medium text-slate-600 dark:text-slate-400 mb-1">
                    {t('prefs.mustBeforeTarget')}
                  </label>
                  <select
                    value={displayPrefs.mustHappenBeforeTargetId ?? ''}
                    onChange={(e) =>
                      updatePref({
                        mustHappenBeforeTargetId: e.target.value || undefined,
                      })
                    }
                    className="w-full rounded-lg border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-900 px-2.5 py-1.5 text-xs text-slate-900 dark:text-slate-100"
                  >
                    <option value="">{t('taskModal.noneOpt')}</option>
                    {otherTargets.map((tgt) => (
                      <option key={tgt.id} value={tgt.id}>
                        {tgt.title}
                      </option>
                    ))}
                  </select>
                </div>

                <div>
                  <label className="block text-[11px] font-medium text-slate-600 dark:text-slate-400 mb-1">
                    {t('prefs.mustAfterTarget')}
                  </label>
                  <select
                    value={displayPrefs.mustHappenAfterTargetId ?? ''}
                    onChange={(e) =>
                      updatePref({
                        mustHappenAfterTargetId: e.target.value || undefined,
                      })
                    }
                    className="w-full rounded-lg border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-900 px-2.5 py-1.5 text-xs text-slate-900 dark:text-slate-100"
                  >
                    <option value="">{t('taskModal.noneOpt')}</option>
                    {otherTargets.map((tgt) => (
                      <option key={tgt.id} value={tgt.id}>
                        {tgt.title}
                      </option>
                    ))}
                  </select>
                </div>
              </div>
            )}

            {/* Session Bounds */}
            <div className="grid grid-cols-2 sm:grid-cols-4 gap-2.5">
              <div>
                <label className="block text-[11px] text-slate-500 dark:text-slate-400 mb-1">
                  {t('prefs.minSessionLabel')}
                </label>
                <input
                  type="number"
                  min={5}
                  max={360}
                  step={5}
                  value={displayPrefs.minSessionMinutes ?? ''}
                  placeholder="15"
                  onChange={(e) =>
                    updatePref({
                      minSessionMinutes: e.target.value ? Number(e.target.value) : undefined,
                    })
                  }
                  className="w-full font-mono tabular-nums rounded-lg border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-900 px-2 py-1 text-xs text-slate-900 dark:text-slate-100"
                />
              </div>
              <div>
                <label className="block text-[11px] text-slate-500 dark:text-slate-400 mb-1">
                  {t('prefs.maxSessionLabel')}
                </label>
                <input
                  type="number"
                  min={5}
                  max={720}
                  step={5}
                  value={displayPrefs.maxSessionMinutes ?? ''}
                  placeholder="90"
                  onChange={(e) =>
                    updatePref({
                      maxSessionMinutes: e.target.value ? Number(e.target.value) : undefined,
                    })
                  }
                  className="w-full font-mono tabular-nums rounded-lg border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-900 px-2 py-1 text-xs text-slate-900 dark:text-slate-100"
                />
              </div>
              <div>
                <label className="block text-[11px] text-slate-500 dark:text-slate-400 mb-1">
                  {t('prefs.breakAfterLabel')}
                </label>
                <input
                  type="number"
                  min={0}
                  max={120}
                  step={5}
                  value={displayPrefs.requiredBreakMinutes ?? ''}
                  placeholder="10"
                  onChange={(e) =>
                    updatePref({
                      requiredBreakMinutes: e.target.value ? Number(e.target.value) : undefined,
                    })
                  }
                  className="w-full font-mono tabular-nums rounded-lg border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-900 px-2 py-1 text-xs text-slate-900 dark:text-slate-100"
                />
              </div>
              <div>
                <label className="block text-[11px] text-slate-500 dark:text-slate-400 mb-1">
                  {t('prefs.maxPerDayLabel')}
                </label>
                <input
                  type="number"
                  min={1}
                  max={12}
                  value={displayPrefs.maxSessionsPerDay ?? ''}
                  placeholder="2"
                  onChange={(e) =>
                    updatePref({
                      maxSessionsPerDay: e.target.value ? Number(e.target.value) : undefined,
                    })
                  }
                  className="w-full font-mono tabular-nums rounded-lg border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-900 px-2 py-1 text-xs text-slate-900 dark:text-slate-100"
                />
              </div>
            </div>

            <div>
              <label className="block text-[11px] text-slate-500 dark:text-slate-400 mb-1">
                {t('prefs.customRuleOpt')}
              </label>
              <textarea
                rows={2}
                maxLength={400}
                value={displayPrefs.customInstructions ?? ''}
                onChange={(e) =>
                  updatePref({ customInstructions: e.target.value || undefined })
                }
                placeholder={t('prefs.customRulePlaceholder')}
                className="w-full rounded-lg border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-900 px-2.5 py-1.5 text-xs text-slate-900 dark:text-slate-100 resize-none"
              />
            </div>
          </div>
        )}
      </div>

      {/* Inline Contradiction Diagnostics */}
      {validationIssues.length > 0 && (
        <div className="space-y-1.5">
          {validationIssues.map((issue) => (
            <div
              key={issue.code}
              className={`rounded-lg border px-3 py-2 text-xs flex items-start gap-2 ${
                issue.severity === 'error'
                  ? 'border-red-200 dark:border-red-900/60 bg-red-50 dark:bg-red-950/30 text-red-700 dark:text-red-300'
                  : 'border-amber-200 dark:border-amber-900/60 bg-amber-50 dark:bg-amber-950/30 text-amber-800 dark:text-amber-300'
              }`}
            >
              <AlertTriangle className="w-3.5 h-3.5 shrink-0 mt-0.5" />
              <span>{issue.message}</span>
            </div>
          ))}
        </div>
      )}

      {/* Edit-Impact Notice */}
      <p className="text-[11px] text-slate-500 dark:text-slate-400">
        {t('prefs.editImpactNotice')}
      </p>
    </div>
  );
}
