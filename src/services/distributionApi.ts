import { auth } from '../firebase';
import {
  type AICapabilitiesResponse,
  type AIProviderCapabilityStatus,
  createDistributionApiClient,
  DistributionApiError,
  type DistributionApplyRequest,
  type DistributionApplyResponse,
  type DistributionDraftTask,
  type DistributionHorizon,
  type DistributionJobDetailResponse,
  type DistributionJobListResponse,
  type DistributionJobStatus,
  type DistributionJobSummary,
  type DistributionPendingItem,
  type DistributionPlanningActionMode,
  type DistributionPreviewRequest,
  type DistributionPreviewResponse,
  type DistributionPreviewResult,
  type DistributionRevisionDetailResponse,
  type DistributionRevisionRecord,
  type DistributionRevisionsResponse,
  type DistributionRollbackResponse,
} from './distributionApiCore';

const AUTH_TOKEN_TIMEOUT_MS = 8000;

const defaultDistributionClient = createDistributionApiClient({
  getAuthToken: async () => {
    const user = auth.currentUser;
    if (!user) return null;
    let timer: ReturnType<typeof setTimeout> | null = null;
    try {
      return await Promise.race([
        user.getIdToken(),
        new Promise<never>((_, reject) => {
          timer = setTimeout(
            () => reject(new Error('Authentication token retrieval timed out.')),
            AUTH_TOKEN_TIMEOUT_MS
          );
        }),
      ]);
    } finally {
      if (timer) clearTimeout(timer);
    }
  },
});

export function previewDistribution(
  payload: DistributionPreviewRequest,
  signal?: AbortSignal
): Promise<DistributionPreviewResponse> {
  return defaultDistributionClient.previewDistribution(payload, signal);
}

export function applyDistribution(
  payload: DistributionApplyRequest,
  signal?: AbortSignal
): Promise<DistributionApplyResponse> {
  return defaultDistributionClient.applyDistribution(payload, signal);
}

export function listDistributionJobs(
  limit = 20,
  signal?: AbortSignal
): Promise<DistributionJobListResponse> {
  return defaultDistributionClient.listDistributionJobs(limit, signal);
}

export function getDistributionJob(
  jobId: string,
  signal?: AbortSignal
): Promise<DistributionJobDetailResponse> {
  return defaultDistributionClient.getDistributionJob(jobId, signal);
}

export function listDistributionRevisions(
  limit = 30,
  signal?: AbortSignal
): Promise<DistributionRevisionsResponse> {
  return defaultDistributionClient.listDistributionRevisions(limit, signal);
}

export function getDistributionRevision(
  revisionId: string,
  signal?: AbortSignal
): Promise<DistributionRevisionDetailResponse> {
  return defaultDistributionClient.getDistributionRevision(revisionId, signal);
}

export function rollbackDistributionRevision(
  revisionId: string,
  signal?: AbortSignal
): Promise<DistributionRollbackResponse> {
  return defaultDistributionClient.rollbackDistributionRevision(revisionId, signal);
}

export function getAICapabilities(signal?: AbortSignal): Promise<AICapabilitiesResponse> {
  return defaultDistributionClient.getAICapabilities(signal);
}

export { createDistributionApiClient, DistributionApiError };
export type {
  AICapabilitiesResponse,
  AIProviderCapabilityStatus,
  DistributionApplyRequest,
  DistributionApplyResponse,
  DistributionDraftTask,
  DistributionHorizon,
  DistributionJobDetailResponse,
  DistributionJobListResponse,
  DistributionJobStatus,
  DistributionJobSummary,
  DistributionPendingItem,
  DistributionPlanningActionMode,
  DistributionPreviewRequest,
  DistributionPreviewResponse,
  DistributionPreviewResult,
  DistributionRevisionDetailResponse,
  DistributionRevisionRecord,
  DistributionRevisionsResponse,
  DistributionRollbackResponse,
};
