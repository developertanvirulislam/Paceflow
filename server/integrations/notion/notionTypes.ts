export type NotionSectionKey =
  | 'goals'
  | 'tasks'
  | 'milestones'
  | 'knowledgeBase'
  | 'businessProjects'
  | 'weeklyReviews'
  | 'monthlyReviews'
  | 'planningHistory';

export type NotionEntityType = 'goal' | 'task' | 'situationLog';

export type NotionSyncAction = 'upsert' | 'archive';

export type NotionOutboxStatus =
  | 'pending'
  | 'processing'
  | 'synced'
  | 'retrying'
  | 'failed';

export type NotionSyncRunStatus = 'idle' | 'syncing' | 'synced' | 'partial' | 'failed';

export interface NotionDatabaseRef {
  databaseId: string;
  dataSourceId: string;
  title: string;
  url?: string;
  titlePropertyName?: string;
}

export interface NotionPageRef {
  pageId: string;
  title: string;
  url?: string;
}

export interface NotionIntegrationConfig {
  ownerId: string;
  connected: boolean;
  workspaceName: string;
  workspaceIcon?: string;
  botId: string;
  parentPageId: string;
  parentPageTitle: string;
  parentPageUrl?: string;
  databases: Partial<Record<NotionSectionKey, NotionDatabaseRef>>;
  businessPages: {
    fabricode?: NotionPageRef;
    tara?: NotionPageRef;
  };
  syncGoals: boolean;
  syncTasks: boolean;
  syncPlanningHistory: boolean;
  lastSuccessfulSyncAt?: string;
  lastSyncStatus: NotionSyncRunStatus;
  lastSyncError?: string;
  createdAt?: string;
  updatedAt?: string;
}

export interface NotionEncryptedSecret {
  ownerId: string;
  encryptedToken: string;
  iv: string;
  authTag: string;
  keyVersion: string;
  tokenHint?: string;
  rotatedAt?: string;
  createdAt?: string;
  updatedAt?: string;
}

export interface NotionOutboxEvent {
  id: string;
  ownerId: string;
  entityType: NotionEntityType;
  entityId: string;
  action: NotionSyncAction;
  payloadVersion: number;
  idempotencyKey: string;
  status: NotionOutboxStatus;
  attempts: number;
  nextRetryAt?: string;
  lastError?: string;
  notionPageId?: string;
  syncedAt?: string;
  createdAt?: string;
  updatedAt?: string;
}

export interface NotionEntityMapping {
  id: string;
  ownerId: string;
  entityType: NotionEntityType;
  paceflowId: string;
  notionPageId: string;
  notionUrl?: string;
  lastSyncedVersion: number;
  lastSyncedAt: string;
  syncStatus: 'synced' | 'archived' | 'failed';
  createdAt?: string;
  updatedAt?: string;
}

export interface NotionSyncHistoryEntry {
  id: string;
  ownerId: string;
  trigger: 'manual' | 'auto' | 'retry' | 'connect';
  status: 'completed' | 'partial' | 'failed';
  processedCount: number;
  syncedCount: number;
  failedCount: number;
  skippedCount: number;
  errorSummary?: string;
  startedAt: string;
  finishedAt: string;
  createdAt?: string;
}

export type NotionSyncEventDisplayStatus =
  | 'pending'
  | 'processing'
  | 'success'
  | 'failed'
  | 'retrying'
  | 'skipped';

export interface NotionSyncHistoryEventItem {
  id: string;
  entityType: NotionEntityType;
  entityTypeLabel: 'Goal' | 'Task' | 'Planning History';
  entityId: string;
  entityName: string;
  entityExists: boolean;
  action: NotionSyncAction;
  status: NotionSyncEventDisplayStatus;
  rawStatus: NotionOutboxStatus;
  notionConfirmed: boolean;
  attempts: number;
  payloadVersion: number;
  errorMessage?: string;
  notionPageId?: string;
  notionUrl?: string;
  syncedAt?: string;
  nextRetryAt?: string;
  lastAttemptAt?: string;
  createdAt?: string;
  timestamp: string;
  retryEligible: boolean;
}

export interface NotionSyncHistorySummary {
  totalEvents: number;
  confirmedSuccessCount: number;
  confirmedRecordsCount: number;
  totalAttempts: number;
  pendingCount: number;
  processingCount: number;
  retryingCount: number;
  failedCount: number;
  skippedCount: number;
}

export interface NotionSyncHistoryPagination {
  page: number;
  limit: number;
  totalItems: number;
  totalPages: number;
  hasNextPage: boolean;
  hasPrevPage: boolean;
}

export interface PaceFlowMonthlyTargetRecord {
  id: string;
  ownerId: string;
  monthKey: string;
  title: string;
  category: string;
  environmentCategoryId?: string;
  subcategoryId?: string;
  subcategory?: string;
  unitLabel: string;
  totalUnits: number;
  completedUnits: number;
  priority: string;
  paused: boolean;
  notes: string;
  updatedAt?: string;
}

export interface PaceFlowDailyTaskRecord {
  id: string;
  ownerId: string;
  targetId: string;
  monthKey: string;
  dayDate: string;
  title: string;
  category: string;
  environmentCategoryId?: string;
  subcategoryId?: string;
  subcategory?: string;
  plannedUnits: number;
  completedUnits: number;
  unitLabel: string;
  estimatedMinutes: number;
  timeBlock: string;
  scheduledTime?: string;
  isDone: boolean;
  aiRationale: string;
  updatedAt?: string;
}

export interface PaceFlowSituationLogRecord {
  id: string;
  ownerId: string;
  dayDate: string;
  energyLevel: string;
  availableMinutes: number;
  situationNote: string;
  strategySummary: string;
  weeklyPacingNote: string;
  entryType?: 'ai_plan' | 'journal';
  journalNote?: string;
  tags?: string[];
  createdAt?: string;
  updatedAt?: string;
}

export interface AuthenticatedFirebaseUser {
  uid: string;
  email?: string;
  emailVerified: boolean;
  idToken: string;
}

export interface NotionPageSummary {
  id: string;
  title: string;
  url?: string;
  parentType?: string;
}

export interface NotionApiAdapter {
  validateToken(): Promise<{
    botId: string;
    workspaceName: string;
    workspaceIcon?: string;
  }>;
  listAccessiblePages(): Promise<NotionPageSummary[]>;
  listChildPagesAndDatabases(parentPageId: string): Promise<{
    pages: NotionPageSummary[];
    databases: Array<{ id: string; title: string; url?: string }>;
  }>;
  retrievePage(pageId: string): Promise<NotionPageSummary & { archived?: boolean }>;
  createPage(params: {
    parentPageId?: string;
    title: string;
    iconEmoji?: string;
    children?: Array<Record<string, unknown>>;
  }): Promise<NotionPageSummary>;
  retrieveDatabase(databaseId: string): Promise<NotionDatabaseRef>;
  ensureDataSourceProperties?(params: {
    dataSourceId: string;
    expectedProperties: Record<string, unknown>;
  }): Promise<{ addedProperties: string[]; titlePropertyName: string }>;
  createDatabase(params: {
    parentPageId: string;
    title: string;
    properties: Record<string, unknown>;
  }): Promise<NotionDatabaseRef>;
  queryDataSourceByPaceFlowId(params: {
    dataSourceId: string;
    paceflowId: string;
    propertyName?: string;
  }): Promise<NotionPageSummary | null>;
  queryDataSourceByTitle(params: {
    dataSourceId: string;
    titleProperty?: string;
    titleValue: string;
  }): Promise<NotionPageSummary | null>;
  createDatabaseRow(params: {
    dataSourceId: string;
    properties: Record<string, unknown>;
    children?: Array<Record<string, unknown>>;
  }): Promise<NotionPageSummary>;
  updatePage(params: {
    pageId: string;
    properties?: Record<string, unknown>;
    inTrash?: boolean;
  }): Promise<NotionPageSummary>;
}

export type NotionErrorCode =
  | 'unauthorized'
  | 'forbidden'
  | 'bad_request'
  | 'not_found'
  | 'rate_limit'
  | 'notion_unavailable'
  | 'encryption_error'
  | 'config_error'
  | 'NOTION_CONFIGURATION_MISSING'
  | 'NOTION_VALIDATION_ERROR';

export interface NotionSyncErrorDetail {
  entityType: NotionEntityType;
  entityId: string;
  entityName?: string;
  httpStatus?: number;
  notionCode?: string;
  message: string;
  retryable: boolean;
}

export class NotionIntegrationError extends Error {
  readonly code: NotionErrorCode;
  readonly notionCode?: string;
  readonly statusCode: number;
  readonly retryable: boolean;
  readonly retryAfterMs?: number;
  readonly missingFields?: string[];

  constructor(params: {
    message: string;
    code: NotionErrorCode;
    notionCode?: string;
    statusCode?: number;
    retryable?: boolean;
    retryAfterMs?: number;
    missingFields?: string[];
    cause?: unknown;
  }) {
    super(params.message, params.cause ? { cause: params.cause } : undefined);
    this.name = 'NotionIntegrationError';
    this.code = params.code;
    this.notionCode = params.notionCode;
    this.statusCode =
      params.statusCode ??
      (params.code === 'unauthorized'
        ? 401
        : params.code === 'forbidden'
        ? 403
        : params.code === 'bad_request' || params.code === 'NOTION_VALIDATION_ERROR'
        ? 400
        : params.code === 'not_found'
        ? 404
        : params.code === 'rate_limit'
        ? 429
        : params.code === 'notion_unavailable'
        ? 502
        : 500);
    this.retryable = params.retryable ?? false;
    this.retryAfterMs = params.retryAfterMs;
    this.missingFields = params.missingFields;
  }
}
