import { useMemo, useState } from 'react';
import { Check, Layers, Wand2, X } from 'lucide-react';
import { DailyTask, TimeBlock } from '../types';
import { apiRequest } from '../services/apiClient';
import { formatTime12h, getTaskScheduledTime } from '../utils/alarmUtils';
import { formatMinutes } from '../utils/dateUtils';
import { getTranslatedCategoryLabel, getTranslatedTimeBlockLabel, useI18n } from '../i18n';

interface BatchPlanItem {
  taskId: string;
  suggestedTime: string;
}

interface SuggestedBatch {
  batchName: string;
  contextTag: string;
  recommendedTimeBlock: TimeBlock;
  startTime: string;
  switchingSavingsNote: string;
  items: BatchPlanItem[];
}

interface BatchPlanResponse {
  summary: string;
  batches: SuggestedBatch[];
}

interface AITaskBatchingPanelProps {
  todayDate: string;
  pendingTasks: DailyTask[];
  onRescheduleTask: (task: DailyTask, newDayDate: string, newTimeBlock?: TimeBlock) => Promise<void>;
  onUpdateTaskAlarm: (taskId: string, scheduledTime: string, alarmEnabled: boolean) => Promise<void>;
}

export function AITaskBatchingPanel({
  todayDate,
  pendingTasks,
  onRescheduleTask,
  onUpdateTaskAlarm,
}: AITaskBatchingPanelProps) {
  const { t } = useI18n();
  const [loading, setLoading] = useState(false);
  const [applying, setApplying] = useState(false);
  const [plan, setPlan] = useState<BatchPlanResponse | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [appliedNotice, setAppliedNotice] = useState<string | null>(null);

  const taskMap = useMemo(
    () => new Map(pendingTasks.map((t) => [t.id, t])),
    [pendingTasks]
  );

  const handleAnalyzeBatches = async () => {
    if (pendingTasks.length < 2 || loading) return;
    setLoading(true);
    setError(null);
    setAppliedNotice(null);
    try {
      const data = await apiRequest<BatchPlanResponse>('/api/ai/batch', {
        method: 'POST',
        authMode: 'required',
        bodyJson: {
          todayDate,
          tasks: pendingTasks.map((t) => ({
            id: t.id,
            title: t.title,
            category: t.category,
            estimatedMinutes: t.estimatedMinutes,
            timeBlock: t.timeBlock,
            scheduledTime: getTaskScheduledTime(t),
            aiRationale: t.aiRationale,
          })),
        },
      });
      setPlan(data);
    } catch (err: unknown) {
      setError(err instanceof Error ? err.message : t('batch.errAnalyze'));
    } finally {
      setLoading(false);
    }
  };

  const handleApplyBatchSchedule = async () => {
    if (!plan || applying) return;
    setApplying(true);
    setError(null);
    try {
      for (const batch of plan.batches) {
        for (const item of batch.items) {
          const task = taskMap.get(item.taskId);
          if (!task) continue;
          await onRescheduleTask(task, todayDate, batch.recommendedTimeBlock);
          await onUpdateTaskAlarm(
            task.id,
            item.suggestedTime,
            task.alarmEnabled !== false
          );
        }
      }
      setAppliedNotice(t('batch.appliedNotice'));
    } catch (err: unknown) {
      setError(err instanceof Error ? err.message : t('batch.errApply'));
    } finally {
      setApplying(false);
    }
  };

  return (
    <div className="rounded-xl border border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-900 overflow-hidden">
      <div className="px-5 py-4 flex flex-col sm:flex-row sm:items-center justify-between gap-3">
        <div className="space-y-0.5 min-w-0">
          <div className="flex items-center gap-2">
            <Layers className="w-4 h-4 text-blue-600 dark:text-blue-400 shrink-0" />
            <h3 className="font-display text-sm font-semibold text-slate-900 dark:text-slate-100">
              {t('batch.title')}
            </h3>
          </div>
          <p className="text-xs text-slate-500 dark:text-slate-400">
            {t('batch.subtitle')}
          </p>
        </div>

        <button
          type="button"
          onClick={() => void handleAnalyzeBatches()}
          disabled={loading || pendingTasks.length < 2}
          className="inline-flex items-center gap-1.5 px-3.5 py-2 text-xs font-medium rounded-lg border border-slate-200 dark:border-slate-700 text-slate-700 dark:text-slate-200 hover:bg-slate-50 dark:hover:bg-slate-800 transition-colors cursor-pointer disabled:opacity-50 whitespace-nowrap shrink-0"
        >
          <Wand2 className="w-3.5 h-3.5 text-blue-600 dark:text-blue-400" />
          <span>
            {loading
              ? t('batch.groupingBtn')
              : pendingTasks.length < 2
              ? t('batch.needTwoBtn')
              : plan
              ? t('batch.rebatchBtn')
              : t('batch.suggestBtn')}
          </span>
        </button>
      </div>

      {error && (
        <div className="mx-5 mb-4 rounded-lg border border-red-200 dark:border-red-900/50 bg-red-50 dark:bg-red-950/30 px-3.5 py-2 text-xs text-red-700 dark:text-red-300">
          {error}
        </div>
      )}

      {appliedNotice && (
        <div className="mx-5 mb-4 rounded-lg border border-green-200 dark:border-green-900/50 bg-green-50 dark:bg-green-950/30 px-3.5 py-2 text-xs text-green-700 dark:text-green-300">
          {appliedNotice}
        </div>
      )}

      {plan && (
        <div className="border-t border-slate-200 dark:border-slate-800">
          <div className="px-5 py-3 bg-slate-50/70 dark:bg-slate-950/50 border-b border-slate-200 dark:border-slate-800 flex flex-col sm:flex-row sm:items-center justify-between gap-3">
            <p className="text-xs text-slate-600 dark:text-slate-300 leading-relaxed">
              {plan.summary}
            </p>
            <div className="flex items-center gap-2 shrink-0">
              <button
                type="button"
                onClick={() => void handleApplyBatchSchedule()}
                disabled={applying}
                className="inline-flex items-center gap-1.5 px-3.5 py-1.5 text-xs font-medium rounded-lg bg-slate-900 dark:bg-blue-600 text-white hover:bg-slate-800 dark:hover:bg-blue-500 transition-colors cursor-pointer disabled:opacity-50 whitespace-nowrap"
              >
                <Check className="w-3.5 h-3.5" />
                <span>{applying ? t('batch.applyingBtn') : t('batch.applyBtn')}</span>
              </button>
              <button
                type="button"
                onClick={() => {
                  setPlan(null);
                  setAppliedNotice(null);
                }}
                aria-label={t('batch.closeAria')}
                className="p-1.5 rounded-lg text-slate-400 hover:text-slate-700 dark:hover:text-slate-200 hover:bg-slate-200/60 dark:hover:bg-slate-800 transition-colors cursor-pointer"
              >
                <X className="w-4 h-4" />
              </button>
            </div>
          </div>

          <div className="divide-y divide-slate-200 dark:divide-slate-800">
            {plan.batches.map((batch, idx) => {
              const resolvedTasks = batch.items
                .map((it) => ({
                  suggestedTime: it.suggestedTime,
                  task: taskMap.get(it.taskId),
                }))
                .filter((x): x is { suggestedTime: string; task: DailyTask } => Boolean(x.task));

              const totalMins = resolvedTasks.reduce(
                (sum, x) => sum + x.task.estimatedMinutes,
                0
              );

              return (
                <div key={`${batch.batchName}-${idx}`} className="px-5 py-4 space-y-2.5">
                  <div className="flex flex-wrap items-baseline justify-between gap-2">
                    <div className="flex flex-wrap items-center gap-2">
                      <span className="text-sm font-semibold text-slate-900 dark:text-slate-100">
                        {batch.batchName}
                      </span>
                      <span aria-hidden="true" className="text-slate-300 dark:text-slate-700">
                        ·
                      </span>
                      <span className="text-xs font-medium text-blue-600 dark:text-blue-400">
                        {batch.contextTag}
                      </span>
                    </div>
                    <span className="text-xs font-mono tabular-nums text-slate-500 dark:text-slate-400">
                      {getTranslatedTimeBlockLabel(batch.recommendedTimeBlock, t)} ·{' '}
                      {t('batch.startsAt', { time: formatTime12h(batch.startTime) })} ·{' '}
                      {formatMinutes(totalMins)}
                    </span>
                  </div>

                  <p className="text-xs text-slate-500 dark:text-slate-400">
                    {batch.switchingSavingsNote}
                  </p>

                  <div className="space-y-1.5 pt-1">
                    {resolvedTasks.map(({ task, suggestedTime }) => (
                      <div
                        key={task.id}
                        className="flex items-center justify-between gap-3 text-xs py-1.5 border-t border-slate-100 dark:border-slate-800/70"
                      >
                        <div className="min-w-0 flex-1">
                          <span className="font-medium text-slate-800 dark:text-slate-200 truncate block">
                            {task.title}
                          </span>
                          <span className="text-[11px] text-slate-400 dark:text-slate-500">
                            {getTranslatedCategoryLabel(task.category, t)}
                          </span>
                        </div>
                        <span className="font-mono tabular-nums text-slate-600 dark:text-slate-300 shrink-0">
                          {formatTime12h(suggestedTime)} · {formatMinutes(task.estimatedMinutes)}
                        </span>
                      </div>
                    ))}
                  </div>
                </div>
              );
            })}
          </div>
        </div>
      )}
    </div>
  );
}
