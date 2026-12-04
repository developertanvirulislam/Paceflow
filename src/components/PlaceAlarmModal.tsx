import React, { useEffect, useMemo, useState } from 'react';
import { Bell, CheckCircle2, MapPin, ShieldCheck, X } from 'lucide-react';
import {
  formatPlaceAlarmRuleSummary,
  isValidLatitude,
  isValidLongitude,
  PLACE_ALARM_LIMITS,
  type PlaceAlarm,
  type PlaceAlarmCompletionBehavior,
  type PlaceAlarmRepeatMode,
  type PlaceAlarmTriggerType,
} from '../../shared/placeAlarm';
import type { DailyTask, TargetCategory, TargetPriority } from '../types';
import { PlaceAlarmMapPicker, type SelectedPlaceLocation } from './PlaceAlarmMapPicker';
import { getTranslatedCategoryLabel, useI18n } from '../i18n';

export interface PlaceAlarmSavePayload {
  id?: string;
  linkedTaskId?: string;
  createTask?: {
    title: string;
    description?: string;
    category?: TargetCategory;
    priority?: TargetPriority;
    estimatedMinutes?: number;
    dayDate?: string;
  };
  title: string;
  description?: string;
  locationName: string;
  formattedAddress?: string;
  placeId?: string;
  latitude: number;
  longitude: number;
  radiusMeters: number;
  triggerType: PlaceAlarmTriggerType;
  repeatMode: PlaceAlarmRepeatMode;
  selectedDays: number[];
  active: boolean;
  taskCompletionBehavior: PlaceAlarmCompletionBehavior;
  notificationCooldown: number;
  timezone: string;
}

interface PlaceAlarmModalProps {
  open: boolean;
  editingAlarm?: PlaceAlarm | null;
  initialTask?: DailyTask | null;
  tasks: DailyTask[];
  todayDate: string;
  onSave: (payload: PlaceAlarmSavePayload) => Promise<void>;
  onClose: () => void;
  onQuotaExceeded?: () => void;
}

const WEEKDAYS = [
  { day: 0, label: 'Sun', bnLabel: 'রবি' },
  { day: 1, label: 'Mon', bnLabel: 'সোম' },
  { day: 2, label: 'Tue', bnLabel: 'মঙ্গল' },
  { day: 3, label: 'Wed', bnLabel: 'বুধ' },
  { day: 4, label: 'Thu', bnLabel: 'বৃহ' },
  { day: 5, label: 'Fri', bnLabel: 'শুক্র' },
  { day: 6, label: 'Sat', bnLabel: 'শনি' },
];

const COOLDOWN_OPTIONS = [
  { seconds: 60, label: '1 min', bnLabel: '১ মিনিট' },
  { seconds: 300, label: '5 mins', bnLabel: '৫ মিনিট' },
  { seconds: 900, label: '15 mins', bnLabel: '১৫ মিনিট' },
  { seconds: 1800, label: '30 mins', bnLabel: '৩০ মিনিট' },
  { seconds: 3600, label: '1 hour', bnLabel: '১ ঘণ্টা' },
];

export function PlaceAlarmModal({
  open,
  editingAlarm,
  initialTask,
  tasks,
  todayDate,
  onSave,
  onClose,
  onQuotaExceeded,
}: PlaceAlarmModalProps) {
  const { language, t } = useI18n();
  const [linkMode, setLinkMode] = useState<'existing' | 'new_task' | 'standalone'>('standalone');
  const [linkedTaskId, setLinkedTaskId] = useState<string>('');
  const [title, setTitle] = useState('');
  const [description, setDescription] = useState('');
  const [newTaskCategory, setNewTaskCategory] = useState<TargetCategory>('personal');
  const [newTaskPriority, setNewTaskPriority] = useState<TargetPriority>('medium');
  const [newTaskMinutes, setNewTaskMinutes] = useState(30);

  const [location, setLocation] = useState<SelectedPlaceLocation>({
    latitude: 23.8103,
    longitude: 90.4125,
    radiusMeters: PLACE_ALARM_LIMITS.DEFAULT_RADIUS_METERS,
    locationName: '',
    formattedAddress: '',
    placeId: '',
  });

  const [triggerType, setTriggerType] = useState<PlaceAlarmTriggerType>('ENTER');
  const [repeatMode, setRepeatMode] = useState<PlaceAlarmRepeatMode>('EVERY_ENTRY');
  const [selectedDays, setSelectedDays] = useState<number[]>([0, 1, 2, 3, 4]);
  const [taskCompletionBehavior, setTaskCompletionBehavior] =
    useState<PlaceAlarmCompletionBehavior>('disable_alarm');
  const [notificationCooldown, setNotificationCooldown] = useState<number>(300);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const pendingTasks = useMemo(
    () => tasks.filter((t) => !t.isDone && t.status !== 'cancelled'),
    [tasks]
  );

  useEffect(() => {
    if (!open) return;
    setError(null);

    if (editingAlarm) {
      setLinkMode(editingAlarm.linkedTaskId ? 'existing' : 'standalone');
      setLinkedTaskId(editingAlarm.linkedTaskId || '');
      setTitle(editingAlarm.title);
      setDescription(editingAlarm.description || '');
      setLocation({
        latitude: editingAlarm.latitude,
        longitude: editingAlarm.longitude,
        radiusMeters: editingAlarm.radiusMeters,
        locationName: editingAlarm.locationName,
        formattedAddress: editingAlarm.formattedAddress || '',
        placeId: editingAlarm.placeId || '',
      });
      setTriggerType(editingAlarm.triggerType);
      setRepeatMode(editingAlarm.repeatMode);
      setSelectedDays(
        editingAlarm.selectedDays.length > 0 ? editingAlarm.selectedDays : [0, 1, 2, 3, 4]
      );
      setTaskCompletionBehavior(editingAlarm.taskCompletionBehavior);
      setNotificationCooldown(editingAlarm.notificationCooldown || 300);
      return;
    }

    if (initialTask) {
      setLinkMode('existing');
      setLinkedTaskId(initialTask.id);
      setTitle(initialTask.title);
      setDescription(initialTask.description || '');
    } else {
      setLinkMode('new_task');
      setLinkedTaskId('');
      setTitle('');
      setDescription('');
    }
    setNewTaskCategory('personal');
    setNewTaskPriority('medium');
    setNewTaskMinutes(30);
    setLocation({
      latitude: 23.8103,
      longitude: 90.4125,
      radiusMeters: PLACE_ALARM_LIMITS.DEFAULT_RADIUS_METERS,
      locationName: '',
      formattedAddress: '',
      placeId: '',
    });
    setTriggerType('ENTER');
    setRepeatMode('ONCE');
    setSelectedDays([0, 1, 2, 3, 4]);
    setTaskCompletionBehavior('disable_alarm');
    setNotificationCooldown(300);
  }, [open, editingAlarm, initialTask]);

  if (!open) return null;

  const selectedTask = pendingTasks.find((t) => t.id === linkedTaskId) || tasks.find((t) => t.id === linkedTaskId);

  const toggleDay = (d: number) => {
    setSelectedDays((prev) =>
      prev.includes(d) ? prev.filter((x) => x !== d) : [...prev, d].sort((a, b) => a - b)
    );
  };

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    setError(null);

    const effectiveTitle =
      linkMode === 'existing' && selectedTask && !title.trim()
        ? selectedTask.title
        : title.trim();

    if (!effectiveTitle) {
      setError(t('placeModal.errTitle'));
      return;
    }
    if (!location.locationName.trim()) {
      setError(t('placeModal.errLocation'));
      return;
    }
    if (!isValidLatitude(location.latitude) || !isValidLongitude(location.longitude)) {
      setError(t('placeModal.errCoords'));
      return;
    }
    if (linkMode === 'existing' && !linkedTaskId) {
      setError(t('placeModal.errChooseTask'));
      return;
    }
    if (repeatMode === 'SELECTED_DAYS' && selectedDays.length === 0) {
      setError(t('placeModal.errSelectedDays'));
      return;
    }

    setSaving(true);
    try {
      await onSave({
        ...(editingAlarm ? { id: editingAlarm.id } : {}),
        ...(linkMode === 'existing' ? { linkedTaskId } : {}),
        ...(linkMode === 'new_task' && !editingAlarm
          ? {
              createTask: {
                title: effectiveTitle,
                description: description.trim() || undefined,
                category: newTaskCategory,
                priority: newTaskPriority,
                estimatedMinutes: newTaskMinutes,
                dayDate: todayDate,
              },
            }
          : {}),
        title: effectiveTitle,
        description: description.trim() || undefined,
        locationName: location.locationName.trim(),
        formattedAddress: location.formattedAddress?.trim() || undefined,
        placeId: location.placeId?.trim() || undefined,
        latitude: location.latitude,
        longitude: location.longitude,
        radiusMeters: location.radiusMeters,
        triggerType,
        repeatMode,
        selectedDays: repeatMode === 'SELECTED_DAYS' ? selectedDays : [],
        active: editingAlarm ? editingAlarm.active : true,
        taskCompletionBehavior,
        notificationCooldown,
        timezone: PLACE_ALARM_LIMITS.DEFAULT_TIMEZONE,
      });
      onClose();
    } catch (err) {
      setError(err instanceof Error ? err.message : t('placeModal.errSave'));
    } finally {
      setSaving(false);
    }
  };

  const rulePreview = formatPlaceAlarmRuleSummary({
    triggerType,
    repeatMode,
    selectedDays,
    radiusMeters: location.radiusMeters,
  });

  return (
    <div className="fixed inset-0 z-50 bg-slate-950/60 backdrop-blur-sm flex items-center justify-center p-3 sm:p-4 overflow-y-auto">
      <div className="bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-xl shadow-2xl w-full max-w-3xl max-h-[94vh] flex flex-col">
        {/* Header */}
        <div className="flex items-center justify-between px-5 py-4 border-b border-slate-200 dark:border-slate-800">
          <div className="flex items-center gap-2.5">
            <div className="w-9 h-9 rounded-lg bg-indigo-50 dark:bg-indigo-950/60 border border-indigo-200 dark:border-indigo-800 flex items-center justify-center">
              <MapPin className="w-4 h-4 text-indigo-600 dark:text-indigo-400" />
            </div>
            <div>
              <h2 className="text-base font-bold text-slate-900 dark:text-slate-100">
                {editingAlarm ? t('placeModal.editTitle') : t('placeModal.newTitle')}
              </h2>
              <p className="text-xs text-slate-500 dark:text-slate-400">
                {t('placeModal.subtitle')}
              </p>
            </div>
          </div>
          <button
            type="button"
            onClick={onClose}
            className="p-1.5 rounded-lg text-slate-400 hover:text-slate-700 dark:hover:text-slate-200 hover:bg-slate-100 dark:hover:bg-slate-800"
            aria-label={t('target.closeModalAria')}
          >
            <X className="w-5 h-5" />
          </button>
        </div>

        <form onSubmit={handleSubmit} className="overflow-y-auto px-5 py-4 space-y-5">
          {error && (
            <div className="rounded-lg border border-rose-200 dark:border-rose-800 bg-rose-50 dark:bg-rose-950/40 px-3.5 py-2.5 text-xs font-medium text-rose-700 dark:text-rose-300">
              {error}
            </div>
          )}

          {/* Task Linking Mode */}
          {!editingAlarm && (
            <div>
              <label className="block text-xs font-semibold text-slate-700 dark:text-slate-300 mb-1.5">
                {t('placeModal.linkModeLabel')}
              </label>
              <div className="grid grid-cols-1 sm:grid-cols-3 gap-2">
                {[
                  {
                    id: 'new_task' as const,
                    label: t('placeModal.modeNewLabel'),
                    hint: t('placeModal.modeNewHint'),
                  },
                  {
                    id: 'existing' as const,
                    label: t('placeModal.modeExistingLabel'),
                    hint: t('placeModal.modeExistingHint'),
                  },
                  {
                    id: 'standalone' as const,
                    label: t('placeModal.modeStandaloneLabel'),
                    hint: t('placeModal.modeStandaloneHint'),
                  },
                ].map((opt) => (
                  <button
                    key={opt.id}
                    type="button"
                    onClick={() => setLinkMode(opt.id)}
                    className={`text-left p-2.5 rounded-lg border transition-colors ${
                      linkMode === opt.id
                        ? 'border-indigo-600 bg-indigo-50/80 dark:bg-indigo-950/40'
                        : 'border-slate-200 dark:border-slate-800 hover:bg-slate-50 dark:hover:bg-slate-800/60'
                    }`}
                  >
                    <div className="text-xs font-semibold text-slate-900 dark:text-slate-100">
                      {opt.label}
                    </div>
                    <div className="text-[11px] text-slate-500 dark:text-slate-400 mt-0.5">
                      {opt.hint}
                    </div>
                  </button>
                ))}
              </div>
            </div>
          )}

          {/* Existing Task Selector */}
          {linkMode === 'existing' && (
            <div>
              <label className="block text-xs font-semibold text-slate-700 dark:text-slate-300 mb-1">
                {t('placeModal.linkedTaskLabel')}
              </label>
              <select
                value={linkedTaskId}
                onChange={(e) => {
                  const nextId = e.target.value;
                  setLinkedTaskId(nextId);
                  const found = tasks.find((tItem) => tItem.id === nextId);
                  if (found && !title.trim()) {
                    setTitle(found.title);
                  }
                }}
                className="w-full px-3 py-2 rounded-lg border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-900 text-sm text-slate-900 dark:text-slate-100"
              >
                <option value="">{t('placeModal.selectPendingTask')}</option>
                {pendingTasks.map((tItem) => (
                  <option key={tItem.id} value={tItem.id}>
                    {tItem.title} ({tItem.dayDate})
                  </option>
                ))}
              </select>
            </div>
          )}

          {/* Reminder Title & Description */}
          <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
            <div>
              <label className="block text-xs font-semibold text-slate-700 dark:text-slate-300 mb-1">
                {linkMode === 'new_task' ? t('placeModal.taskAndReminderTitle') : t('placeModal.reminderTitleLabel')}
              </label>
              <input
                type="text"
                required
                maxLength={PLACE_ALARM_LIMITS.TITLE_MAX}
                value={title}
                onChange={(e) => setTitle(e.target.value)}
                placeholder={t('placeModal.titlePlaceholder')}
                className="w-full px-3 py-2 rounded-lg border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-900 text-sm text-slate-900 dark:text-slate-100 focus:outline-none focus:ring-2 focus:ring-indigo-500"
              />
            </div>

            <div>
              <label className="block text-xs font-semibold text-slate-700 dark:text-slate-300 mb-1">
                {t('placeModal.notesContextLabel')}
              </label>
              <input
                type="text"
                maxLength={PLACE_ALARM_LIMITS.DESCRIPTION_MAX}
                value={description}
                onChange={(e) => setDescription(e.target.value)}
                placeholder={t('placeModal.notesContextPlaceholder')}
                className="w-full px-3 py-2 rounded-lg border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-900 text-sm text-slate-900 dark:text-slate-100 focus:outline-none focus:ring-2 focus:ring-indigo-500"
              />
            </div>
          </div>

          {linkMode === 'new_task' && !editingAlarm && (
            <div className="grid grid-cols-3 gap-2.5 bg-slate-50 dark:bg-slate-800/40 p-3 rounded-lg border border-slate-200 dark:border-slate-800">
              <div>
                <label className="block text-[11px] font-semibold text-slate-600 dark:text-slate-400 mb-1">
                  {t('target.categoryLabel')}
                </label>
                <select
                  value={newTaskCategory}
                  onChange={(e) => setNewTaskCategory(e.target.value as TargetCategory)}
                  className="w-full px-2 py-1.5 rounded-md border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-900 text-xs"
                >
                  {(['business', 'personal', 'skills', 'reading', 'civic', 'health'] as TargetCategory[]).map((cat) => (
                    <option key={cat} value={cat}>
                      {getTranslatedCategoryLabel(cat, t)}
                    </option>
                  ))}
                </select>
              </div>
              <div>
                <label className="block text-[11px] font-semibold text-slate-600 dark:text-slate-400 mb-1">
                  {t('target.priorityLabel')}
                </label>
                <select
                  value={newTaskPriority}
                  onChange={(e) => setNewTaskPriority(e.target.value as TargetPriority)}
                  className="w-full px-2 py-1.5 rounded-md border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-900 text-xs"
                >
                  <option value="critical">{t('target.priorityCritical')}</option>
                  <option value="high">{t('target.priorityHigh')}</option>
                  <option value="medium">{t('target.priorityMedium')}</option>
                  <option value="low">{t('target.priorityLow')}</option>
                </select>
              </div>
              <div>
                <label className="block text-[11px] font-semibold text-slate-600 dark:text-slate-400 mb-1">
                  {t('placeModal.estDurationLabel')}
                </label>
                <input
                  type="number"
                  min={5}
                  max={480}
                  step={5}
                  value={newTaskMinutes}
                  onChange={(e) => setNewTaskMinutes(Number(e.target.value) || 30)}
                  className="w-full px-2 py-1.5 rounded-md border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-900 text-xs"
                />
              </div>
            </div>
          )}

          {/* Google Maps Interactive Picker */}
          <PlaceAlarmMapPicker
            value={location}
            onChange={setLocation}
            onQuotaExceeded={onQuotaExceeded}
          />

          {/* Trigger Type & Repeat Mode */}
          <div className="grid grid-cols-1 md:grid-cols-2 gap-4 pt-1">
            <div>
              <label className="block text-xs font-semibold text-slate-700 dark:text-slate-300 mb-1.5">
                {t('placeModal.triggerConditionLabel')}
              </label>
              <div className="grid grid-cols-3 gap-1.5">
                {[
                  { id: 'ENTER' as const, label: t('placeModal.triggerEnter') },
                  { id: 'EXIT' as const, label: t('placeModal.triggerExit') },
                  { id: 'ENTER_AND_EXIT' as const, label: t('placeModal.triggerBoth') },
                ].map((opt) => (
                  <button
                    key={opt.id}
                    type="button"
                    onClick={() => setTriggerType(opt.id)}
                    className={`px-2.5 py-2 rounded-lg text-xs font-semibold border transition-colors ${
                      triggerType === opt.id
                        ? 'bg-indigo-600 border-indigo-600 text-white'
                        : 'bg-white dark:bg-slate-900 border-slate-300 dark:border-slate-700 text-slate-700 dark:text-slate-200 hover:bg-slate-50 dark:hover:bg-slate-800'
                    }`}
                  >
                    {opt.label}
                  </button>
                ))}
              </div>
            </div>

            <div>
              <label className="block text-xs font-semibold text-slate-700 dark:text-slate-300 mb-1.5">
                {t('placeModal.repeatBehaviorLabel')}
              </label>
              <div className="grid grid-cols-3 gap-1.5">
                {[
                  { id: 'ONCE' as const, label: t('placeModal.repeatOnce') },
                  { id: 'EVERY_ENTRY' as const, label: t('placeModal.repeatEveryVisit') },
                  { id: 'SELECTED_DAYS' as const, label: t('placeModal.repeatSelectedDays') },
                ].map((opt) => (
                  <button
                    key={opt.id}
                    type="button"
                    onClick={() => setRepeatMode(opt.id)}
                    className={`px-2.5 py-2 rounded-lg text-xs font-semibold border transition-colors ${
                      repeatMode === opt.id
                        ? 'bg-indigo-600 border-indigo-600 text-white'
                        : 'bg-white dark:bg-slate-900 border-slate-300 dark:border-slate-700 text-slate-700 dark:text-slate-200 hover:bg-slate-50 dark:hover:bg-slate-800'
                    }`}
                  >
                    {opt.label}
                  </button>
                ))}
              </div>

              {repeatMode === 'SELECTED_DAYS' && (
                <div className="flex flex-wrap gap-1.5 mt-2">
                  {WEEKDAYS.map((w) => {
                    const active = selectedDays.includes(w.day);
                    return (
                      <button
                        key={w.day}
                        type="button"
                        onClick={() => toggleDay(w.day)}
                        className={`px-2.5 py-1 rounded-md text-xs font-semibold border ${
                          active
                            ? 'bg-indigo-600 border-indigo-600 text-white'
                            : 'bg-white dark:bg-slate-900 border-slate-300 dark:border-slate-700 text-slate-600 dark:text-slate-300'
                        }`}
                      >
                        {language === 'bn' ? w.bnLabel : w.label}
                      </button>
                    );
                  })}
                </div>
              )}
            </div>
          </div>

          {/* Completion Behavior & Cooldown */}
          <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
            <div>
              <label className="block text-xs font-semibold text-slate-700 dark:text-slate-300 mb-1">
                {t('placeModal.whenCompletedLabel')}
              </label>
              <select
                value={taskCompletionBehavior}
                onChange={(e) =>
                  setTaskCompletionBehavior(e.target.value as PlaceAlarmCompletionBehavior)
                }
                className="w-full px-3 py-2 rounded-lg border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-900 text-xs text-slate-800 dark:text-slate-200"
              >
                <option value="disable_alarm">{t('placeModal.behaviorDisable')}</option>
                <option value="keep_active">{t('placeModal.behaviorKeep')}</option>
                <option value="delete_alarm">{t('placeModal.behaviorDelete')}</option>
              </select>
            </div>

            <div>
              <label className="block text-xs font-semibold text-slate-700 dark:text-slate-300 mb-1">
                {t('placeModal.cooldownLabel')}
              </label>
              <select
                value={notificationCooldown}
                onChange={(e) => setNotificationCooldown(Number(e.target.value))}
                className="w-full px-3 py-2 rounded-lg border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-900 text-xs text-slate-800 dark:text-slate-200"
              >
                {COOLDOWN_OPTIONS.map((c) => (
                  <option key={c.seconds} value={c.seconds}>
                    {t('placeModal.cooldownMinBetween', { label: language === 'bn' ? c.bnLabel : c.label })}
                  </option>
                ))}
              </select>
            </div>
          </div>

          {/* Pre-Save Summary Card */}
          <div className="rounded-lg border border-indigo-200 dark:border-indigo-900 bg-indigo-50/60 dark:bg-indigo-950/30 p-3.5 space-y-1.5">
            <div className="flex items-center gap-2 text-xs font-bold text-indigo-800 dark:text-indigo-200">
              <ShieldCheck className="w-4 h-4" />
              {t('placeModal.summaryHeading')}
            </div>
            <div className="grid grid-cols-1 sm:grid-cols-2 gap-x-4 gap-y-1 text-xs text-slate-700 dark:text-slate-300">
              <div>
                <span className="font-semibold">{t('placeModal.summaryLocation')}</span>{' '}
                {location.locationName.trim() || t('placeModal.notNamedYet')}
              </div>
              <div>
                <span className="font-semibold">{t('placeModal.summaryRule')}</span> {rulePreview}
              </div>
              <div>
                <span className="font-semibold">{t('placeModal.summaryLinkedTask')}</span>{' '}
                {linkMode === 'existing'
                  ? selectedTask?.title || t('placeModal.selectATask')
                  : linkMode === 'new_task'
                  ? t('placeModal.createsNewTask', { title: title.trim() || t('placeModal.untitled') })
                  : t('placeModal.standaloneSummary')}
              </div>
              <div>
                <span className="font-semibold">{t('placeModal.onTaskDoneLabel')}</span>{' '}
                {taskCompletionBehavior === 'disable_alarm'
                  ? t('placeModal.disablesAlarm')
                  : taskCompletionBehavior === 'delete_alarm'
                  ? t('placeModal.deletesAlarm')
                  : t('placeModal.keepsAlarm')}
              </div>
            </div>
          </div>

          {/* Footer Buttons */}
          <div className="flex items-center justify-end gap-2.5 pt-2 border-t border-slate-200 dark:border-slate-800">
            <button
              type="button"
              onClick={onClose}
              className="px-4 py-2 rounded-lg border border-slate-300 dark:border-slate-700 text-xs font-semibold text-slate-700 dark:text-slate-200 hover:bg-slate-50 dark:hover:bg-slate-800"
            >
              {t('target.cancelBtn')}
            </button>
            <button
              type="submit"
              disabled={saving}
              className="inline-flex items-center gap-1.5 px-4 py-2 rounded-lg bg-indigo-600 hover:bg-indigo-700 text-white text-xs font-semibold disabled:opacity-60"
            >
              {editingAlarm ? <CheckCircle2 className="w-4 h-4" /> : <Bell className="w-4 h-4" />}
              {saving ? t('target.savingBtn') : editingAlarm ? t('target.saveChangesBtn') : t('placeModal.activateBtn')}
            </button>
          </div>
        </form>
      </div>
    </div>
  );
}
