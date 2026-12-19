import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  AlertCircle,
  AlertTriangle,
  CalendarDays,
  CheckCircle2,
  Clock,
  Info,
  Loader2,
  Lock,
  RefreshCw,
  RotateCcw,
  Siren,
  SlidersHorizontal,
} from 'lucide-react';
import {
  addDaysToDateStr,
  DEFAULT_USER_TIMEZONE,
  getCurrentHHMMInTimeZone,
} from '../../../shared/classRoutine';
import { hhmmToMinutes } from '../../../shared/sleepSchedule';
import { useWallClock } from '../../hooks/useWallClock';
import { useI18n, type TranslationKey } from '../../i18n';
import {
  applyDistribution as defaultApplyDistribution,
  DistributionApiError,
  getAICapabilities as defaultGetAICapabilities,
  getDistributionJob as defaultGetDistributionJob,
  getDistributionRevision as defaultGetDistributionRevision,
  listDistributionJobs as defaultListDistributionJobs,
  listDistributionRevisions as defaultListDistributionRevisions,
  previewDistribution as defaultPreviewDistribution,
  rollbackDistributionRevision as defaultRollbackDistributionRevision,
  type AICapabilitiesResponse,
  type DistributionApplyRequest,
  type DistributionApplyResponse,
  type DistributionDraftTask,
  type DistributionHorizon,
  type DistributionJobDetailResponse,
  type DistributionJobListResponse,
  type DistributionJobStatus,
  type DistributionJobSummary,
  type DistributionPlanningActionMode,
  type DistributionPreviewRequest,
  type DistributionPreviewResponse,
  type DistributionRevisionDetailResponse,
  type DistributionRevisionRecord,
  type DistributionRevisionsResponse,
  type DistributionRollbackResponse,
} from '../../services/distributionApi';
import type {
  AIProviderPreferences,
  CalendarBusyBlockInput,
  ClassRoutine,
  ClassScheduleException,
  DailyTask,
  DistributionMode,
  EnergyLevel,
  EnvironmentCategory,
  MonthlyTarget,
  SleepOverride,
  SleepScheduleDay,
  SubcategoryEntity,
  TargetPriority,
  UserProfile,
} from '../../types';
import {
  buildDayTimeline,
  DAY_MINUTES,
  passedMinutesOf,
  previewAsDayWork,
  sumDayMinutes,
} from '../../utils/dayTimeline';
import {
  canApplyDistributionJob,
  classifyPreviewIssues,
  describePreviewError,
  formatClockRange,
  formatDurationCompact,
  groupPreviewDays,
  isCapabilityProviderAvailable,
  isPlanGone,
  requestForSameDays,
  summarizeOverallCapacity,
  toLocalizedDigits,
} from '../../utils/distributionViewHelpers';
import { DayTimeline, DayTotals, DayWorkRow } from '../DayTimeline';
import type { AppliedPlan } from '../../hooks/useCalendarFollowsPlan';
import { DistributionApplyConfirmModal } from './DistributionApplyConfirmModal';
import { DistributionHistoryPanel } from './DistributionHistoryPanel';

export interface DistributionApiBindings {
  previewDistribution: (
    payload: DistributionPreviewRequest,
    signal?: AbortSignal
  ) => Promise<DistributionPreviewResponse>;
  applyDistribution: (
    payload: DistributionApplyRequest,
    signal?: AbortSignal
  ) => Promise<DistributionApplyResponse>;
  listDistributionJobs: (
    limit?: number,
    signal?: AbortSignal
  ) => Promise<DistributionJobListResponse>;
  getDistributionJob: (
    jobId: string,
    signal?: AbortSignal
  ) => Promise<DistributionJobDetailResponse>;
  listDistributionRevisions: (
    limit?: number,
    signal?: AbortSignal
  ) => Promise<DistributionRevisionsResponse>;
  getDistributionRevision: (
    revisionId: string,
    signal?: AbortSignal
  ) => Promise<DistributionRevisionDetailResponse>;
  rollbackDistributionRevision: (
    revisionId: string,
    signal?: AbortSignal
  ) => Promise<DistributionRollbackResponse>;
  getAICapabilities?: (signal?: AbortSignal) => Promise<AICapabilitiesResponse>;
}

const DEFAULT_API_BINDINGS: DistributionApiBindings = {
  previewDistribution: defaultPreviewDistribution,
  applyDistribution: defaultApplyDistribution,
  listDistributionJobs: defaultListDistributionJobs,
  getDistributionJob: defaultGetDistributionJob,
  listDistributionRevisions: defaultListDistributionRevisions,
  getDistributionRevision: defaultGetDistributionRevision,
  rollbackDistributionRevision: defaultRollbackDistributionRevision,
  getAICapabilities: defaultGetAICapabilities,
};

export interface DistributionViewProps {
  todayDate: string;
  monthKey: string;
  targets: MonthlyTarget[];
  /** The saved tasks: what stays as it is shows up on the days of the preview. */
  tasks?: DailyTask[];
  profile: UserProfile | null;
  externalBusyBlocks?: CalendarBusyBlockInput[];
  classRoutines: ClassRoutine[];
  classExceptions: ClassScheduleException[];
  sleepSchedules: SleepScheduleDay[];
  sleepOverrides: SleepOverride[];
  environmentCategories: EnvironmentCategory[];
  subcategories: SubcategoryEntity[];
  aiProviderSettings?: AIProviderPreferences | null;
  api?: DistributionApiBindings;
  initialJob?: DistributionJobSummary | null;
  initialCapabilities?: AICapabilitiesResponse | null;
  onGoToTargets?: () => void;
  onAddEmergency?: () => void;
  calendarFollow?: { isOn: boolean; onChange: (isOn: boolean) => void };
  /** The saved tasks changed: a plan was applied or taken back. */
  onScheduleChanged?: (plan: AppliedPlan) => void;
}

function buildClientKey(prefix: string): string {
  const rand =
    typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function'
      ? crypto.randomUUID().replace(/-/g, '').slice(0, 14)
      : Math.random().toString(36).slice(2, 12);
  return `${prefix}_${Date.now()}_${rand}`;
}

const JOB_STATUS_KEYS: Record<DistributionJobStatus, TranslationKey> = {
  queued: 'dist.statusQueued',
  running: 'dist.statusRunning',
  preview_ready: 'dist.statusPreviewReady',
  applying: 'dist.statusApplying',
  apply_failed: 'dist.statusApplyFailed',
  approved: 'dist.statusApproved',
  rolled_back: 'dist.statusRolledBack',
  failed: 'dist.statusFailed',
};

const PRIORITY_KEYS: Record<TargetPriority, TranslationKey> = {
  critical: 'dist.priorityCritical',
  high: 'dist.priorityHigh',
  medium: 'dist.priorityMedium',
  low: 'dist.priorityLow',
};

const PROVIDER_NAME_KEYS: Record<'gemini' | 'anthropic' | 'openai', TranslationKey> = {
  gemini: 'dist.providerGemini',
  anthropic: 'dist.providerAnthropic',
  openai: 'dist.providerOpenai',
};

const SessionDetails: React.FC<{ task: DistributionDraftTask; targetName: string }> = ({
  task,
  targetName,
}) => {
  const { t, language, formatNumber } = useI18n();
  const details: React.ReactNode[] = [targetName];
  if (task.plannedUnits > 0) details.push(`${formatNumber(task.plannedUnits)} ${task.unitLabel}`);
  if (task.priority) details.push(t(PRIORITY_KEYS[task.priority] ?? 'dist.priorityMedium'));
  if (task.isRegularMust) {
    details.push(
      <span className="font-medium text-blue-700 dark:text-blue-400">{t('dist.regularMust')}</span>
    );
  }
  if (task.flexibility === 'fixed') {
    details.push(
      <span className="inline-flex items-center gap-1 font-medium text-slate-700 dark:text-slate-300">
        <Lock className="w-3 h-3" aria-hidden="true" />
        {t('dist.fixed')}
      </span>
    );
  }
  if (task.partIndex && task.partTotal && task.partTotal > 1) {
    details.push(
      t('dist.partOfTotal', {
        index: formatNumber(task.partIndex),
        total: formatNumber(task.partTotal),
      })
    );
  }
  if (task.shortenedFromMinutes) {
    details.push(
      <span className="font-medium text-amber-700 dark:text-amber-300">
        {t('day.shortened', {
          from: formatDurationCompact(task.shortenedFromMinutes, language),
          to: formatDurationCompact(task.estimatedMinutes, language),
        })}
      </span>
    );
  }

  return (
    <div className="pb-3 space-y-1">
      <div className="-mb-1.5">
        <DayWorkRow
          startTime={task.scheduledTime ?? ''}
          endTime={task.endTime ?? ''}
          title={task.title}
          minutes={task.estimatedMinutes}
          icon={Clock}
        />
      </div>

      <div className="flex flex-wrap items-center gap-x-2 gap-y-0.5 text-xs text-slate-500 dark:text-slate-400 tabular-nums pl-10 pr-4">
        {details.map((detail, idx) => (
          <React.Fragment key={idx}>
            {idx > 0 && <span aria-hidden="true">·</span>}
            <span>{detail}</span>
          </React.Fragment>
        ))}
      </div>

      {(task.scheduleExplanation?.summary || task.aiRationale) && (
        <p className="text-xs text-slate-500 dark:text-slate-400 pl-10 pr-4 leading-relaxed">
          {task.scheduleExplanation?.summary || task.aiRationale}
        </p>
      )}
    </div>
  );
};

export const DistributionView: React.FC<DistributionViewProps> = ({
  todayDate,
  monthKey,
  targets,
  tasks,
  profile: _profile,
  externalBusyBlocks,
  classRoutines,
  classExceptions,
  sleepSchedules,
  sleepOverrides,
  environmentCategories: _environmentCategories,
  subcategories: _subcategories,
  aiProviderSettings,
  api = DEFAULT_API_BINDINGS,
  initialJob = null,
  initialCapabilities = null,
  onGoToTargets,
  onAddEmergency,
  calendarFollow,
  onScheduleChanged,
}) => {
  const { t, language, formatDate, formatNumber } = useI18n();

  // Configuration controls
  const [distributionMode, setDistributionMode] = useState<DistributionMode>('manual');
  const [horizon, setHorizon] = useState<DistributionHorizon>('week');
  const [planningAction, setPlanningAction] = useState<DistributionPlanningActionMode>('plan');
  const [customStartDate, setCustomStartDate] = useState<string>(todayDate);
  const [customEndDate, setCustomEndDate] = useState<string>(() => addDaysToDateStr(todayDate, 6));
  const [energyLevel, setEnergyLevel] = useState<EnergyLevel>('balanced');
  const [unlimitedHorizon, setUnlimitedHorizon] = useState<boolean>(true);
  const [maxHorizonDays, setMaxHorizonDays] = useState<number>(60);
  const [preferredProvider, setPreferredProvider] = useState<'gemini' | 'anthropic' | 'openai'>(
    aiProviderSettings?.selectedProvider === 'openai' ? 'openai' : 'gemini'
  );

  // Server AI provider capabilities state (never silently substitutes unavailable providers)
  const [capabilities, setCapabilities] = useState<AICapabilitiesResponse | null>(
    initialCapabilities
  );
  const [capabilitiesLoading, setCapabilitiesLoading] = useState<boolean>(false);
  const [capabilitiesError, setCapabilitiesError] = useState<boolean>(false);

  // Active Job & Preview state
  const [activeJob, setActiveJob] = useState<DistributionJobSummary | null>(initialJob);
  const [selectedDayDate, setSelectedDayDate] = useState<string>(
    initialJob?.result?.dailyBreakdown[0]?.dayDate ?? todayDate
  );
  const [previewLoading, setPreviewLoading] = useState<boolean>(false);
  const [previewError, setPreviewError] = useState<{
    message: string;
    retryable: boolean;
    isTimeout?: boolean;
  } | null>(null);
  const previewAbortRef = useRef<AbortController | null>(null);
  const previewSeqRef = useRef<number>(0);
  const lastPreviewRequestRef = useRef<DistributionPreviewRequest | null>(null);

  // Apply workflow state (prevents duplicate Apply actions)
  const [applyModalOpen, setApplyModalOpen] = useState<boolean>(false);
  const [applySubmitting, setApplySubmitting] = useState<boolean>(false);
  const [rollbackOnFailurePref, setRollbackOnFailurePref] = useState<boolean>(true);
  const [applyError, setApplyError] = useState<{
    message: string;
    retryable: boolean;
    rolledBack?: boolean;
    storageLossDetected?: boolean;
  } | null>(null);
  const [applyBanner, setApplyBanner] = useState<string | null>(null);
  const [planRemade, setPlanRemade] = useState(false);
  const applyInFlightRef = useRef<boolean>(false);
  const applyIdempotencyKeyRef = useRef<string | null>(null);

  // History & Rollback state (collapsed by default)
  const [historyExpanded, setHistoryExpanded] = useState<boolean>(false);
  const [revisions, setRevisions] = useState<DistributionRevisionRecord[]>([]);
  const [revisionsLoading, setRevisionsLoading] = useState<boolean>(false);
  const [revisionsError, setRevisionsError] = useState<string | null>(null);
  const [selectedRevisionDetail, setSelectedRevisionDetail] =
    useState<DistributionRevisionDetailResponse | null>(null);
  const [detailLoading, setDetailLoading] = useState<boolean>(false);
  const [detailError, setDetailError] = useState<string | null>(null);
  const [rollingBackRevisionId, setRollingBackRevisionId] = useState<string | null>(null);
  const [rollbackError, setRollbackError] = useState<string | null>(null);
  const [rollbackBanner, setRollbackBanner] = useState<string | null>(null);

  // Load AI capabilities from /api/ai/capabilities
  useEffect(() => {
    if (initialCapabilities) return;
    const fetchCaps =
      api.getAICapabilities ??
      (api === DEFAULT_API_BINDINGS ? defaultGetAICapabilities : undefined);
    if (!fetchCaps) return;

    const controller = new AbortController();
    let mounted = true;
    setCapabilitiesLoading(true);
    setCapabilitiesError(false);

    void fetchCaps(controller.signal)
      .then((res) => {
        if (!mounted || controller.signal.aborted) return;
        setCapabilities(res);
      })
      .catch(() => {
        if (!mounted || controller.signal.aborted) return;
        setCapabilitiesError(true);
      })
      .finally(() => {
        if (mounted && !controller.signal.aborted) {
          setCapabilitiesLoading(false);
        }
      });

    return () => {
      mounted = false;
      controller.abort();
    };
  }, [api, initialCapabilities]);

  const selectedProviderCapability = useMemo(
    () => isCapabilityProviderAvailable(capabilities, preferredProvider),
    [capabilities, preferredProvider]
  );

  const isSelectedAiProviderUnavailable =
    distributionMode === 'ai' &&
    Boolean(capabilities) &&
    (!selectedProviderCapability.available || !capabilities?.anyConfigured);

  const loadRevisions = useCallback(async () => {
    setRevisionsLoading(true);
    setRevisionsError(null);
    try {
      const res = await api.listDistributionRevisions(30);
      setRevisions(res.revisions ?? []);
    } catch (err) {
      setRevisionsError(err instanceof Error ? err.message : t('dist.historyLoadErr'));
    } finally {
      setRevisionsLoading(false);
    }
  }, [api, t]);

  const refreshPersistedJob = useCallback(
    async (jobId: string) => {
      try {
        const res = await api.getDistributionJob(jobId);
        if (res.job) {
          setActiveJob(res.job);
        }
      } catch (err) {
        if (err instanceof DistributionApiError && err.storageLossDetected) {
          setPreviewError({
            message: err.message,
            retryable: false,
          });
        }
      }
    },
    [api]
  );

  // Hydrate latest job from persisted store on mount (without replacing initialJob if passed in tests)
  useEffect(() => {
    if (initialJob) return;
    let cancelled = false;
    void api
      .listDistributionJobs(5)
      .then((res) => {
        if (cancelled) return;
        const latest = res.jobs?.[0];
        if (latest) {
          setActiveJob(latest);
          const firstDay = latest.result?.dailyBreakdown?.[0]?.dayDate;
          if (firstDay) setSelectedDayDate(firstDay);
        }
      })
      .catch(() => {
        // Non-blocking boot hydration; user can still generate a fresh preview
      });
    return () => {
      cancelled = true;
    };
  }, [api, initialJob]);

  useEffect(() => {
    return () => {
      previewSeqRef.current += 1;
      previewAbortRef.current?.abort();
    };
  }, []);

  const buildPreviewPayload = useCallback(
    (forceRefresh = true): DistributionPreviewRequest => ({
      horizon,
      mode: planningAction,
      distributionMode,
      todayDate,
      monthKey,
      ...(horizon === 'custom'
        ? {
            customStartDate: customStartDate || todayDate,
            customEndDate: customEndDate || customStartDate || todayDate,
          }
        : {}),
      timeZone: DEFAULT_USER_TIMEZONE,
      energyLevel,
      loadFromFirestore: true,
      unlimitedHorizon,
      maxHorizonDays: unlimitedHorizon ? maxHorizonDays : undefined,
      ...(distributionMode === 'ai'
        ? {
            preferredProvider,
            preferredModel:
              preferredProvider === aiProviderSettings?.selectedProvider
                ? aiProviderSettings?.primaryModel
                : undefined,
          }
        : {}),
      idempotencyKey: buildClientKey('prev'),
      forceRefresh,
    }),
    [
      horizon,
      planningAction,
      distributionMode,
      todayDate,
      monthKey,
      customStartDate,
      customEndDate,
      energyLevel,
      unlimitedHorizon,
      maxHorizonDays,
      preferredProvider,
      aiProviderSettings,
    ]
  );

  const cancelPreview = useCallback(() => {
    previewSeqRef.current += 1;
    const controller = previewAbortRef.current;
    previewAbortRef.current = null;
    controller?.abort(new Error('cancelled'));
    setPreviewLoading(false);
    setPreviewError(null);
  }, []);

  /** Resolves to true once the new plan is on the screen. */
  const runPreview = useCallback(
    async (overridePayload?: DistributionPreviewRequest): Promise<boolean> => {
      if (!overridePayload && isSelectedAiProviderUnavailable) {
        return false;
      }

      const seq = ++previewSeqRef.current;
      previewAbortRef.current?.abort(new Error('superseded'));
      const controller = new AbortController();
      previewAbortRef.current = controller;

      const payload = overridePayload ?? buildPreviewPayload(true);
      lastPreviewRequestRef.current = payload;

      setPreviewLoading(true);
      setPreviewError(null);
      setApplyError(null);
      setApplyBanner(null);
      setPlanRemade(false);
      setRollbackBanner(null);

      try {
        const res = await api.previewDistribution(payload, controller.signal);
        if (seq !== previewSeqRef.current || controller.signal.aborted) {
          return false;
        }
        setActiveJob(res.job);
        applyIdempotencyKeyRef.current = buildClientKey(`apply_${res.jobId}`);
        const firstDay = res.result.dailyBreakdown[0]?.dayDate ?? todayDate;
        setSelectedDayDate(firstDay);
        return true;
      } catch (err) {
        if (seq !== previewSeqRef.current || controller.signal.aborted) {
          return false;
        }
        if (err instanceof DistributionApiError && err.isCancelled) {
          return false;
        }
        const apiErr = err instanceof DistributionApiError ? err : null;
        setPreviewError({
          message: describePreviewError(err, t),
          retryable: apiErr ? apiErr.retryable : true,
          isTimeout: apiErr?.isTimeout,
        });
        return false;
      } finally {
        if (seq === previewSeqRef.current) {
          if (previewAbortRef.current === controller) {
            previewAbortRef.current = null;
          }
          setPreviewLoading(false);
        }
      }
    },
    [api, buildPreviewPayload, isSelectedAiProviderUnavailable, t, todayDate]
  );

  const handleConfirmApply = useCallback(
    async ({
      revisionTag,
      rollbackOnFailure,
    }: {
      revisionTag?: string;
      rollbackOnFailure?: boolean;
    }) => {
      if (!activeJob || applyInFlightRef.current) return;
      applyInFlightRef.current = true;
      setApplySubmitting(true);
      setApplyError(null);
      setApplyBanner(null);
      setPlanRemade(false);
      setRollbackError(null);

      const effectiveRollbackOnFailure = rollbackOnFailure ?? rollbackOnFailurePref;
      if (rollbackOnFailure !== undefined) {
        setRollbackOnFailurePref(rollbackOnFailure);
      }

      const idempotencyKey =
        applyIdempotencyKeyRef.current ?? buildClientKey(`apply_${activeJob.jobId}`);
      applyIdempotencyKeyRef.current = idempotencyKey;

      try {
        const res = await api.applyDistribution({
          jobId: activeJob.jobId,
          idempotencyKey,
          revisionTag,
          rollbackOnFailure: effectiveRollbackOnFailure,
        });

        // Never show success before API confirms ok: true, then refresh persisted state
        if (res.job) {
          setActiveJob(res.job);
        }
        onScheduleChanged?.({
          createdTaskIds: res.createdTaskIds,
          replacedTaskIds: activeJob.result?.replacedTaskIds ?? [],
        });
        await Promise.all([
          refreshPersistedJob(activeJob.jobId),
          loadRevisions(),
        ]);
        setApplyModalOpen(false);
        setApplyBanner(
          res.alreadyApplied
            ? t('dist.applySuccessAlready', {
                revisionId: res.revisionId,
                sessions: formatNumber(res.createdTaskIds.length),
              })
            : t('dist.applySuccessNew', {
                sessions: formatNumber(res.createdTaskIds.length),
                preserved: formatNumber(res.preservedProtectedTaskCount),
              })
        );
      } catch (err) {
        if (isPlanGone(err)) {
          // Its times may be over by now, so the user sees the new plan before it is saved.
          setApplyModalOpen(false);
          const isRemade = await runPreview({
            ...(lastPreviewRequestRef.current ?? {
              ...buildPreviewPayload(),
              ...requestForSameDays(activeJob, todayDate),
            }),
            todayDate,
            idempotencyKey: buildClientKey('prev'),
            forceRefresh: true,
          });
          setPlanRemade(isRemade);
          return;
        }
        const apiErr = err instanceof DistributionApiError ? err : null;
        if (apiErr?.job) {
          setActiveJob(apiErr.job);
        }
        setApplyError({
          message: err instanceof Error ? err.message : t('dist.applyFailedMsg'),
          retryable: Boolean(apiErr?.retryable),
          rolledBack: apiErr?.rolledBack,
          storageLossDetected: apiErr?.storageLossDetected,
        });
      } finally {
        applyInFlightRef.current = false;
        setApplySubmitting(false);
      }
    },
    [
      activeJob,
      api,
      buildPreviewPayload,
      formatNumber,
      loadRevisions,
      onScheduleChanged,
      refreshPersistedJob,
      rollbackOnFailurePref,
      runPreview,
      t,
      todayDate,
    ]
  );

  const handleSelectRevision = useCallback(
    async (revisionId: string) => {
      setDetailLoading(true);
      setDetailError(null);
      try {
        const detail = await api.getDistributionRevision(revisionId);
        setSelectedRevisionDetail(detail);
      } catch (err) {
        setDetailError(err instanceof Error ? err.message : t('dist.historyDetailErr'));
      } finally {
        setDetailLoading(false);
      }
    },
    [api, t]
  );

  const handleRollbackRevision = useCallback(
    async (revisionId: string) => {
      if (rollingBackRevisionId) return;
      setRollingBackRevisionId(revisionId);
      setRollbackError(null);
      setRollbackBanner(null);
      setApplyBanner(null);

      try {
        const res = await api.rollbackDistributionRevision(revisionId);
        onScheduleChanged?.({
          createdTaskIds: res.restoredTaskIds,
          replacedTaskIds: res.deletedStagedTaskIds,
        });
        if (res.job && activeJob?.jobId === res.job.jobId) {
          setActiveJob(res.job);
        } else if (activeJob?.revisionId === revisionId) {
          await refreshPersistedJob(activeJob.jobId);
        }
        setApplyError(null);
        setApplyModalOpen(false);
        await Promise.all([
          loadRevisions(),
          selectedRevisionDetail?.revision.id === revisionId
            ? handleSelectRevision(revisionId)
            : Promise.resolve(),
        ]);
        setRollbackBanner(
          res.alreadyRolledBack
            ? t('dist.rollbackSuccessAlready', { revisionId })
            : t('dist.rollbackSuccessNew', {
                deleted: formatNumber(res.deletedStagedTaskIds.length),
                restored: formatNumber(res.restoredTaskIds.length),
              })
        );
      } catch (err) {
        setRollbackError(err instanceof Error ? err.message : t('dist.rollbackFailedMsg'));
      } finally {
        setRollingBackRevisionId(null);
      }
    },
    [
      activeJob,
      api,
      formatNumber,
      handleSelectRevision,
      loadRevisions,
      onScheduleChanged,
      refreshPersistedJob,
      rollingBackRevisionId,
      selectedRevisionDetail,
      t,
    ]
  );

  const result = activeJob?.result ?? null;
  const capacityOverview = useMemo(
    () => (result ? summarizeOverallCapacity(result) : null),
    [result]
  );
  const dayGroups = useMemo(() => (result ? groupPreviewDays(result) : []), [result]);
  const issues = useMemo(() => (result ? classifyPreviewIssues(result) : null), [result]);
  const applyEligibility = useMemo(
    () =>
      canApplyDistributionJob(activeJob, {
        isSubmittingApply: applySubmitting,
        isPreviewLoading: previewLoading,
      }),
    [activeJob, applySubmitting, previewLoading]
  );

  const applyDisabledReason = applyEligibility.reasonKey
    ? t(applyEligibility.reasonKey)
    : applyEligibility.reason;

  const activeDayGroup = useMemo(() => {
    if (dayGroups.length === 0) return null;
    return dayGroups.find((g) => g.dayDate === selectedDayDate) ?? dayGroups[0];
  }, [dayGroups, selectedDayDate]);

  const nowMin = hhmmToMinutes(getCurrentHHMMInTimeZone(DEFAULT_USER_TIMEZONE, useWallClock()));
  const timelineByDay = useMemo(() => {
    const routine = {
      classRoutines,
      classExceptions,
      sleepSchedules,
      sleepOverrides,
      externalBusyBlocks: externalBusyBlocks ?? [],
    };
    return new Map(
      (result ? dayGroups : []).map(({ dayDate }) => [
        dayDate,
        buildDayTimeline({
          dayDate,
          routine,
          work: previewAsDayWork({
            dayDate,
            result: result!,
            tasks: tasks ?? [],
            createdTaskIds: activeJob?.applyProgress?.stagedTaskIds,
          }),
          passedMin: passedMinutesOf(dayDate, todayDate, nowMin),
        }),
      ])
    );
  }, [
    activeJob,
    classExceptions,
    classRoutines,
    dayGroups,
    externalBusyBlocks,
    nowMin,
    result,
    sleepOverrides,
    sleepSchedules,
    tasks,
    todayDate,
  ]);
  const activeDayTimeline = activeDayGroup ? timelineByDay.get(activeDayGroup.dayDate) : undefined;
  const allDays = useMemo(
    () => sumDayMinutes([...timelineByDay.values()].map((timeline) => timeline.minutes)),
    [timelineByDay]
  );

  const activeTargetsCount = useMemo(
    () => targets.filter((tgt) => !tgt.paused && tgt.completedUnits < tgt.totalUnits).length,
    [targets]
  );

  const targetTitleMap = useMemo(() => {
    const map = new Map<string, string>();
    for (const tgt of targets) {
      map.set(tgt.id, tgt.title);
    }
    return map;
  }, [targets]);

  const activeJobStatusLabel = activeJob
    ? t(JOB_STATUS_KEYS[activeJob.status] ?? 'dist.statusPreviewReady')
    : '';

  return (
    <div className="space-y-6" data-testid="distribution-view">
      {/* Page Header & Configuration Bar */}
      <section className="rounded-xl border border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-900 p-4 sm:p-6 space-y-5">
        <div className="flex flex-col lg:flex-row lg:items-start lg:justify-between gap-4">
          <div className="space-y-1 max-w-2xl">
            <h1 className="font-display text-xl sm:text-2xl font-bold tracking-tight text-slate-900 dark:text-slate-100">
              {t('dist.pageTitle')}
            </h1>
            <p className="text-sm text-slate-600 dark:text-slate-300 leading-relaxed">
              {t('dist.pageDesc')}
            </p>
          </div>

          <div className="flex flex-wrap items-center gap-2.5 shrink-0">
            {onAddEmergency && (
              <button
                type="button"
                onClick={onAddEmergency}
                className="min-h-[44px] inline-flex items-center gap-2 px-4 py-2 rounded-lg border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-950 text-slate-900 dark:text-slate-100 text-xs font-medium hover:bg-slate-50 dark:hover:bg-slate-800 cursor-pointer whitespace-nowrap focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-blue-600"
              >
                <Siren className="w-4 h-4 text-red-600 dark:text-red-400" aria-hidden="true" />
                <span>{t('emergency.button')}</span>
              </button>
            )}
            <button
              type="button"
              disabled={previewLoading || isSelectedAiProviderUnavailable}
              onClick={() => void runPreview()}
              className="min-h-[44px] inline-flex items-center gap-2 px-4 py-2 rounded-lg bg-slate-900 dark:bg-blue-600 text-white text-xs font-medium hover:bg-slate-800 dark:hover:bg-blue-500 disabled:opacity-50 disabled:cursor-not-allowed cursor-pointer whitespace-nowrap focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-blue-600"
            >
              {previewLoading ? (
                <>
                  <Loader2 className="w-4 h-4 animate-spin" aria-hidden="true" />
                  <span>{t('dist.generatingPreview')}</span>
                </>
              ) : (
                <>
                  <SlidersHorizontal className="w-4 h-4" aria-hidden="true" />
                  <span>{t('dist.generatePreview')}</span>
                </>
              )}
            </button>

            <button
              type="button"
              disabled={!applyEligibility.allowed}
              title={applyDisabledReason}
              onClick={() => {
                setApplyError(null);
                setApplyModalOpen(true);
              }}
              className="min-h-[44px] inline-flex items-center gap-2 px-4 py-2 rounded-lg border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-950 text-slate-900 dark:text-slate-100 text-xs font-medium hover:bg-slate-50 dark:hover:bg-slate-800 disabled:opacity-45 disabled:cursor-not-allowed cursor-pointer whitespace-nowrap focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-blue-600"
            >
              <CheckCircle2 className="w-4 h-4 text-emerald-600 dark:text-emerald-400" aria-hidden="true" />
              <span>
                {activeJob?.status === 'approved' ? t('dist.applied') : t('dist.applySchedule')}
              </span>
            </button>
          </div>
        </div>

        {/* Mode, Date Range & Planning Controls */}
        <div className="grid grid-cols-1 md:grid-cols-2 xl:grid-cols-4 gap-4 pt-4 border-t border-slate-200 dark:border-slate-800">
          {/* Distribution Mode */}
          <div className="space-y-1.5">
            <span className="block text-xs font-medium text-slate-700 dark:text-slate-300">
              {t('dist.modeLabel')}
            </span>
            <div
              role="group"
              aria-label={t('dist.modeLabel')}
              className="grid grid-cols-2 gap-1 p-1 rounded-lg bg-slate-100 dark:bg-slate-950 border border-slate-200 dark:border-slate-800"
            >
              <button
                type="button"
                aria-pressed={distributionMode === 'manual'}
                onClick={() => setDistributionMode('manual')}
                className={`min-h-[36px] px-3 py-1.5 rounded-md text-xs font-medium transition-colors cursor-pointer whitespace-nowrap ${
                  distributionMode === 'manual'
                    ? 'bg-white dark:bg-slate-800 text-slate-900 dark:text-slate-100 shadow-xs'
                    : 'text-slate-600 dark:text-slate-400 hover:text-slate-900 dark:hover:text-slate-100'
                }`}
              >
                {t('dist.modeManual')}
              </button>
              <button
                type="button"
                aria-pressed={distributionMode === 'ai'}
                onClick={() => setDistributionMode('ai')}
                className={`min-h-[36px] px-3 py-1.5 rounded-md text-xs font-medium transition-colors cursor-pointer whitespace-nowrap ${
                  distributionMode === 'ai'
                    ? 'bg-white dark:bg-slate-800 text-slate-900 dark:text-slate-100 shadow-xs'
                    : 'text-slate-600 dark:text-slate-400 hover:text-slate-900 dark:hover:text-slate-100'
                }`}
              >
                {t('dist.modeAi')}
              </button>
            </div>
          </div>

          {/* Date Range / Horizon */}
          <div className="space-y-1.5">
            <span className="block text-xs font-medium text-slate-700 dark:text-slate-300">
              {t('dist.horizonLabel')}
            </span>
            <div
              role="group"
              aria-label={t('dist.horizonAria')}
              className="grid grid-cols-4 gap-1 p-1 rounded-lg bg-slate-100 dark:bg-slate-950 border border-slate-200 dark:border-slate-800"
            >
              {(
                [
                  { id: 'today', label: t('dist.horizonToday') },
                  { id: 'week', label: t('dist.horizonWeek') },
                  { id: 'month', label: t('dist.horizonMonth') },
                  { id: 'custom', label: t('dist.horizonCustom') },
                ] as const
              ).map((opt) => (
                <button
                  key={opt.id}
                  type="button"
                  aria-pressed={horizon === opt.id}
                  onClick={() => setHorizon(opt.id)}
                  className={`min-h-[36px] px-2 py-1.5 rounded-md text-xs font-medium transition-colors cursor-pointer whitespace-nowrap ${
                    horizon === opt.id
                      ? 'bg-white dark:bg-slate-800 text-slate-900 dark:text-slate-100 shadow-xs'
                      : 'text-slate-600 dark:text-slate-400 hover:text-slate-900 dark:hover:text-slate-100'
                  }`}
                >
                  {opt.label}
                </button>
              ))}
            </div>
          </div>

          {/* Action Mode & Energy */}
          <div className="grid grid-cols-2 gap-2.5">
            <div className="space-y-1.5">
              <label
                htmlFor="dist-planning-action"
                className="block text-xs font-medium text-slate-700 dark:text-slate-300"
              >
                {t('dist.strategyLabel')}
              </label>
              <select
                id="dist-planning-action"
                value={planningAction}
                onChange={(e) =>
                  setPlanningAction(e.target.value === 'rebalance' ? 'rebalance' : 'plan')
                }
                className="w-full min-h-[44px] rounded-lg border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-950 px-3 py-2 text-xs font-medium text-slate-800 dark:text-slate-100 focus:outline-none focus:ring-2 focus:ring-blue-600"
              >
                <option value="plan">{t('dist.strategyPlan')}</option>
                <option value="rebalance">{t('dist.strategyRebalance')}</option>
              </select>
            </div>

            <div className="space-y-1.5">
              <label
                htmlFor="dist-energy-level"
                className="block text-xs font-medium text-slate-700 dark:text-slate-300"
              >
                {t('dist.energyLabel')}
              </label>
              <select
                id="dist-energy-level"
                value={energyLevel}
                onChange={(e) => {
                  const val = e.target.value;
                  setEnergyLevel(val === 'low' || val === 'high' ? val : 'balanced');
                }}
                className="w-full min-h-[44px] rounded-lg border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-950 px-3 py-2 text-xs font-medium text-slate-800 dark:text-slate-100 focus:outline-none focus:ring-2 focus:ring-blue-600"
              >
                <option value="balanced">{t('dist.energyBalanced')}</option>
                <option value="high">{t('dist.energyHigh')}</option>
                <option value="low">{t('dist.energyLow')}</option>
              </select>
            </div>
          </div>

          {/* Horizon Extension & AI Provider */}
          <div className="space-y-1.5">
            {distributionMode === 'ai' ? (
              <>
                <label
                  htmlFor="dist-ai-provider"
                  className="block text-xs font-medium text-slate-700 dark:text-slate-300"
                >
                  {t('dist.aiProviderLabel')}
                </label>
                <select
                  id="dist-ai-provider"
                  value={preferredProvider}
                  onChange={(e) => {
                    const val = e.target.value;
                    setPreferredProvider(
                      val === 'anthropic' || val === 'openai' ? val : 'gemini'
                    );
                  }}
                  className="w-full min-h-[44px] rounded-lg border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-950 px-3 py-2 text-xs font-medium text-slate-800 dark:text-slate-100 focus:outline-none focus:ring-2 focus:ring-blue-600"
                >
                  {(['gemini', 'anthropic', 'openai'] as const).map((prov) => {
                    const cap = isCapabilityProviderAvailable(capabilities, prov);
                    const label = t(PROVIDER_NAME_KEYS[prov]);
                    const unavailableSuffix =
                      cap.known && !cap.available ? ` (${t('dist.providerUnavailableTag')})` : '';
                    return (
                      <option
                        key={prov}
                        value={prov}
                        disabled={cap.known && !cap.available}
                      >
                        {`${label}${unavailableSuffix}`}
                      </option>
                    );
                  })}
                </select>
                {capabilitiesLoading && (
                  <p className="text-[11px] text-slate-500 dark:text-slate-400">
                    {t('dist.providerChecking')}
                  </p>
                )}
              </>
            ) : (
              <>
                <span className="block text-xs font-medium text-slate-700 dark:text-slate-300">
                  {t('dist.carryForwardLabel')}
                </span>
                <div className="min-h-[44px] flex items-center justify-between gap-2 rounded-lg border border-slate-200 dark:border-slate-700 bg-slate-50 dark:bg-slate-950 px-3 py-2">
                  <label className="flex items-center gap-2 text-xs text-slate-700 dark:text-slate-200 cursor-pointer">
                    <input
                      type="checkbox"
                      checked={unlimitedHorizon}
                      onChange={(e) => setUnlimitedHorizon(e.target.checked)}
                      className="rounded border-slate-300 text-blue-600 focus:ring-blue-600"
                    />
                    <span>{t('dist.autoExtend')}</span>
                  </label>
                  {unlimitedHorizon && (
                    <input
                      type="number"
                      min={7}
                      max={365}
                      aria-label={t('dist.maxHorizonAria')}
                      value={maxHorizonDays}
                      onChange={(e) =>
                        setMaxHorizonDays(
                          Math.min(365, Math.max(7, Number(e.target.value) || 60))
                        )
                      }
                      className="w-16 rounded border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-900 px-2 py-1 text-right font-mono text-xs tabular-nums text-slate-800 dark:text-slate-100"
                    />
                  )}
                </div>
              </>
            )}
          </div>
        </div>

        {/* AI Provider Capability Notice (never silently switches away from user's AI mode or provider) */}
        {distributionMode === 'ai' && isSelectedAiProviderUnavailable && (
          <div
            role="status"
            data-testid="ai-provider-unavailable-notice"
            className="rounded-lg border border-amber-200 dark:border-amber-900/60 bg-amber-50/80 dark:bg-amber-950/30 px-3.5 py-2.5 text-xs text-amber-900 dark:text-amber-200 flex items-start gap-2.5"
          >
            <AlertTriangle
              className="w-4 h-4 text-amber-600 dark:text-amber-400 shrink-0 mt-0.5"
              aria-hidden="true"
            />
            <div className="space-y-0.5">
              <p className="font-semibold">{t('dist.providerUnavailableTitle')}</p>
              <p>
                {!capabilities?.anyConfigured
                  ? t('dist.providerNoneConfigured')
                  : t('dist.providerDisabledReason', {
                      provider: t(PROVIDER_NAME_KEYS[preferredProvider]),
                    })}
              </p>
              {selectedProviderCapability.reason && (
                <p className="text-[11px] text-amber-800/90 dark:text-amber-300/90">
                  {selectedProviderCapability.reason}
                </p>
              )}
            </div>
          </div>
        )}

        {distributionMode === 'ai' && capabilitiesError && !capabilities && (
          <div
            role="status"
            className="rounded-lg border border-slate-200 dark:border-slate-700 bg-slate-50 dark:bg-slate-950 px-3.5 py-2.5 text-xs text-slate-600 dark:text-slate-300"
          >
            {t('dist.providerCapError')}
          </div>
        )}

        {/* Custom Date Range Pickers */}
        {horizon === 'custom' && (
          <div className="grid grid-cols-1 sm:grid-cols-2 gap-3 pt-2">
            <div>
              <label
                htmlFor="dist-custom-start"
                className="block text-xs font-medium text-slate-600 dark:text-slate-300 mb-1"
              >
                {t('dist.startDate')}
              </label>
              <input
                id="dist-custom-start"
                type="date"
                value={customStartDate}
                onChange={(e) => {
                  const nextStart = e.target.value;
                  setCustomStartDate(nextStart);
                  if (customEndDate && nextStart > customEndDate) {
                    setCustomEndDate(nextStart);
                  }
                }}
                className="w-full min-h-[44px] rounded-lg border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-950 px-3 py-2 font-mono text-xs text-slate-900 dark:text-slate-100"
              />
            </div>
            <div>
              <label
                htmlFor="dist-custom-end"
                className="block text-xs font-medium text-slate-600 dark:text-slate-300 mb-1"
              >
                {t('dist.endDate')}
              </label>
              <input
                id="dist-custom-end"
                type="date"
                min={customStartDate}
                value={customEndDate}
                onChange={(e) => setCustomEndDate(e.target.value)}
                className="w-full min-h-[44px] rounded-lg border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-950 px-3 py-2 font-mono text-xs text-slate-900 dark:text-slate-100"
              />
            </div>
          </div>
        )}
      </section>

      {/* Job Progress, API Confirmation, Timeout & Retry Feedback */}
      {previewLoading && (
        <div
          role="status"
          aria-live="polite"
          className="rounded-xl border border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-900 p-4 sm:p-5 flex flex-col sm:flex-row sm:items-center justify-between gap-3"
        >
          <div className="flex items-center gap-3">
            <Loader2 className="w-4 h-4 animate-spin text-blue-600 dark:text-blue-400 shrink-0" aria-hidden="true" />
            <div className="space-y-0.5">
              <p className="text-sm font-medium text-slate-900 dark:text-slate-100">
                {t(distributionMode === 'ai' ? 'dist.runningAi' : 'dist.runningManual')}
              </p>
              <p className="text-xs text-slate-500 dark:text-slate-400">
                {t('dist.runningDetail')}
              </p>
            </div>
          </div>
          <button
            type="button"
            onClick={cancelPreview}
            className="min-h-[36px] px-3 py-1.5 rounded-lg border border-slate-200 dark:border-slate-700 text-xs font-medium text-slate-700 dark:text-slate-200 hover:bg-slate-50 dark:hover:bg-slate-800 cursor-pointer self-start sm:self-auto whitespace-nowrap"
          >
            {t('dist.cancel')}
          </button>
        </div>
      )}

      {previewError && (
        <div
          role="alert"
          className="rounded-xl border border-red-200 dark:border-red-900/60 bg-red-50 dark:bg-red-950/30 p-4 flex flex-col sm:flex-row sm:items-center justify-between gap-3"
        >
          <div className="flex items-start gap-2.5">
            <AlertCircle className="w-4 h-4 text-red-600 dark:text-red-400 shrink-0 mt-0.5" aria-hidden="true" />
            <div className="space-y-0.5 text-xs text-red-800 dark:text-red-200">
              <p className="font-semibold">
                {previewError.isTimeout
                  ? t('dist.previewTimedOutTitle')
                  : t('dist.previewFailedTitle')}
              </p>
              <p>{previewError.message}</p>
            </div>
          </div>
          {previewError.retryable && (
            <button
              type="button"
              onClick={() => void runPreview(lastPreviewRequestRef.current ?? undefined)}
              className="min-h-[38px] inline-flex items-center gap-1.5 px-3.5 py-1.5 rounded-lg bg-red-700 text-white text-xs font-medium hover:bg-red-800 cursor-pointer whitespace-nowrap shrink-0"
            >
              <RefreshCw className="w-3.5 h-3.5" aria-hidden="true" />
              <span>{t('dist.retryPreview')}</span>
            </button>
          )}
        </div>
      )}

      {applyError && !applyModalOpen && activeJob?.status !== 'apply_failed' && (
        <div
          role="alert"
          className="rounded-xl border border-red-200 dark:border-red-900/60 bg-red-50 dark:bg-red-950/30 p-4 flex flex-col sm:flex-row sm:items-center justify-between gap-3"
        >
          <div className="flex items-start gap-2.5 text-xs text-red-800 dark:text-red-200">
            <AlertCircle className="w-4 h-4 text-red-600 dark:text-red-400 shrink-0 mt-0.5" aria-hidden="true" />
            <div className="space-y-0.5">
              <p className="font-semibold">{t('dist.applyDidNotComplete')}</p>
              <p>{applyError.message}</p>
              {applyError.rolledBack && (
                <p className="font-medium">{t('dist.autoRolledBackNote')}</p>
              )}
            </div>
          </div>
          {applyError.retryable && applyEligibility.allowed && activeJob && (
            <button
              type="button"
              disabled={applySubmitting}
              onClick={() => void handleConfirmApply({ rollbackOnFailure: rollbackOnFailurePref })}
              className="min-h-[38px] inline-flex items-center gap-1.5 px-3.5 py-1.5 rounded-lg bg-red-700 text-white text-xs font-medium hover:bg-red-800 disabled:opacity-50 cursor-pointer whitespace-nowrap shrink-0"
            >
              <RefreshCw className="w-3.5 h-3.5" aria-hidden="true" />
              <span>{t('dist.retryApply')}</span>
            </button>
          )}
        </div>
      )}

      {planRemade && (
        <div
          role="status"
          className="rounded-xl border border-blue-200 dark:border-blue-900/60 bg-blue-50 dark:bg-blue-950/30 px-4 py-3 text-xs sm:text-sm text-blue-900 dark:text-blue-200 flex items-center gap-2.5"
        >
          <Info className="w-4 h-4 text-blue-600 dark:text-blue-400 shrink-0" aria-hidden="true" />
          <span>{t('dist.planRemade')}</span>
        </div>
      )}

      {applyBanner && (
        <div
          role="status"
          className="rounded-xl border border-emerald-200 dark:border-emerald-900/60 bg-emerald-50 dark:bg-emerald-950/30 px-4 py-3 text-xs sm:text-sm text-emerald-900 dark:text-emerald-200 flex items-center gap-2.5"
        >
          <CheckCircle2 className="w-4 h-4 text-emerald-600 dark:text-emerald-400 shrink-0" aria-hidden="true" />
          <span>{applyBanner}</span>
        </div>
      )}

      {rollbackBanner && (
        <div
          role="status"
          className="rounded-xl border border-blue-200 dark:border-blue-900/60 bg-blue-50 dark:bg-blue-950/30 px-4 py-3 text-xs sm:text-sm text-blue-900 dark:text-blue-200 flex items-center gap-2.5"
        >
          <Info className="w-4 h-4 text-blue-600 dark:text-blue-400 shrink-0" aria-hidden="true" />
          <span>{rollbackBanner}</span>
        </div>
      )}

      {activeJob?.applyProgress &&
        (activeJob.status === 'applying' || activeJob.status === 'apply_failed') &&
        (() => {
          const stagedCount =
            activeJob.applyProgress.stagedTaskCount ??
            activeJob.applyProgress.stagedTaskIds?.length ??
            0;
          const retiredCount = activeJob.applyProgress.retiredTaskIds?.length ?? 0;
          const isAutoRolledBack = Boolean(activeJob.applyProgress.rolledBack);
          const hasPartialChanges = !isAutoRolledBack && (stagedCount > 0 || retiredCount > 0);
          const canResume =
            applyEligibility.allowed &&
            Boolean(activeJob.applyProgress.recoverable || applyError?.retryable);
          const isRollingBackThisJob = rollingBackRevisionId === activeJob.revisionId;

          return (
            <div
              role={activeJob.status === 'apply_failed' ? 'alert' : 'status'}
              data-testid="distribution-apply-recovery-banner"
              className={`rounded-xl border px-4 py-3.5 text-xs flex flex-col sm:flex-row sm:items-center justify-between gap-3 tabular-nums ${
                activeJob.status === 'apply_failed'
                  ? 'border-amber-300 dark:border-amber-800 bg-amber-50/90 dark:bg-amber-950/30 text-amber-950 dark:text-amber-100'
                  : 'border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-900 text-slate-600 dark:text-slate-300'
              }`}
            >
              <div className="space-y-1">
                <p className="font-semibold flex items-center gap-2">
                  {activeJob.status === 'apply_failed' && (
                    <AlertTriangle className="w-4 h-4 text-amber-600 dark:text-amber-400 shrink-0" aria-hidden="true" />
                  )}
                  <span>
                    {activeJob.status === 'apply_failed'
                      ? hasPartialChanges
                        ? t('dist.applyRecoveryTitle')
                        : t('dist.applyDidNotComplete')
                      : `${t('dist.jobStatusLabel')} ${activeJobStatusLabel}`}
                  </span>
                </p>
                <p className="text-slate-700 dark:text-slate-300">
                  {t('dist.jobStatusLabel')}{' '}
                  <strong className="text-slate-900 dark:text-slate-100">{activeJobStatusLabel}</strong>
                  {' · '}
                  {t('dist.batchesProgress', {
                    createDone: formatNumber(activeJob.applyProgress.completedCreateBatches),
                    createTotal: formatNumber(activeJob.applyProgress.totalCreateBatches),
                    retireDone: formatNumber(activeJob.applyProgress.completedRetireBatches),
                    retireTotal: formatNumber(activeJob.applyProgress.totalRetireBatches),
                  })}
                </p>
                {hasPartialChanges && (
                  <p className="font-medium text-amber-900 dark:text-amber-200">
                    {t('dist.partialStateLeftNotice', {
                      staged: formatNumber(stagedCount),
                      retired: formatNumber(retiredCount),
                    })}
                  </p>
                )}
                {isAutoRolledBack && (
                  <p className="font-medium text-emerald-800 dark:text-emerald-300">
                    {t('dist.autoRolledBackNote')}
                  </p>
                )}
                {(applyError?.message || activeJob.applyProgress.lastError || rollbackError) && (
                  <p className="text-red-700 dark:text-red-300">
                    {rollbackError || applyError?.message || activeJob.applyProgress.lastError}
                  </p>
                )}
              </div>

              {activeJob.status === 'apply_failed' && (
                <div className="flex flex-wrap items-center gap-2 shrink-0">
                  {hasPartialChanges && (
                    <button
                      type="button"
                      disabled={isRollingBackThisJob || applySubmitting}
                      onClick={() => void handleRollbackRevision(activeJob.revisionId)}
                      className="min-h-[36px] inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg border border-red-300 dark:border-red-800 bg-white dark:bg-slate-950 text-red-700 dark:text-red-300 text-xs font-medium hover:bg-red-50 dark:hover:bg-red-950/40 disabled:opacity-50 cursor-pointer whitespace-nowrap"
                    >
                      {isRollingBackThisJob ? (
                        <>
                          <Loader2 className="w-3.5 h-3.5 animate-spin" aria-hidden="true" />
                          <span>{t('dist.rollingBackPartialBtn')}</span>
                        </>
                      ) : (
                        <>
                          <RotateCcw className="w-3.5 h-3.5" aria-hidden="true" />
                          <span>{t('dist.rollbackPartialBtn')}</span>
                        </>
                      )}
                    </button>
                  )}
                  {canResume && (
                    <button
                      type="button"
                      disabled={applySubmitting || isRollingBackThisJob}
                      onClick={() =>
                        void handleConfirmApply({ rollbackOnFailure: rollbackOnFailurePref })
                      }
                      className="min-h-[36px] inline-flex items-center gap-1.5 px-3.5 py-1.5 rounded-lg bg-slate-900 dark:bg-blue-600 text-white text-xs font-medium hover:bg-slate-800 dark:hover:bg-blue-500 disabled:opacity-50 cursor-pointer whitespace-nowrap"
                    >
                      {applySubmitting ? (
                        <>
                          <Loader2 className="w-3.5 h-3.5 animate-spin" aria-hidden="true" />
                          <span>{t('dist.modalApplyingBtn')}</span>
                        </>
                      ) : (
                        <>
                          <RefreshCw className="w-3.5 h-3.5" aria-hidden="true" />
                          <span>{t('dist.resumeApply')}</span>
                        </>
                      )}
                    </button>
                  )}
                </div>
              )}
            </div>
          );
        })()}

      {/* Empty State before First Preview */}
      {!result && !previewLoading && (
        <section className="rounded-xl border border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-900 p-6 sm:p-8 text-center space-y-3">
          <CalendarDays className="w-8 h-8 text-slate-400 mx-auto" aria-hidden="true" />
          <h2 className="font-display text-base font-semibold text-slate-900 dark:text-slate-100">
            {t('dist.emptyTitle')}
          </h2>
          <p className="text-xs sm:text-sm text-slate-600 dark:text-slate-300 max-w-md mx-auto leading-relaxed">
            {activeTargetsCount > 0
              ? t('dist.emptyDescTargets', {
                  count: formatNumber(activeTargetsCount),
                  unit: t(activeTargetsCount === 1 ? 'dist.targetSingular' : 'dist.targetPlural'),
                })
              : t('dist.emptyDescNoTargets')}
          </p>
          <div className="pt-1 flex items-center justify-center gap-3">
            <button
              type="button"
              disabled={isSelectedAiProviderUnavailable}
              onClick={() => void runPreview()}
              className="min-h-[44px] px-4 py-2 rounded-lg bg-slate-900 dark:bg-blue-600 text-white text-xs font-medium hover:bg-slate-800 dark:hover:bg-blue-500 disabled:opacity-50 disabled:cursor-not-allowed cursor-pointer"
            >
              {t('dist.generatePreview')}
            </button>
            {activeTargetsCount === 0 && onGoToTargets && (
              <button
                type="button"
                onClick={onGoToTargets}
                className="min-h-[44px] px-4 py-2 rounded-lg border border-slate-200 dark:border-slate-700 text-xs font-medium text-slate-700 dark:text-slate-200 hover:bg-slate-50 dark:hover:bg-slate-800 cursor-pointer"
              >
                {t('dist.viewTargets')}
              </button>
            )}
          </div>
        </section>
      )}

      {/* Preview Loaded: Capacity Overview, Daily Schedule, Pending/Incomplete/Conflicts */}
      {result && capacityOverview && issues && (
        <>
          {/* Capacity Overview */}
          <section
            aria-label={t('dist.capacityOverview')}
            className="rounded-xl border border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-900 overflow-hidden"
          >
            <div className="px-4 sm:px-6 py-4 border-b border-slate-200 dark:border-slate-800 flex flex-wrap items-center justify-between gap-2">
              <h2 className="font-display text-base font-semibold text-slate-900 dark:text-slate-100">
                {t('dist.capacityOverview')}
              </h2>
              <div className="flex flex-wrap items-center gap-x-2 gap-y-1 text-xs text-slate-500 dark:text-slate-400 tabular-nums">
                <span>
                  {t(result.distributionMode === 'ai' ? 'dist.modeAi' : 'dist.modeManual')} ·{' '}
                  {t(
                    result.generationMethod === 'ai'
                      ? 'dist.methodAiProposals'
                      : 'dist.methodDeterministic'
                  )}
                </span>
                <span aria-hidden="true">·</span>
                <span>
                  {t('dist.daysPlanned', {
                    days: formatNumber(capacityOverview.effectiveHorizonDays),
                  })}
                </span>
                {capacityOverview.extendedDatesCount > 0 && (
                  <>
                    <span aria-hidden="true">·</span>
                    <span>
                      {t('dist.extendedDays', {
                        days: formatNumber(capacityOverview.extendedDatesCount),
                      })}
                    </span>
                  </>
                )}
              </div>
            </div>

            <div className="grid grid-cols-1 sm:grid-cols-3 divide-y sm:divide-y-0 sm:divide-x divide-slate-200 dark:divide-slate-800">
              <div className="p-4 sm:p-5">
                <p className="text-xs font-medium text-slate-500 dark:text-slate-400">
                  {t('dist.totalTime')}
                </p>
                <p className="mt-1.5 font-mono text-xl sm:text-2xl font-bold text-slate-900 dark:text-slate-100 tabular-nums">
                  {formatDurationCompact(dayGroups.length * DAY_MINUTES, language)}
                </p>
                <p className="mt-1 text-xs text-slate-500 dark:text-slate-400 tabular-nums">
                  {t('dist.daysOf24Hours', {
                    count: formatNumber(dayGroups.length),
                    unit: t(dayGroups.length === 1 ? 'dist.daySingular' : 'dist.dayPlural'),
                  })}
                </p>
                <DayTotals
                  minutes={allDays}
                  isWithoutWork
                  className="text-xs text-slate-500 dark:text-slate-400"
                />
              </div>

              <div className="p-4 sm:p-5">
                <p className="text-xs font-medium text-slate-500 dark:text-slate-400">
                  {t('dist.assignedWorkload')}
                </p>
                <p className="mt-1.5 font-mono text-xl sm:text-2xl font-bold text-slate-900 dark:text-slate-100 tabular-nums">
                  {formatDurationCompact(allDays.work, language)}
                </p>
                <p className="mt-1 text-xs text-slate-500 dark:text-slate-400 tabular-nums">
                  {t('dist.utilizationSessions', {
                    percent: formatNumber(
                      Math.round((allDays.work / Math.max(1, allDays.work + allDays.free)) * 100)
                    ),
                    count: formatNumber(capacityOverview.scheduledSessionsCount),
                  })}
                </p>
              </div>

              <div className="p-4 sm:p-5">
                <p className="text-xs font-medium text-slate-500 dark:text-slate-400">
                  {t('day.free')}
                </p>
                <p className="mt-1.5 font-mono text-xl sm:text-2xl font-bold text-slate-900 dark:text-slate-100 tabular-nums">
                  {formatDurationCompact(allDays.free, language)}
                </p>
                <p className="mt-1 text-xs text-slate-500 dark:text-slate-400 tabular-nums">
                  {t('dist.protectedReplaced', {
                    protected: formatNumber(
                      capacityOverview.preservedCompletedCount +
                        capacityOverview.preservedLockedCount +
                        capacityOverview.preservedInProgressCount
                    ),
                    replaced: formatNumber(capacityOverview.replacedTaskCount),
                  })}
                </p>
              </div>
            </div>

            {result.strategySummary && (
              <div className="px-4 sm:px-6 py-3 border-t border-slate-200 dark:border-slate-800 bg-slate-50/70 dark:bg-slate-950/60 text-xs text-slate-600 dark:text-slate-300">
                {result.strategySummary}
              </div>
            )}
          </section>

          {/* Daily Schedule Workspace */}
          <section
            aria-label={t('dist.dailyScheduleAria')}
            className="rounded-xl border border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-900 overflow-hidden"
          >
            <div className="px-4 sm:px-6 py-4 border-b border-slate-200 dark:border-slate-800 flex flex-wrap items-center justify-between gap-2">
              <h2 className="font-display text-base font-semibold text-slate-900 dark:text-slate-100">
                {t('dist.dailySchedule')}
              </h2>
              <span className="text-xs text-slate-500 dark:text-slate-400 tabular-nums">
                {t('dist.daysInHorizon', {
                  count: formatNumber(dayGroups.length),
                  unit: t(dayGroups.length === 1 ? 'dist.daySingular' : 'dist.dayPlural'),
                })}
              </span>
            </div>

            {dayGroups.length === 0 ? (
              <div className="p-6 text-xs sm:text-sm text-slate-500 dark:text-slate-400">
                {t('dist.noDaysReturned')}
              </div>
            ) : (
              <div className="grid grid-cols-1 lg:grid-cols-12">
                {/* Day Selector List */}
                <div
                  role="tablist"
                  aria-label={t('dist.selectDayAria')}
                  className="lg:col-span-4 border-b lg:border-b-0 lg:border-r border-slate-200 dark:border-slate-800 max-h-72 lg:max-h-[34rem] overflow-y-auto divide-y divide-slate-100 dark:divide-slate-800"
                >
                  {dayGroups.map((group) => {
                    const isSelected = activeDayGroup?.dayDate === group.dayDate;
                    const dayLabel = formatDate(group.dayDate, {
                      weekday: 'short',
                      month: 'short',
                      day: 'numeric',
                    });
                    const { minutes } = timelineByDay.get(group.dayDate)!;
                    const mutedText = isSelected
                      ? 'text-slate-200 dark:text-blue-200'
                      : 'text-slate-500 dark:text-slate-400';

                    return (
                      <button
                        key={group.dayDate}
                        type="button"
                        role="tab"
                        aria-selected={isSelected}
                        onClick={() => setSelectedDayDate(group.dayDate)}
                        className={`w-full min-h-[52px] px-4 py-3 text-left flex flex-wrap items-center justify-between gap-x-3 gap-y-1 transition-colors cursor-pointer focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-blue-600 ${
                          isSelected
                            ? 'bg-slate-900 dark:bg-blue-600/20 text-white dark:text-blue-100'
                            : 'hover:bg-slate-50 dark:hover:bg-slate-800/40 text-slate-800 dark:text-slate-200'
                        }`}
                      >
                        <div className="min-w-0">
                          <p className="text-xs font-semibold truncate">{dayLabel}</p>
                          <p className={`text-[11px] font-mono tabular-nums ${mutedText}`}>
                            {toLocalizedDigits(group.dayDate, language)}
                          </p>
                        </div>
                        <div className="text-right shrink-0 font-mono text-xs tabular-nums">
                          <p className="font-semibold">
                            {formatDurationCompact(minutes.work, language)} /{' '}
                            {formatDurationCompact(DAY_MINUTES, language)}
                          </p>
                          <p className={`text-[11px] ${mutedText}`}>
                            {t('dist.sessionCount', {
                              count: formatNumber(group.tasks.length),
                              unit: t(
                                group.tasks.length === 1
                                  ? 'dist.sessionSingular'
                                  : 'dist.sessionPlural'
                              ),
                            })}
                          </p>
                        </div>
                        <DayTotals
                          minutes={minutes}
                          isWithoutWork
                          className={`w-full text-[11px] ${mutedText}`}
                        />
                      </button>
                    );
                  })}
                </div>

                {/* Selected Day Sessions */}
                <div role="tabpanel" className="lg:col-span-8 p-4 sm:p-6 space-y-4">
                  {activeDayGroup && (
                    <>
                      <div className="flex flex-wrap items-center justify-between gap-2 pb-3 border-b border-slate-100 dark:border-slate-800">
                        <div>
                          <h3 className="font-display text-sm sm:text-base font-semibold text-slate-900 dark:text-slate-100">
                            {formatDate(activeDayGroup.dayDate, {
                              weekday: 'short',
                              month: 'short',
                              day: 'numeric',
                            })}
                          </h3>
                          {activeDayTimeline && <DayTotals minutes={activeDayTimeline.minutes} />}
                          <p className="text-xs text-slate-500 dark:text-slate-400 mt-0.5">
                            {t('day.freeHint')}
                          </p>
                          {activeDayGroup.dayDate === todayDate &&
                            Boolean(activeDayTimeline?.minutes.passed) && (
                              <p className="text-xs text-slate-500 dark:text-slate-400 mt-0.5">
                                {t('day.passedHint')}
                              </p>
                            )}
                        </div>
                      </div>

                      {activeDayGroup.tasks.length === 0 && (
                        <p className="text-xs sm:text-sm text-slate-500 dark:text-slate-400">
                          {activeDayGroup.breakdown?.zeroCapacityReason ||
                            t('dist.noSessionsOnDate')}
                        </p>
                      )}
                      {activeDayTimeline && (
                        <DayTimeline
                          timeline={activeDayTimeline}
                          nowMin={activeDayGroup.dayDate === todayDate ? nowMin : undefined}
                          renderWork={({ startTime, endTime, title, work }) =>
                            work.session ? (
                              <SessionDetails
                                task={work.session}
                                targetName={
                                  targetTitleMap.get(work.session.targetId) ||
                                  (work.session.targetId === 'general'
                                    ? t('dist.generalTask')
                                    : work.session.targetId)
                                }
                              />
                            ) : (
                              <DayWorkRow
                                startTime={startTime}
                                endTime={endTime}
                                title={title ?? ''}
                                minutes={work.kept.estimatedMinutes}
                                icon={work.kept.isDone ? CheckCircle2 : Lock}
                                note={t(
                                  work.kept.isDone
                                    ? 'day.keptDone'
                                    : work.kept.locked
                                    ? 'day.keptLocked'
                                    : 'day.keptStays'
                                )}
                              />
                            )
                          }
                        />
                      )}
                    </>
                  )}
                </div>
              </div>
            )}
          </section>

          {/* Pending Items vs Incomplete (Safety Limit) vs Genuine Hard-Constraint Conflicts */}
          {(issues.pendingItems.length > 0 ||
            issues.incompleteItems.length > 0 ||
            issues.hardConstraintConflicts.length > 0 ||
            issues.validationViolations.length > 0) && (
            <div className="space-y-4">
              {/* 1. Pending Items (Deferred — NOT conflicts) */}
              {issues.pendingItems.length > 0 && (
                <section
                  aria-label={t('dist.pendingItemsTitle')}
                  className="rounded-xl border border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-900 overflow-hidden"
                >
                  <div className="px-4 sm:px-6 py-3.5 border-b border-slate-200 dark:border-slate-800 flex items-center justify-between gap-2">
                    <h2 className="font-display text-sm sm:text-base font-semibold text-slate-900 dark:text-slate-100">
                      {t('dist.pendingItemsTitle')}
                    </h2>
                    <span className="text-xs text-slate-500 dark:text-slate-400 tabular-nums">
                      {t('dist.pendingSummary', {
                        count: formatNumber(issues.pendingItems.length),
                      })}
                    </span>
                  </div>
                  <ul className="divide-y divide-slate-200 dark:divide-slate-800">
                    {issues.pendingItems.map((item, idx) => (
                      <li
                        key={`${item.workKey}_${item.dayDate ?? 'horizon'}_${item.reasonCode ?? 'reason'}_${idx}`}
                        className="px-4 sm:px-6 py-3.5 space-y-1"
                      >
                        <div className="flex flex-wrap items-center justify-between gap-2">
                          <span className="text-sm font-medium text-slate-900 dark:text-slate-100">
                            {item.title}
                          </span>
                          <span className="font-mono text-xs text-slate-600 dark:text-slate-300 tabular-nums">
                            {t('dist.pendingTag')} ·{' '}
                            {formatDurationCompact(item.estimatedMinutes, language)}
                          </span>
                        </div>
                        <p className="text-xs text-slate-600 dark:text-slate-300">
                          {item.reason}
                        </p>
                      </li>
                    ))}
                  </ul>
                </section>
              )}

              {/* 2. Incomplete Items (Safety Horizon Limit Reached — NOT conflicts) */}
              {(issues.incompleteItems.length > 0 || result.safetyLimitReached) && (
                <section
                  aria-label={t('dist.incompleteAria')}
                  className="rounded-xl border border-amber-200 dark:border-amber-900/60 bg-amber-50/70 dark:bg-amber-950/25 overflow-hidden"
                >
                  <div className="px-4 sm:px-6 py-3.5 border-b border-amber-200 dark:border-amber-900/60 flex items-start gap-2.5">
                    <AlertTriangle className="w-4 h-4 text-amber-600 dark:text-amber-400 shrink-0 mt-0.5" aria-hidden="true" />
                    <div className="space-y-0.5">
                      <h2 className="font-display text-sm sm:text-base font-semibold text-amber-950 dark:text-amber-100">
                        {t('dist.incompleteTitle', {
                          days: formatNumber(
                            result.maxHorizonDays ?? result.effectiveHorizonDays
                          ),
                        })}
                      </h2>
                      <p className="text-xs text-amber-900/90 dark:text-amber-200/90">
                        {t('dist.incompleteDesc')}
                      </p>
                    </div>
                  </div>
                  {issues.incompleteItems.length > 0 && (
                    <ul className="divide-y divide-amber-200/70 dark:divide-amber-900/40">
                      {issues.incompleteItems.map((item, idx) => (
                        <li
                          key={`${item.workKey}_${item.dayDate ?? 'horizon'}_${item.reasonCode ?? 'reason'}_${idx}`}
                          className="px-4 sm:px-6 py-3 space-y-1"
                        >
                          <div className="flex flex-wrap items-center justify-between gap-2">
                            <span className="text-sm font-medium text-amber-950 dark:text-amber-100">
                              {item.title}
                            </span>
                            <span className="font-mono text-xs text-amber-900 dark:text-amber-200 tabular-nums">
                              {t('dist.incompleteTag')} ·{' '}
                              {formatDurationCompact(item.estimatedMinutes, language)}
                            </span>
                          </div>
                          <p className="text-xs text-amber-900/90 dark:text-amber-200/90">
                            {item.reason}
                          </p>
                        </li>
                      ))}
                    </ul>
                  )}
                </section>
              )}

              {/* 3. Genuine Hard-Constraint Conflicts */}
              {(issues.hardConstraintConflicts.length > 0 ||
                issues.validationViolations.length > 0) && (
                <section
                  aria-label={t('dist.hardIssuesTitle')}
                  className="rounded-xl border border-red-200 dark:border-red-900/60 bg-red-50/70 dark:bg-red-950/25 overflow-hidden"
                >
                  <div className="px-4 sm:px-6 py-3.5 border-b border-red-200 dark:border-red-900/60 flex items-center gap-2">
                    <AlertCircle className="w-4 h-4 text-red-600 dark:text-red-400 shrink-0" aria-hidden="true" />
                    <h2 className="font-display text-sm sm:text-base font-semibold text-red-950 dark:text-red-100">
                      {t('dist.hardIssuesTitle')}
                    </h2>
                  </div>
                  <ul className="divide-y divide-red-200/70 dark:divide-red-900/40">
                    {issues.validationViolations.map((msg, idx) => (
                      <li key={`val_${idx}`} className="px-4 sm:px-6 py-3 text-xs text-red-900 dark:text-red-200">
                        {msg}
                      </li>
                    ))}
                    {issues.hardConstraintConflicts.map((c, idx) => (
                      <li key={`${c.id}_${idx}`} className="px-4 sm:px-6 py-3 space-y-1">
                        <div className="flex flex-wrap items-center justify-between gap-2">
                          <span className="text-sm font-medium text-red-950 dark:text-red-100">
                            {c.title}
                          </span>
                          {c.dayDate && (
                            <span className="font-mono text-xs text-red-800 dark:text-red-300 tabular-nums">
                              {toLocalizedDigits(c.dayDate, language)}
                            </span>
                          )}
                        </div>
                        <p className="text-xs text-red-900 dark:text-red-200">{c.explanation}</p>
                      </li>
                    ))}
                  </ul>
                </section>
              )}
            </div>
          )}
        </>
      )}

      {/* Distribution History — Collapsed by Default */}
      <DistributionHistoryPanel
        revisions={revisions}
        loading={revisionsLoading}
        error={revisionsError}
        selectedRevisionDetail={selectedRevisionDetail}
        detailLoading={detailLoading}
        detailError={detailError}
        rollingBackRevisionId={rollingBackRevisionId}
        rollbackError={rollbackError}
        defaultExpanded={historyExpanded}
        onExpandChange={(nextExpanded) => {
          setHistoryExpanded(nextExpanded);
          if (nextExpanded) {
            void loadRevisions();
          }
        }}
        onRefresh={() => void loadRevisions()}
        onSelectRevision={(revId) => void handleSelectRevision(revId)}
        onRollbackRevision={handleRollbackRevision}
      />

      {/* Explicit Apply Confirmation Dialog */}
      <DistributionApplyConfirmModal
        isOpen={applyModalOpen}
        job={activeJob}
        submitting={applySubmitting}
        error={rollbackError ?? applyError?.message ?? null}
        rolledBack={applyError?.rolledBack ?? activeJob?.applyProgress?.rolledBack}
        rollingBack={Boolean(activeJob && rollingBackRevisionId === activeJob.revisionId)}
        defaultRollbackOnFailure={rollbackOnFailurePref}
        calendarFollow={calendarFollow}
        onConfirm={handleConfirmApply}
        onRollbackPartial={
          activeJob
            ? () => handleRollbackRevision(activeJob.revisionId)
            : undefined
        }
        onClose={() => {
          if (!applySubmitting && rollingBackRevisionId !== activeJob?.revisionId) {
            setApplyModalOpen(false);
          }
        }}
      />
    </div>
  );
};
