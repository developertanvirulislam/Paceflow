import { useCallback, useEffect, useRef, useState } from 'react';
import { User } from 'firebase/auth';
import {
  NotionConnectionStatus,
  NotionPageOption,
  NotionSyncHistoryEntityFilter,
  NotionSyncHistoryEventItem,
  NotionSyncHistoryItem,
  NotionSyncHistoryPagination,
  NotionSyncHistoryResponse,
  NotionSyncHistoryStatusFilter,
  NotionSyncHistorySummary,
  NotionSyncRunResult,
} from '../types';
import { ApiClientError, createApiClient } from '../services/apiClientCore';
import { WorkspaceMutationEvent } from './useWorkspaceData';

interface ConnectNotionInput {
  notionToken: string;
  parentPageId?: string;
  autoProvision?: boolean;
  syncGoals?: boolean;
  syncTasks?: boolean;
  syncPlanningHistory?: boolean;
}

interface UpdateNotionConfigInput {
  parentPageId?: string;
  syncGoals?: boolean;
  syncTasks?: boolean;
  syncPlanningHistory?: boolean;
  provisionWorkspace?: boolean;
}

export function useNotionIntegration(user: User | null) {
  const [status, setStatus] = useState<NotionConnectionStatus | null>(null);
  const [pages, setPages] = useState<NotionPageOption[]>([]);
  const [loading, setLoading] = useState(false);
  const [loadingPages, setLoadingPages] = useState(false);
  const [connecting, setConnecting] = useState(false);
  const [validating, setValidating] = useState(false);
  const [syncing, setSyncing] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [actionMessage, setActionMessage] = useState<string | null>(null);
  const [lastSyncResult, setLastSyncResult] = useState<NotionSyncRunResult | null>(null);

  const [syncEvents, setSyncEvents] = useState<NotionSyncHistoryEventItem[]>([]);
  const [syncSummary, setSyncSummary] = useState<NotionSyncHistorySummary | null>(null);
  const [syncPagination, setSyncPagination] = useState<NotionSyncHistoryPagination | null>(null);
  const [syncHistoryRuns, setSyncHistoryRuns] = useState<NotionSyncHistoryItem[]>([]);
  const [historyLoading, setHistoryLoading] = useState(false);
  const [historyError, setHistoryError] = useState<string | null>(null);
  const [retryingEventId, setRetryingEventId] = useState<string | null>(null);
  const [historyStatusFilter, setHistoryStatusFilter] =
    useState<NotionSyncHistoryStatusFilter>('all');
  const [historyEntityFilter, setHistoryEntityFilter] =
    useState<NotionSyncHistoryEntityFilter>('all');
  const [historyPage, setHistoryPage] = useState(1);
  const [historyPageSize, setHistoryPageSize] = useState(15);

  const pendingMutationsRef = useRef<WorkspaceMutationEvent[]>([]);
  const flushScheduledRef = useRef(false);
  const syncInFlightRef = useRef(false);
  const statusConnectedRef = useRef(false);
  statusConnectedRef.current = Boolean(status?.connected);

  const authedFetch = useCallback(
    async <T,>(path: string, init?: RequestInit): Promise<T> => {
      if (!user) {
        throw new Error('Sign in required to manage Notion integration.');
      }
      const client = createApiClient({
        getAuthToken: () => user.getIdToken(),
      });
      return client.request<T>(`/api/integrations/notion${path}`, {
        ...init,
        authMode: 'required',
      });
    },
    [user]
  );

  const fetchSyncHistory = useCallback(
    async (overrides?: {
      status?: NotionSyncHistoryStatusFilter;
      entityType?: NotionSyncHistoryEntityFilter;
      page?: number;
      limit?: number;
    }) => {
      if (!user) {
        setSyncEvents([]);
        setSyncSummary(null);
        setSyncPagination(null);
        setSyncHistoryRuns([]);
        setHistoryError(null);
        return;
      }

      const statusParam = overrides?.status ?? historyStatusFilter;
      const entityParam = overrides?.entityType ?? historyEntityFilter;
      const pageParam = overrides?.page ?? historyPage;
      const limitParam = overrides?.limit ?? historyPageSize;

      setHistoryLoading(true);
      setHistoryError(null);
      try {
        const qs = new URLSearchParams({
          status: statusParam,
          entityType: entityParam,
          page: String(pageParam),
          limit: String(limitParam),
        });
        const data = await authedFetch<NotionSyncHistoryResponse>(
          `/sync-history?${qs.toString()}`,
          { method: 'GET' }
        );
        setSyncEvents(data.events ?? []);
        setSyncSummary(data.summary ?? null);
        setSyncPagination(data.pagination ?? null);
        setSyncHistoryRuns(data.history ?? []);
      } catch (err) {
        setHistoryError(
          err instanceof Error ? err.message : 'Failed to load Notion synchronization history.'
        );
      } finally {
        setHistoryLoading(false);
      }
    },
    [user, authedFetch, historyStatusFilter, historyEntityFilter, historyPage, historyPageSize]
  );

  const refreshStatus = useCallback(async () => {
    if (!user) {
      setStatus(null);
      setPages([]);
      return;
    }
    setLoading(true);
    setError(null);
    try {
      const data = await authedFetch<{ status: NotionConnectionStatus }>('/status', {
        method: 'GET',
      });
      setStatus(data.status);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to load Notion status.');
    } finally {
      setLoading(false);
    }
  }, [user, authedFetch]);

  useEffect(() => {
    if (!user) {
      setStatus(null);
      setPages([]);
      setError(null);
      setActionMessage(null);
      setLastSyncResult(null);
      setSyncEvents([]);
      setSyncSummary(null);
      setSyncPagination(null);
      setSyncHistoryRuns([]);
      setHistoryError(null);
      return;
    }
    void refreshStatus();
  }, [user, refreshStatus]);

  useEffect(() => {
    if (!user) return;
    void fetchSyncHistory();
  }, [user, fetchSyncHistory]);

  const changeHistoryStatusFilter = useCallback((next: NotionSyncHistoryStatusFilter) => {
    setHistoryStatusFilter(next);
    setHistoryPage(1);
  }, []);

  const changeHistoryEntityFilter = useCallback((next: NotionSyncHistoryEntityFilter) => {
    setHistoryEntityFilter(next);
    setHistoryPage(1);
  }, []);

  const changeHistoryPageSize = useCallback((nextSize: number) => {
    setHistoryPageSize(nextSize);
    setHistoryPage(1);
  }, []);

  const previewPages = useCallback(
    async (optionalToken?: string) => {
      setLoadingPages(true);
      setError(null);
      try {
        const payload = optionalToken?.trim() ? { notionToken: optionalToken.trim() } : {};
        const data = await authedFetch<{ pages: NotionPageOption[] }>('/pages', {
          method: 'POST',
          body: JSON.stringify(payload),
        });
        setPages(data.pages ?? []);
        return data.pages ?? [];
      } catch (err) {
        setError(err instanceof Error ? err.message : 'Failed to load accessible Notion pages.');
        return [];
      } finally {
        setLoadingPages(false);
      }
    },
    [authedFetch]
  );

  const connect = useCallback(
    async (input: ConnectNotionInput): Promise<boolean> => {
      const cleanToken = typeof input.notionToken === 'string' ? input.notionToken.trim() : '';
      if (!cleanToken) {
        setError('Please enter your Notion Integration Token before connecting.');
        return false;
      }

      const payload: ConnectNotionInput = {
        notionToken: cleanToken,
        ...(input.parentPageId?.trim() ? { parentPageId: input.parentPageId.trim() } : {}),
        autoProvision: input.autoProvision ?? true,
        ...(input.syncGoals !== undefined ? { syncGoals: input.syncGoals } : {}),
        ...(input.syncTasks !== undefined ? { syncTasks: input.syncTasks } : {}),
        ...(input.syncPlanningHistory !== undefined
          ? { syncPlanningHistory: input.syncPlanningHistory }
          : {}),
      };

      setConnecting(true);
      setError(null);
      setActionMessage(null);
      try {
        const data = await authedFetch<{ status: NotionConnectionStatus; message?: string }>(
          '/connect',
          {
            method: 'POST',
            body: JSON.stringify(payload),
          }
        );
        setStatus(data.status);
        setActionMessage(
          data.message ||
            `Connected to ${data.status.workspaceName} (${data.status.parentPageTitle}).`
        );
        void fetchSyncHistory();
        return true;
      } catch (err) {
        if (err instanceof ApiClientError && err.missingFields?.length) {
          const suffix = err.missingFields.some((f) => err.message.includes(f))
            ? ''
            : ` (Missing: ${err.missingFields.join(', ')})`;
          setError(`${err.message}${suffix}`);
        } else {
          setError(err instanceof Error ? err.message : 'Failed to connect Notion workspace.');
        }
        return false;
      } finally {
        setConnecting(false);
      }
    },
    [authedFetch, fetchSyncHistory]
  );

  const updateConfig = useCallback(
    async (patch: UpdateNotionConfigInput): Promise<boolean> => {
      setError(null);
      setActionMessage(null);
      try {
        const data = await authedFetch<{ status: NotionConnectionStatus }>('/config', {
          method: 'POST',
          body: JSON.stringify(patch),
        });
        setStatus(data.status);
        setActionMessage('Updated Notion integration preferences.');
        return true;
      } catch (err) {
        setError(err instanceof Error ? err.message : 'Failed to update Notion preferences.');
        return false;
      }
    },
    [authedFetch]
  );

  const validateConnection = useCallback(async () => {
    setValidating(true);
    setError(null);
    setActionMessage(null);
    try {
      const data = await authedFetch<{
        valid: boolean;
        workspaceName: string;
        parentPageTitle: string;
        missingSections: string[];
        status: NotionConnectionStatus;
      }>('/validate', {
        method: 'POST',
        body: JSON.stringify({}),
      });
      setStatus(data.status);
      if (data.valid) {
        setActionMessage(
          `Verified "${data.workspaceName}" and all 8 My Growth OS databases.`
        );
      } else {
        setActionMessage(
          `Connected to "${data.workspaceName}", missing sections: ${data.missingSections.join(', ')}. Use Repair Workspace to recreate.`
        );
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to verify Notion workspace.');
      await refreshStatus().catch(() => undefined);
    } finally {
      setValidating(false);
    }
  }, [authedFetch, refreshStatus]);

  const testConnection = useCallback(async () => {
    setValidating(true);
    setError(null);
    setActionMessage(null);
    try {
      const data = await authedFetch<{
        valid: boolean;
        workspaceName: string;
        parentPageTitle: string;
        missingSections: string[];
        status: NotionConnectionStatus;
      }>('/test', {
        method: 'POST',
        body: JSON.stringify({}),
      });
      setStatus(data.status);
      setActionMessage(
        data.valid
          ? `Connection healthy for "${data.workspaceName}".`
          : `Connected to "${data.workspaceName}", missing sections: ${data.missingSections.join(', ')}.`
      );
      return true;
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to test Notion connection.');
      await refreshStatus().catch(() => undefined);
      return false;
    } finally {
      setValidating(false);
    }
  }, [authedFetch, refreshStatus]);

  const reconnect = useCallback(
    async (optionalToken?: string): Promise<boolean> => {
      setConnecting(true);
      setError(null);
      setActionMessage(null);
      try {
        const cleanToken = typeof optionalToken === 'string' ? optionalToken.trim() : '';
        const data = await authedFetch<{ status: NotionConnectionStatus; message?: string }>(
          '/reconnect',
          {
            method: 'POST',
            body: JSON.stringify(cleanToken ? { notionToken: cleanToken } : {}),
          }
        );
        setStatus(data.status);
        setActionMessage(
          data.message || `Reconnected to ${data.status.workspaceName || 'Notion'}.`
        );
        void fetchSyncHistory();
        return true;
      } catch (err) {
        setError(err instanceof Error ? err.message : 'Failed to reconnect Notion workspace.');
        return false;
      } finally {
        setConnecting(false);
      }
    },
    [authedFetch, fetchSyncHistory]
  );

  const syncNow = useCallback(
    async (mode: 'incremental' | 'full' = 'incremental', events?: WorkspaceMutationEvent[]) => {
      if (syncInFlightRef.current) return;
      syncInFlightRef.current = true;
      setSyncing(true);
      setError(null);
      setActionMessage(null);
      try {
        const data = await authedFetch<NotionSyncRunResult>('/sync', {
          method: 'POST',
          body: JSON.stringify({ mode, ...(events ? { events } : {}) }),
        });
        setStatus(data.status);
        setLastSyncResult(data);
        if (data.failedCount > 0) {
          setError(
            data.errorSummary ||
              `${data.failedCount} item(s) failed or scheduled for retry (${data.syncedCount} synced).`
          );
        } else if (data.syncedCount === 0) {
          setActionMessage(
            data.note ||
              (mode === 'full'
                ? 'Full sync checked all PaceFlow records: no pending changes needed updating in Notion.'
                : 'Outbox queue is empty: no pending incremental changes needed synchronization.')
          );
        } else {
          const detailParts: string[] = [];
          if (data.createdCount > 0) detailParts.push(`${data.createdCount} created`);
          if (data.updatedCount > 0) detailParts.push(`${data.updatedCount} updated`);
          if (data.skippedCount > 0) detailParts.push(`${data.skippedCount} skipped`);
          setActionMessage(
            `Sync completed: ${data.syncedCount} record(s) pushed to Notion${
              detailParts.length > 0 ? ` (${detailParts.join(', ')})` : ''
            }.`
          );
        }
        await fetchSyncHistory();
      } catch (err) {
        setLastSyncResult(null);
        setError(
          err instanceof Error
            ? err.message
            : 'Notion synchronization failed before reaching the Notion workspace.'
        );
        await Promise.allSettled([refreshStatus(), fetchSyncHistory()]);
      } finally {
        syncInFlightRef.current = false;
        setSyncing(false);
      }
    },
    [authedFetch, fetchSyncHistory, refreshStatus]
  );

  const retryFailed = useCallback(async () => {
    if (syncInFlightRef.current) return;
    syncInFlightRef.current = true;
    setSyncing(true);
    setError(null);
    setActionMessage(null);
    try {
      const data = await authedFetch<NotionSyncRunResult>('/retry', {
        method: 'POST',
        body: JSON.stringify({}),
      });
      setStatus(data.status);
      setLastSyncResult(data);
      if (data.failedCount > 0) {
        setError(data.errorSummary || `${data.failedCount} event(s) failed during retry.`);
      } else {
        setActionMessage(`Retry complete: ${data.syncedCount} item(s) synced to Notion.`);
      }
      await fetchSyncHistory();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to retry Notion events.');
      await Promise.allSettled([refreshStatus(), fetchSyncHistory()]);
    } finally {
      syncInFlightRef.current = false;
      setSyncing(false);
    }
  }, [authedFetch, fetchSyncHistory, refreshStatus]);

  const retrySyncEvent = useCallback(
    async (eventId: string) => {
      setRetryingEventId(eventId);
      setError(null);
      setActionMessage(null);
      try {
        const data = await authedFetch<{
          syncedCount: number;
          failedCount: number;
          errorSummary?: string;
          status: NotionConnectionStatus;
          retriedEventStatus?: string;
        }>('/retry', {
          method: 'POST',
          body: JSON.stringify({ eventId }),
        });
        setStatus(data.status);
        if (data.failedCount > 0) {
          setError(data.errorSummary || 'Event retry failed. Check event details below.');
        } else if (data.syncedCount > 0) {
          setActionMessage('Event successfully synchronized to Notion.');
        } else {
          setActionMessage('Event processed (skipped because sync is disabled or unmapped).');
        }
        await fetchSyncHistory();
      } catch (err) {
        setError(err instanceof Error ? err.message : 'Failed to retry Notion sync event.');
        await fetchSyncHistory();
      } finally {
        setRetryingEventId(null);
      }
    },
    [authedFetch, fetchSyncHistory]
  );

  const disconnect = useCallback(async () => {
    setConnecting(true);
    setError(null);
    setActionMessage(null);
    try {
      const data = await authedFetch<{ status: NotionConnectionStatus; message?: string }>(
        '/disconnect',
        {
          method: 'POST',
          body: JSON.stringify({}),
        }
      );
      setStatus(data.status);
      setActionMessage(
        data.message || 'Disconnected Notion credentials. Your Notion pages are preserved.'
      );
      await fetchSyncHistory();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to disconnect Notion.');
    } finally {
      setConnecting(false);
    }
  }, [authedFetch, fetchSyncHistory]);

  // Non-blocking immediate microtask batch trigger: persists durable outbox first and never blocks UI.
  const queueWorkspaceMutation = useCallback(
    (event: WorkspaceMutationEvent) => {
      if (!user || !statusConnectedRef.current) return;
      pendingMutationsRef.current.push(event);
      if (flushScheduledRef.current) return;
      flushScheduledRef.current = true;

      queueMicrotask(async () => {
        flushScheduledRef.current = false;
        const batch = pendingMutationsRef.current.splice(0, 80);
        if (batch.length === 0 || !statusConnectedRef.current) return;
        try {
          const data = await authedFetch<{ status: NotionConnectionStatus }>('/sync', {
            method: 'POST',
            keepalive: true,
            body: JSON.stringify({
              mode: 'incremental',
              events: batch,
            }),
          });
          setStatus(data.status);
        } catch {
          // Swallow transient Notion failures so PaceFlow operations are never interrupted.
        }
      });
    },
    [user, authedFetch]
  );

  return {
    status,
    pages,
    loading,
    loadingPages,
    connecting,
    validating,
    syncing,
    error,
    actionMessage,
    lastSyncResult,
    syncEvents,
    syncSummary,
    syncPagination,
    syncHistoryRuns,
    historyLoading,
    historyError,
    retryingEventId,
    historyStatusFilter,
    historyEntityFilter,
    historyPage,
    historyPageSize,
    setHistoryPage,
    changeHistoryStatusFilter,
    changeHistoryEntityFilter,
    changeHistoryPageSize,
    fetchSyncHistory,
    refreshStatus,
    previewPages,
    connect,
    reconnect,
    updateConfig,
    validateConnection,
    testConnection,
    syncNow,
    retryFailed,
    retrySyncEvent,
    disconnect,
    queueWorkspaceMutation,
  };
}
