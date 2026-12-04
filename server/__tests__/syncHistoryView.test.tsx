import assert from 'node:assert/strict';
import test from 'node:test';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { SyncHistoryView } from '../../src/components/SyncHistoryView.tsx';
import type { NotionSyncHistoryEventItem } from '../../src/types.ts';

const SAMPLE_EVENTS: NotionSyncHistoryEventItem[] = [
  {
    id: 'evt_goal_1',
    entityType: 'goal',
    entityTypeLabel: 'Goal',
    entityId: 'tgt_alpha_1',
    entityName: 'Launch Fabricode Winter Collection',
    entityExists: true,
    action: 'upsert',
    status: 'success',
    rawStatus: 'synced',
    notionConfirmed: true,
    attempts: 1,
    payloadVersion: 2,
    notionPageId: 'page_goal_123',
    notionUrl: 'https://notion.so/pagegoal123',
    syncedAt: '2026-11-17T09:15:00.000Z',
    lastAttemptAt: '2026-11-17T09:15:00.000Z',
    timestamp: '2026-11-17T09:15:00.000Z',
    retryEligible: false,
  },
  {
    id: 'evt_task_1',
    entityType: 'task',
    entityTypeLabel: 'Task',
    entityId: 'tsk_beta_2',
    entityName: 'Approve Packaging Specs',
    entityExists: true,
    action: 'upsert',
    status: 'failed',
    rawStatus: 'failed',
    notionConfirmed: false,
    attempts: 5,
    payloadVersion: 1,
    errorMessage: 'Notion integration does not have access to the selected page or database.',
    lastAttemptAt: '2026-11-17T09:10:00.000Z',
    timestamp: '2026-11-17T09:10:00.000Z',
    retryEligible: true,
  },
  {
    id: 'evt_log_1',
    entityType: 'situationLog',
    entityTypeLabel: 'Planning History',
    entityId: 'log_gamma_3',
    entityName: 'AI Plan · 2026-11-17 — Morning sprint focused on Fabricode',
    entityExists: true,
    action: 'upsert',
    status: 'pending',
    rawStatus: 'pending',
    notionConfirmed: false,
    attempts: 0,
    payloadVersion: 1,
    createdAt: '2026-11-17T09:05:00.000Z',
    lastAttemptAt: '2026-11-17T09:05:00.000Z',
    timestamp: '2026-11-17T09:05:00.000Z',
    retryEligible: false,
  },
];

const NOOP = () => {};

test('SyncHistoryView renders successful, failed, and pending events with attempts vs confirmed distinction', () => {
  const html = renderToStaticMarkup(
    React.createElement(SyncHistoryView, {
      connected: true,
      events: SAMPLE_EVENTS,
      summary: {
        totalEvents: 3,
        confirmedSuccessCount: 1,
        confirmedRecordsCount: 1,
        totalAttempts: 6,
        pendingCount: 1,
        processingCount: 0,
        retryingCount: 0,
        failedCount: 1,
        skippedCount: 0,
      },
      pagination: {
        page: 1,
        limit: 15,
        totalItems: 3,
        totalPages: 2,
        hasNextPage: true,
        hasPrevPage: false,
      },
      historyRuns: [],
      loading: false,
      error: null,
      retryingEventId: null,
      globalSyncing: false,
      statusFilter: 'all',
      entityFilter: 'all',
      pageSize: 15,
      onChangeStatusFilter: NOOP,
      onChangeEntityFilter: NOOP,
      onChangePage: NOOP,
      onChangePageSize: NOOP,
      onRefresh: NOOP,
      onRetryEvent: NOOP,
    })
  );

  // Entity types & names & PaceFlow IDs
  assert.match(html, />Goal</);
  assert.match(html, />Task</);
  assert.match(html, />Planning History</);
  assert.match(html, /Launch Fabricode Winter Collection/);
  assert.match(html, /ID: tgt_alpha_1/);
  assert.match(html, /Approve Packaging Specs/);
  assert.match(html, /ID: tsk_beta_2/);
  assert.match(html, /AI Plan · 2026-11-17/);
  assert.match(html, /ID: log_gamma_3/);

  // Status labels & meaningful error message
  assert.match(html, />Success</);
  assert.match(html, />Failed</);
  assert.match(html, />Pending</);
  assert.match(html, /Notion integration does not have access to the selected page or database\./);

  // Retry button appears only once (for the 1 eligible failed event)
  const retryMatches = html.match(/Retry synchronizing this event to Notion/g) ?? [];
  assert.equal(retryMatches.length, 1);

  // Attempts vs confirmed records summary + pagination
  assert.match(html, /Synced Records/);
  assert.match(html, /Confirmed Events/);
  assert.match(html, /Sync Attempts/);
  assert.match(html, /Page 1 of 2/);
  assert.match(html, /Showing 1.*3 of 3 event\(s\)/);
});

test('SyncHistoryView renders loading, empty, and error states cleanly', () => {
  const loadingHtml = renderToStaticMarkup(
    React.createElement(SyncHistoryView, {
      connected: true,
      events: [],
      summary: null,
      pagination: null,
      historyRuns: [],
      loading: true,
      error: null,
      retryingEventId: null,
      globalSyncing: false,
      statusFilter: 'all',
      entityFilter: 'all',
      pageSize: 15,
      onChangeStatusFilter: NOOP,
      onChangeEntityFilter: NOOP,
      onChangePage: NOOP,
      onChangePageSize: NOOP,
      onRefresh: NOOP,
      onRetryEvent: NOOP,
    })
  );
  assert.match(loadingHtml, /aria-busy="true"/);

  const emptyFilteredHtml = renderToStaticMarkup(
    React.createElement(SyncHistoryView, {
      connected: true,
      events: [],
      summary: null,
      pagination: { page: 1, limit: 15, totalItems: 0, totalPages: 1, hasNextPage: false, hasPrevPage: false },
      historyRuns: [],
      loading: false,
      error: null,
      retryingEventId: null,
      globalSyncing: false,
      statusFilter: 'failed',
      entityFilter: 'all',
      pageSize: 15,
      onChangeStatusFilter: NOOP,
      onChangeEntityFilter: NOOP,
      onChangePage: NOOP,
      onChangePageSize: NOOP,
      onRefresh: NOOP,
      onRetryEvent: NOOP,
    })
  );
  assert.match(emptyFilteredHtml, /No synchronization events match your filters/);
  assert.match(emptyFilteredHtml, /Clear filters/);

  const errorHtml = renderToStaticMarkup(
    React.createElement(SyncHistoryView, {
      connected: true,
      events: [],
      summary: null,
      pagination: null,
      historyRuns: [],
      loading: false,
      error: 'Authentication expired. Please sign in again.',
      retryingEventId: null,
      globalSyncing: false,
      statusFilter: 'all',
      entityFilter: 'all',
      pageSize: 15,
      onChangeStatusFilter: NOOP,
      onChangeEntityFilter: NOOP,
      onChangePage: NOOP,
      onChangePageSize: NOOP,
      onRefresh: NOOP,
      onRetryEvent: NOOP,
    })
  );
  assert.match(errorHtml, /Unable to load synchronization history/);
  assert.match(errorHtml, /Authentication expired\. Please sign in again\./);
});
