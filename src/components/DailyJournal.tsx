import React, { useMemo, useState } from 'react';
import { BookOpenCheck, Pencil, Trash2 } from 'lucide-react';
import { EnergyLevel, FIELD_LIMITS, SituationLog } from '../types';
import { formatDayShort } from '../utils/dateUtils';
import { useI18n } from '../i18n';
import { WEEKLY_REFLECTION_TAG } from './WeeklyReflectionPrompt';

interface DailyJournalProps {
  todayDate: string;
  logs: SituationLog[];
  defaultAvailableMinutes: number;
  onSaveJournal: (params: {
    dayDate: string;
    journalNote: string;
    energyLevel: EnergyLevel;
    availableMinutes?: number;
    tags?: string[];
    existingLogId?: string;
  }) => Promise<void>;
  onDeleteLog: (logId: string) => Promise<void>;
  onOpenWeeklyReflection?: () => void;
}

export function DailyJournal({
  todayDate,
  logs,
  defaultAvailableMinutes,
  onSaveJournal,
  onDeleteLog,
  onOpenWeeklyReflection,
}: DailyJournalProps) {
  const { t, language, formatDate } = useI18n();
  const [note, setNote] = useState('');
  const [energyLevel, setEnergyLevel] = useState<EnergyLevel>('balanced');
  const [saving, setSaving] = useState(false);
  const [saveNotice, setSaveNotice] = useState<string | null>(null);
  const [saveError, setSaveError] = useState<string | null>(null);
  const [tagFilter, setTagFilter] = useState<'all' | 'weekly'>('all');

  const [editingId, setEditingId] = useState<string | null>(null);
  const [editingText, setEditingText] = useState('');
  const [editingEnergy, setEditingEnergy] = useState<EnergyLevel>('balanced');
  const [updating, setUpdating] = useState(false);

  const journalEntries = useMemo(() => {
    return logs.filter(
      (log) => log.entryType === 'journal' || Boolean(log.journalNote && log.journalNote.trim())
    );
  }, [logs]);

  const filteredEntries = useMemo(() => {
    if (tagFilter === 'weekly') {
      return journalEntries.filter(
        (e) =>
          (e.tags ?? []).includes(WEEKLY_REFLECTION_TAG) ||
          (e.journalNote ?? '').includes(WEEKLY_REFLECTION_TAG)
      );
    }
    return journalEntries;
  }, [journalEntries, tagFilter]);

  const weeklyCount = useMemo(
    () =>
      journalEntries.filter(
        (e) =>
          (e.tags ?? []).includes(WEEKLY_REFLECTION_TAG) ||
          (e.journalNote ?? '').includes(WEEKLY_REFLECTION_TAG)
      ).length,
    [journalEntries]
  );

  const todayCount = useMemo(
    () => journalEntries.filter((e) => e.dayDate === todayDate).length,
    [journalEntries, todayDate]
  );

  const handleSaveNew = async (e: React.FormEvent) => {
    e.preventDefault();
    const trimmed = note.trim();
    if (!trimmed || saving) return;

    setSaving(true);
    setSaveNotice(null);
    setSaveError(null);
    try {
      await onSaveJournal({
        dayDate: todayDate,
        journalNote: trimmed,
        energyLevel,
        availableMinutes: defaultAvailableMinutes,
      });
      setNote('');
      setSaveNotice(t('journal.saveNotice'));
    } catch (err: unknown) {
      setSaveError(err instanceof Error ? err.message : t('journal.saveError'));
    } finally {
      setSaving(false);
    }
  };

  const startEditing = (entry: SituationLog) => {
    setEditingId(entry.id);
    setEditingText(entry.journalNote || entry.situationNote || '');
    setEditingEnergy(entry.energyLevel);
  };

  const handleSaveEdit = async (entry: SituationLog) => {
    const trimmed = editingText.trim();
    if (!trimmed || updating) return;
    setUpdating(true);
    try {
      await onSaveJournal({
        dayDate: entry.dayDate,
        journalNote: trimmed,
        energyLevel: editingEnergy,
        existingLogId: entry.id,
      });
      setEditingId(null);
      setEditingText('');
    } finally {
      setUpdating(false);
    }
  };

  const formatDateChip = (dayDate: string): string =>
    language === 'bn'
      ? formatDate(dayDate, { weekday: 'short', month: 'short', day: 'numeric' })
      : formatDayShort(dayDate).label;

  const formatEntryTime = (entry: SituationLog): string => {
    if (!entry.createdAtIso) return formatDateChip(entry.dayDate);
    const dt = new Date(entry.createdAtIso);
    const timeStr = dt.toLocaleTimeString(language === 'bn' ? 'bn-BD' : [], {
      hour: '2-digit',
      minute: '2-digit',
    });
    return entry.dayDate === todayDate
      ? `${t('journal.todayPrefix')} · ${timeStr}`
      : `${formatDateChip(entry.dayDate)} · ${timeStr}`;
  };

  return (
    <div className="rounded-xl border border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-900 overflow-hidden">
      <div className="px-5 py-4 border-b border-slate-200 dark:border-slate-800 flex flex-wrap items-center justify-between gap-3">
        <div>
          <h3 className="font-display text-sm font-semibold text-slate-900 dark:text-slate-100">
            {t('journal.title')}
          </h3>
          <p className="text-xs text-slate-500 dark:text-slate-400 mt-0.5">
            {t('journal.subtitle')}
          </p>
        </div>
        <div className="flex flex-wrap items-center gap-2 shrink-0">
          {onOpenWeeklyReflection && (
            <button
              type="button"
              onClick={onOpenWeeklyReflection}
              className="inline-flex items-center gap-1.5 px-3 py-1.5 text-xs font-medium rounded-lg border border-slate-200 dark:border-slate-700 text-slate-700 dark:text-slate-200 hover:bg-slate-50 dark:hover:bg-slate-800 transition-colors cursor-pointer whitespace-nowrap"
            >
              <BookOpenCheck className="w-3.5 h-3.5 text-blue-600 dark:text-blue-400" />
              <span>{t('journal.weeklyReflectionBtn')}</span>
            </button>
          )}
          <span className="font-mono tabular-nums text-xs text-slate-500 dark:text-slate-400">
            {t('journal.countSummary', { todayCount, totalCount: journalEntries.length })}
          </span>
        </div>
      </div>

      <form onSubmit={handleSaveNew} className="p-5 space-y-3.5">
        <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-2">
          <label
            htmlFor="daily-journal-note"
            className="text-xs font-medium text-slate-600 dark:text-slate-400"
          >
            {t('journal.progressNoteLabel', { date: formatDateChip(todayDate) })}
          </label>
          <div className="flex items-center gap-1 p-0.5 bg-slate-100 dark:bg-slate-950 border border-slate-200 dark:border-slate-800 rounded-lg self-start sm:self-auto">
            {(['low', 'balanced', 'high'] as EnergyLevel[]).map((lvl) => (
              <button
                key={lvl}
                type="button"
                onClick={() => setEnergyLevel(lvl)}
                className={`px-2.5 py-1 text-[11px] font-medium rounded-md transition-colors cursor-pointer ${
                  energyLevel === lvl
                    ? 'bg-white dark:bg-slate-800 text-slate-900 dark:text-slate-100 shadow-xs'
                    : 'text-slate-500 dark:text-slate-400 hover:text-slate-900 dark:hover:text-slate-200'
                }`}
              >
                {t(`energy.${lvl}`)}
              </button>
            ))}
          </div>
        </div>

        <textarea
          id="daily-journal-note"
          rows={3}
          maxLength={FIELD_LIMITS.JOURNAL_NOTE_MAX}
          value={note}
          onChange={(e) => {
            setNote(e.target.value);
            if (saveNotice) setSaveNotice(null);
          }}
          placeholder={t('journal.placeholder')}
          className="w-full rounded-lg border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-950 px-3.5 py-2.5 text-sm text-slate-900 dark:text-slate-100 placeholder:text-slate-400 focus:outline-none focus:ring-2 focus:ring-blue-600"
        />

        {saveError && (
          <p className="text-xs text-red-600 dark:text-red-400">{saveError}</p>
        )}
        {saveNotice && (
          <p className="text-xs text-green-700 dark:text-green-400">{saveNotice}</p>
        )}

        <div className="flex items-center justify-between gap-3">
          <span className="font-mono tabular-nums text-[11px] text-slate-400 dark:text-slate-500">
            {note.length} / {FIELD_LIMITS.JOURNAL_NOTE_MAX}
          </span>
          <button
            type="submit"
            disabled={saving || !note.trim()}
            className="px-4 py-2 text-xs font-medium rounded-lg bg-slate-900 dark:bg-blue-600 text-white hover:bg-slate-800 dark:hover:bg-blue-500 transition-colors cursor-pointer disabled:opacity-50 whitespace-nowrap"
          >
            {saving ? t('app.saving') : t('journal.saveBtn')}
          </button>
        </div>
      </form>

      {journalEntries.length > 0 && (
        <div className="border-t border-slate-200 dark:border-slate-800 divide-y divide-slate-200 dark:divide-slate-800">
          {weeklyCount > 0 && (
            <div className="px-5 py-2.5 flex items-center justify-between gap-3 bg-slate-50/70 dark:bg-slate-950/50">
              <div className="flex items-center gap-1 p-0.5 bg-slate-100 dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-lg">
                <button
                  type="button"
                  onClick={() => setTagFilter('all')}
                  className={`px-2.5 py-1 text-[11px] font-medium rounded-md transition-colors cursor-pointer ${
                    tagFilter === 'all'
                      ? 'bg-white dark:bg-slate-800 text-slate-900 dark:text-slate-100 shadow-xs'
                      : 'text-slate-500 dark:text-slate-400'
                  }`}
                >
                  {t('journal.allNotesBtn', { count: journalEntries.length })}
                </button>
                <button
                  type="button"
                  onClick={() => setTagFilter('weekly')}
                  className={`px-2.5 py-1 text-[11px] font-medium font-mono rounded-md transition-colors cursor-pointer ${
                    tagFilter === 'weekly'
                      ? 'bg-white dark:bg-slate-800 text-blue-700 dark:text-blue-400 shadow-xs'
                      : 'text-slate-500 dark:text-slate-400'
                  }`}
                >
                  {WEEKLY_REFLECTION_TAG} ({weeklyCount})
                </button>
              </div>
            </div>
          )}

          {filteredEntries.slice(0, 6).map((entry) => {
            const isEditing = editingId === entry.id;
            const displayBody = entry.journalNote || entry.situationNote;
            const entryTags = entry.tags ?? [];

            return (
              <div key={entry.id} className="px-5 py-3.5 space-y-2">
                <div className="flex items-center justify-between gap-3">
                  <div className="flex flex-wrap items-center gap-2 text-xs text-slate-500 dark:text-slate-400 font-mono tabular-nums">
                    <span>{formatEntryTime(entry)}</span>
                    <span aria-hidden="true">·</span>
                    <span className="font-sans">{t(`energy.${entry.energyLevel}`)}</span>
                    {entryTags.map((tag) => (
                      <React.Fragment key={tag}>
                        <span aria-hidden="true">·</span>
                        <span className="text-blue-600 dark:text-blue-400">{tag}</span>
                      </React.Fragment>
                    ))}
                  </div>

                  {!isEditing && (
                    <div className="flex items-center gap-1 shrink-0">
                      <button
                        type="button"
                        onClick={() => startEditing(entry)}
                        title={t('journal.editAria')}
                        aria-label={t('journal.editAria')}
                        className="p-1.5 rounded-md text-slate-400 hover:text-slate-700 dark:hover:text-slate-200 hover:bg-slate-100 dark:hover:bg-slate-800 transition-colors cursor-pointer"
                      >
                        <Pencil className="w-3.5 h-3.5" />
                      </button>
                      <button
                        type="button"
                        onClick={() => void onDeleteLog(entry.id)}
                        title={t('journal.deleteAria')}
                        aria-label={t('journal.deleteAria')}
                        className="p-1.5 rounded-md text-slate-400 hover:text-red-600 dark:hover:text-red-400 hover:bg-slate-100 dark:hover:bg-slate-800 transition-colors cursor-pointer"
                      >
                        <Trash2 className="w-3.5 h-3.5" />
                      </button>
                    </div>
                  )}
                </div>

                {isEditing ? (
                  <div className="space-y-2">
                    <textarea
                      rows={3}
                      maxLength={FIELD_LIMITS.JOURNAL_NOTE_MAX}
                      value={editingText}
                      onChange={(e) => setEditingText(e.target.value)}
                      className="w-full rounded-lg border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-950 px-3 py-2 text-sm text-slate-900 dark:text-slate-100 focus:outline-none focus:ring-2 focus:ring-blue-600"
                    />
                    <div className="flex items-center justify-between gap-2">
                      <div className="flex items-center gap-1 p-0.5 bg-slate-100 dark:bg-slate-950 border border-slate-200 dark:border-slate-800 rounded-lg">
                        {(['low', 'balanced', 'high'] as EnergyLevel[]).map((lvl) => (
                          <button
                            key={lvl}
                            type="button"
                            onClick={() => setEditingEnergy(lvl)}
                            className={`px-2 py-0.5 text-[11px] font-medium rounded cursor-pointer ${
                              editingEnergy === lvl
                                ? 'bg-white dark:bg-slate-800 text-slate-900 dark:text-slate-100'
                                : 'text-slate-500 dark:text-slate-400'
                            }`}
                          >
                            {t(`energy.${lvl}`)}
                          </button>
                        ))}
                      </div>
                      <div className="flex items-center gap-2">
                        <button
                          type="button"
                          onClick={() => setEditingId(null)}
                          className="px-2.5 py-1 text-xs font-medium rounded-md border border-slate-200 dark:border-slate-700 text-slate-600 dark:text-slate-300 cursor-pointer"
                        >
                          {t('app.cancel')}
                        </button>
                        <button
                          type="button"
                          disabled={updating || !editingText.trim()}
                          onClick={() => void handleSaveEdit(entry)}
                          className="px-3 py-1 text-xs font-medium rounded-md bg-slate-900 dark:bg-blue-600 text-white disabled:opacity-50 cursor-pointer"
                        >
                          {updating ? t('app.saving') : t('journal.updateBtn')}
                        </button>
                      </div>
                    </div>
                  </div>
                ) : (
                  <p className="text-sm text-slate-700 dark:text-slate-300 leading-relaxed whitespace-pre-wrap">
                    {displayBody}
                  </p>
                )}
              </div>
            );
          })}
        </div>
      )}
    </div>
  );
}
