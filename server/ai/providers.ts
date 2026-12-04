import { GoogleGenAI, ThinkingLevel } from '@google/genai';
import { ALLOWED_MODELS, isAllowedModel, isProviderEnabled } from './config.ts';
import { normalizeProviderError } from './resilience.ts';
import {
  type AIErrorDiagnostics,
  type AIQuotaClassification,
  AIServiceError,
} from './types.ts';
import { sanitizeSecretText } from './validation.ts';

export type GeminiModelAvailability =
  | 'available'
  | 'unverified'
  | 'unavailable'
  | 'requires_paid_key';

export interface GeminiModelHealthDiagnostics {
  model: string;
  discoveredInApi?: boolean;
  lastSuccessfulTestAtIso?: string;
  lastConnectionTest?: {
    ok: boolean;
    testedAtIso: string;
    latencyMs: number;
    httpStatus?: number;
    message: string;
    quotaClassification?: AIQuotaClassification;
  };
  lastGenerationResult?: {
    ok: boolean;
    atIso: string;
    latencyMs?: number;
    httpStatus?: number;
    taskType?: string;
    message: string;
    quotaClassification?: AIQuotaClassification;
  };
  recent429Count: number;
  last429AtIso?: string;
  recent503Count: number;
  last503AtIso?: string;
  last404AtIso?: string;
  billingOrQuotaRestriction?: {
    active: boolean;
    classification: AIQuotaClassification;
    message: string;
    detectedAtIso: string;
    quotaMetric?: string;
  };
  eligibleForFallback: boolean;
  ineligibleReason?: string;
}

export interface GeminiModelCatalogEntry {
  id: string;
  displayName: string;
  tier: 'flagship' | 'fast' | 'legacy' | 'requested_unverified';
  verifiedInCatalog: boolean;
  defaultAvailability: GeminiModelAvailability;
  reason?: string;
  supportsStructuredJson: boolean;
  recommendedFor?: string;
}

export interface GeminiModelCatalogOption {
  id: string;
  displayName: string;
  tier: 'flagship' | 'fast' | 'legacy' | 'requested_unverified';
  verifiedInCatalog: boolean;
  availability: GeminiModelAvailability;
  reason?: string;
  supportsStructuredJson: boolean;
  recommendedFor?: string;
  discoveredInApi?: boolean;
  health?: GeminiModelHealthDiagnostics;
}

export interface ChatGPTAccountStatus {
  provider: 'openai_chatgpt';
  authMethod: 'oauth_pkce';
  supported: boolean;
  configured: boolean;
  connected: boolean;
  status: 'connected' | 'available' | 'unavailable';
  requiresOfficialOAuthApproval: boolean;
  message: string;
}

export interface AIProvidersCatalogPayload {
  status: string;
  timestamp: string;
  gemini: {
    configured: boolean;
    enabled: boolean;
    defaultPrimaryModel: string;
    defaultFallbackModels: string[];
    models: GeminiModelCatalogOption[];
    discoveredModels?: string[];
    discoveryError?: string;
  };
  chatgpt: ChatGPTAccountStatus;
  supportedPlanningModes: Array<'gemini' | 'chatgpt' | 'manual'>;
}

export interface AIProviderTestResult {
  ok: boolean;
  provider: 'gemini' | 'openai';
  model: string;
  status: 'connected' | 'unavailable' | 'error';
  latencyMs: number;
  testedAtIso: string;
  message: string;
  httpStatus?: number;
  errorCode?: string;
  diagnostics?: AIErrorDiagnostics;
  verifiedByLiveApi?: boolean;
}

export const GEMINI_MODEL_CATALOG: readonly GeminiModelCatalogEntry[] = [
  {
    id: 'gemini-4-hydrogen',
    displayName: 'Gemini 4 Hydrogen',
    tier: 'flagship',
    verifiedInCatalog: true,
    defaultAvailability: 'available',
    supportsStructuredJson: true,
    recommendedFor: 'Balanced weekly workload distribution & structured planning',
  },
  {
    id: 'gemini-3.1-flash-lite',
    displayName: 'Gemini 3.1 Flash-Lite',
    tier: 'fast',
    verifiedInCatalog: true,
    defaultAvailability: 'available',
    supportsStructuredJson: true,
    recommendedFor: 'Fast planning draft generation & reliable fallback',
  },
  {
    id: 'gemini-2.5-flash',
    displayName: 'Gemini 2.5 Flash',
    tier: 'fast',
    verifiedInCatalog: true,
    defaultAvailability: 'available',
    supportsStructuredJson: true,
    recommendedFor: 'General-purpose fast fallback model',
  },
  {
    id: 'gemini-2.5-pro',
    displayName: 'Gemini 2.5 Pro',
    tier: 'flagship',
    verifiedInCatalog: true,
    defaultAvailability: 'available',
    supportsStructuredJson: true,
    recommendedFor: 'High-complexity constraints & dense multi-target planning',
  },
  {
    id: 'gemini-3.5-flash-lite',
    displayName: 'Gemini 3.5 Flash-Lite',
    tier: 'requested_unverified',
    verifiedInCatalog: false,
    defaultAvailability: 'unverified',
    reason:
      'Requested candidate model. Run Test Connection to confirm availability on your active Gemini key before selecting as primary.',
    supportsStructuredJson: true,
    recommendedFor: 'Candidate lightweight planning model (verify via Test Connection)',
  },
  {
    id: 'gemini-3.8-flash',
    displayName: 'Gemini 3.8 Flash',
    tier: 'requested_unverified',
    verifiedInCatalog: false,
    defaultAvailability: 'unverified',
    reason:
      'Requested candidate model; may be restricted by account tier or credit limits. Run Test Connection to verify.',
    supportsStructuredJson: true,
    recommendedFor: 'Candidate fast model (verify availability & credit limits first)',
  },
];

interface CachedProbeState {
  availability: GeminiModelAvailability;
  testedAtIso: string;
  message: string;
  verifiedByLiveApi: boolean;
}

const liveModelProbeCache = new Map<string, CachedProbeState>();

// Official ChatGPT Account OAuth sessions keyed by owner uid (ONLY populated by verified official OAuth PKCE callback)
const authorizedChatGPTSessions = new Map<
  string,
  { connectedAtIso: string; expiresAtIso?: string; accountHint?: string }
>();

interface DiscoveryCacheState {
  discoveredModels: string[];
  discoveredAtIso: string;
  error?: string;
}

let geminiDiscoveryCache: DiscoveryCacheState | null = null;
const DISCOVERY_TTL_MS = 60_000;

interface InternalModelHealthState {
  lastSuccessfulTestAtIso?: string;
  lastConnectionTest?: GeminiModelHealthDiagnostics['lastConnectionTest'];
  lastGenerationResult?: GeminiModelHealthDiagnostics['lastGenerationResult'];
  recent429Timestamps: number[];
  recent503Timestamps: number[];
  last404AtIso?: string;
  unavailableUntilRevalidated?: boolean;
  billingOrQuotaRestriction?: GeminiModelHealthDiagnostics['billingOrQuotaRestriction'];
}

const modelHealthRegistry = new Map<string, InternalModelHealthState>();
const HEALTH_WINDOW_MS = 30 * 60 * 1000;

function getOrCreateHealthState(model: string): InternalModelHealthState {
  let entry = modelHealthRegistry.get(model);
  if (!entry) {
    entry = {
      recent429Timestamps: [],
      recent503Timestamps: [],
    };
    modelHealthRegistry.set(model, entry);
  }
  const cutoff = Date.now() - HEALTH_WINDOW_MS;
  entry.recent429Timestamps = entry.recent429Timestamps.filter((ts) => ts >= cutoff);
  entry.recent503Timestamps = entry.recent503Timestamps.filter((ts) => ts >= cutoff);
  return entry;
}

export function recordGeminiModelAttemptOutcome(params: {
  model: string;
  ok: boolean;
  source: 'connection_test' | 'generation';
  latencyMs?: number;
  taskType?: string;
  message?: string;
  error?: AIServiceError;
}): void {
  const model = String(params.model || '').trim();
  if (!model) return;
  const now = Date.now();
  const nowIso = new Date(now).toISOString();
  const state = getOrCreateHealthState(model);

  if (params.ok) {
    const okMsg = sanitizeSecretText(params.message || `Verified generateContent on ${model}.`);
    state.unavailableUntilRevalidated = false;
    state.billingOrQuotaRestriction = undefined;
    if (params.source === 'connection_test') {
      state.lastSuccessfulTestAtIso = nowIso;
      state.lastConnectionTest = {
        ok: true,
        testedAtIso: nowIso,
        latencyMs: params.latencyMs ?? 0,
        httpStatus: 200,
        message: okMsg,
      };
    }
    state.lastGenerationResult = {
      ok: true,
      atIso: nowIso,
      ...(params.latencyMs !== undefined ? { latencyMs: params.latencyMs } : {}),
      httpStatus: 200,
      ...(params.taskType ? { taskType: params.taskType } : {}),
      message: okMsg,
    };
    return;
  }

  const err = params.error;
  const diag = err?.diagnostics;
  const httpStatus = diag?.httpStatus ?? err?.statusCode;
  const classification = diag?.quotaClassification;
  const errMessage = sanitizeSecretText(params.message || err?.message || 'Generation failed.');

  if (httpStatus === 429 || err?.code === 'rate_limit') {
    state.recent429Timestamps.push(now);
  }
  if (httpStatus === 503 || classification === 'temporary_overload') {
    state.recent503Timestamps.push(now);
  }
  if (httpStatus === 404 || classification === 'model_unavailable') {
    state.last404AtIso = nowIso;
    state.unavailableUntilRevalidated = true;
    liveModelProbeCache.set(model, {
      availability: 'unavailable',
      testedAtIso: nowIso,
      message: errMessage,
      verifiedByLiveApi: false,
    });
  }
  if (classification === 'billing_restriction' || classification === 'daily_quota') {
    state.billingOrQuotaRestriction = {
      active: true,
      classification,
      message: errMessage,
      detectedAtIso: nowIso,
      ...(diag?.quotaMetric ? { quotaMetric: diag.quotaMetric } : {}),
    };
    if (classification === 'billing_restriction') {
      liveModelProbeCache.set(model, {
        availability: 'requires_paid_key',
        testedAtIso: nowIso,
        message: errMessage,
        verifiedByLiveApi: false,
      });
    }
  }

  if (params.source === 'connection_test') {
    state.lastConnectionTest = {
      ok: false,
      testedAtIso: nowIso,
      latencyMs: params.latencyMs ?? 0,
      ...(httpStatus !== undefined ? { httpStatus } : {}),
      message: errMessage,
      ...(classification ? { quotaClassification: classification } : {}),
    };
  }
  state.lastGenerationResult = {
    ok: false,
    atIso: nowIso,
    ...(params.latencyMs !== undefined ? { latencyMs: params.latencyMs } : {}),
    ...(httpStatus !== undefined ? { httpStatus } : {}),
    ...(params.taskType ? { taskType: params.taskType } : {}),
    message: errMessage,
    ...(classification ? { quotaClassification: classification } : {}),
  };
}

export function isGeminiModelEligibleForFallback(model: string): {
  eligible: boolean;
  reason?: string;
} {
  const clean = String(model || '').trim();
  if (!clean) {
    return { eligible: false, reason: 'Empty model identifier' };
  }
  if (!isAllowedModel('gemini', clean) && !isGeminiModelLiveVerified(clean)) {
    return {
      eligible: false,
      reason: isGeminiModelInCatalog(clean)
        ? 'Unverified candidate (run Test Connection first)'
        : 'Unsupported model',
    };
  }
  const state = modelHealthRegistry.get(clean);
  if (state?.unavailableUntilRevalidated) {
    return {
      eligible: false,
      reason: 'Marked unavailable after HTTP 404; revalidate via Test Connection first',
    };
  }
  const cached = liveModelProbeCache.get(clean);
  if (cached?.availability === 'requires_paid_key') {
    return {
      eligible: false,
      reason: 'Billing or credit restriction detected during verification',
    };
  }
  if (state?.billingOrQuotaRestriction?.active && state.billingOrQuotaRestriction.classification === 'billing_restriction') {
    return {
      eligible: false,
      reason: state.billingOrQuotaRestriction.message,
    };
  }
  return { eligible: true };
}

export function getGeminiModelHealthDiagnostics(
  model: string,
  discoveredInApi?: boolean
): GeminiModelHealthDiagnostics {
  const state = getOrCreateHealthState(model);
  const eligibility = isGeminiModelEligibleForFallback(model);
  const last429Ms =
    state.recent429Timestamps.length > 0
      ? state.recent429Timestamps[state.recent429Timestamps.length - 1]
      : undefined;
  const last503Ms =
    state.recent503Timestamps.length > 0
      ? state.recent503Timestamps[state.recent503Timestamps.length - 1]
      : undefined;

  return {
    model,
    ...(discoveredInApi !== undefined ? { discoveredInApi } : {}),
    ...(state.lastSuccessfulTestAtIso ? { lastSuccessfulTestAtIso: state.lastSuccessfulTestAtIso } : {}),
    ...(state.lastConnectionTest ? { lastConnectionTest: state.lastConnectionTest } : {}),
    ...(state.lastGenerationResult ? { lastGenerationResult: state.lastGenerationResult } : {}),
    recent429Count: state.recent429Timestamps.length,
    ...(last429Ms !== undefined ? { last429AtIso: new Date(last429Ms).toISOString() } : {}),
    recent503Count: state.recent503Timestamps.length,
    ...(last503Ms !== undefined ? { last503AtIso: new Date(last503Ms).toISOString() } : {}),
    ...(state.last404AtIso ? { last404AtIso: state.last404AtIso } : {}),
    ...(state.billingOrQuotaRestriction ? { billingOrQuotaRestriction: state.billingOrQuotaRestriction } : {}),
    eligibleForFallback: eligibility.eligible,
    ...(eligibility.reason ? { ineligibleReason: eligibility.reason } : {}),
  };
}

export function resetProviderProbeCacheForTests(): void {
  liveModelProbeCache.clear();
  authorizedChatGPTSessions.clear();
  modelHealthRegistry.clear();
  geminiDiscoveryCache = null;
}

export function getGeminiModelDisplayName(modelId: string): string {
  const clean = String(modelId || '').trim();
  const match = GEMINI_MODEL_CATALOG.find((m) => m.id === clean);
  if (match) return match.displayName;
  return clean || 'Unknown Model';
}

export function setGeminiModelProbeStatus(
  model: string,
  state: CachedProbeState
): void {
  liveModelProbeCache.set(model, state);
}

export function setAuthorizedChatGPTSessionForTests(
  uid: string,
  session: { connectedAtIso: string; expiresAtIso?: string; accountHint?: string } | null
): void {
  if (!session) {
    authorizedChatGPTSessions.delete(uid);
  } else {
    authorizedChatGPTSessions.set(uid, session);
  }
}

export function isGeminiModelInCatalog(model: string): boolean {
  return GEMINI_MODEL_CATALOG.some((m) => m.id === model);
}

export function isGeminiModelLiveVerified(model: string): boolean {
  const cached = liveModelProbeCache.get(model);
  return cached?.availability === 'available' && cached.verifiedByLiveApi === true;
}

export function isGeminiModelSelectableForExecution(model: string): boolean {
  return isAllowedModel('gemini', model) || isGeminiModelLiveVerified(model);
}

export function getChatGPTAccountStatus(uid?: string): ChatGPTAccountStatus {
  const oauthClientId = process.env.OPENAI_CHATGPT_OAUTH_CLIENT_ID?.trim() || '';
  const oauthRedirectUri = process.env.OPENAI_CHATGPT_OAUTH_REDIRECT_URI?.trim() || '';
  const configured = Boolean(oauthClientId && oauthRedirectUri);
  const activeSession = uid ? authorizedChatGPTSessions.get(uid) : undefined;
  const connected = configured && Boolean(activeSession);

  if (!configured) {
    return {
      provider: 'openai_chatgpt',
      authMethod: 'oauth_pkce',
      supported: true,
      configured: false,
      connected: false,
      status: 'unavailable',
      requiresOfficialOAuthApproval: true,
      message:
        'ChatGPT Account sign-in is unavailable on this deployment. It requires an officially approved OpenAI OAuth 2.0 + PKCE client configuration (OPENAI_CHATGPT_OAUTH_CLIENT_ID and OPENAI_CHATGPT_OAUTH_REDIRECT_URI); password login and unofficial session scraping are never used.',
    };
  }

  return {
    provider: 'openai_chatgpt',
    authMethod: 'oauth_pkce',
    supported: true,
    configured: true,
    connected,
    status: connected ? 'connected' : 'available',
    requiresOfficialOAuthApproval: true,
    message: connected
      ? `ChatGPT Account connected via official OAuth PKCE${
          activeSession?.accountHint ? ` (${activeSession.accountHint})` : ''
        }.`
      : 'Official OpenAI OAuth PKCE is configured. Click Connect ChatGPT Account to authorize your session.',
  };
}

export function isChatGPTModeAuthorized(uid?: string): boolean {
  return getChatGPTAccountStatus(uid).connected;
}

export function getAIProvidersCatalog(uid?: string): AIProvidersCatalogPayload {
  const geminiConfigured = Boolean(process.env.GEMINI_API_KEY?.trim());
  const chatgpt = getChatGPTAccountStatus(uid);

  const models: GeminiModelCatalogOption[] = GEMINI_MODEL_CATALOG.map((entry) => {
    const cached = liveModelProbeCache.get(entry.id);
    const health = getGeminiModelHealthDiagnostics(entry.id);
    if (!geminiConfigured && !cached) {
      return {
        id: entry.id,
        displayName: entry.displayName,
        tier: entry.tier,
        verifiedInCatalog: entry.verifiedInCatalog,
        availability: entry.verifiedInCatalog ? 'unverified' : entry.defaultAvailability,
        reason: entry.verifiedInCatalog
          ? 'GEMINI_API_KEY is not configured on the server.'
          : entry.reason,
        supportsStructuredJson: entry.supportsStructuredJson,
        recommendedFor: entry.recommendedFor,
        health,
      };
    }

    return {
      id: entry.id,
      displayName: entry.displayName,
      tier: entry.tier,
      verifiedInCatalog: entry.verifiedInCatalog || Boolean(cached?.verifiedByLiveApi),
      availability: cached ? cached.availability : entry.defaultAvailability,
      reason: cached ? cached.message : entry.reason,
      supportsStructuredJson: entry.supportsStructuredJson,
      recommendedFor: entry.recommendedFor,
      health,
    };
  });

  return {
    status: 'ok',
    timestamp: new Date().toISOString(),
    gemini: {
      configured: geminiConfigured,
      enabled: isProviderEnabled('gemini'),
      defaultPrimaryModel: 'gemini-4-hydrogen',
      defaultFallbackModels: ['gemini-2.5-flash', 'gemini-2.5-pro', 'gemini-3.1-flash-lite'],
      models,
    },
    chatgpt,
    supportedPlanningModes: chatgpt.connected ? ['gemini', 'chatgpt', 'manual'] : ['gemini', 'manual'],
  };
}

export async function discoverGeminiModelsFromApi(force = false): Promise<{
  discoveredModels: string[];
  discoveredAtIso: string;
  error?: string;
}> {
  const apiKey = process.env.GEMINI_API_KEY?.trim();
  if (!apiKey) {
    return {
      discoveredModels: [],
      discoveredAtIso: new Date().toISOString(),
      error: 'GEMINI_API_KEY is not configured on the server.',
    };
  }

  if (
    !force &&
    geminiDiscoveryCache &&
    Date.now() - Date.parse(geminiDiscoveryCache.discoveredAtIso) < DISCOVERY_TTL_MS
  ) {
    return geminiDiscoveryCache;
  }

  const ai = new GoogleGenAI({
    apiKey,
    httpOptions: {
      headers: {
        'User-Agent': 'aistudio-build',
      },
    },
  });

  try {
    const discoveredSet = new Set<string>();
    const listPromise = (async () => {
      const pager = await ai.models.list();
      for await (const m of pager) {
        const rawName = String(m?.name || '').replace(/^models\//, '').trim();
        if (rawName && rawName.startsWith('gemini-')) {
          discoveredSet.add(rawName);
        }
      }
    })();

    await Promise.race([
      listPromise,
      new Promise<never>((_, reject) =>
        setTimeout(() => reject(new Error('Gemini model discovery timed out.')), 6000)
      ),
    ]);

    const state: DiscoveryCacheState = {
      discoveredModels: Array.from(discoveredSet).sort(),
      discoveredAtIso: new Date().toISOString(),
    };
    geminiDiscoveryCache = state;
    return state;
  } catch (err) {
    const normalized = normalizeProviderError(err, 'gemini', 'models.list');
    const state: DiscoveryCacheState = {
      discoveredModels: [],
      discoveredAtIso: new Date().toISOString(),
      error: sanitizeSecretText(normalized.message),
    };
    geminiDiscoveryCache = state;
    return state;
  }
}

export async function getAIProvidersCatalogWithDiscovery(
  uid?: string,
  force = false
): Promise<AIProvidersCatalogPayload> {
  const base = getAIProvidersCatalog(uid);
  if (!base.gemini.configured) {
    return base;
  }

  const discovery = await discoverGeminiModelsFromApi(force);
  const discoveredSet = new Set(discovery.discoveredModels);
  const hasDiscovery = discovery.discoveredModels.length > 0 && !discovery.error;

  const updatedModels: GeminiModelCatalogOption[] = base.gemini.models.map((m) => {
    const cached = liveModelProbeCache.get(m.id);
    const inApi = hasDiscovery ? discoveredSet.has(m.id) : undefined;
    const health = getGeminiModelHealthDiagnostics(m.id, inApi);
    if (cached || !hasDiscovery) {
      return {
        ...m,
        ...(inApi !== undefined ? { discoveredInApi: inApi } : {}),
        health,
      };
    }

    if (inApi) {
      if (!m.verifiedInCatalog) {
        return {
          ...m,
          discoveredInApi: true,
          availability: 'unverified',
          reason:
            'Listed by Google AI models.list(); run Test Connection to confirm generateContent access before selecting.',
          health,
        };
      }
      return {
        ...m,
        verifiedInCatalog: true,
        availability: 'available',
        discoveredInApi: true,
        health,
      };
    }

    if (!m.verifiedInCatalog) {
      return {
        ...m,
        availability: 'unavailable',
        discoveredInApi: false,
        reason: 'Not returned by Google AI models.list() on the configured API key.',
        health,
      };
    }

    return {
      ...m,
      discoveredInApi: false,
      health,
    };
  });

  return {
    ...base,
    gemini: {
      ...base.gemini,
      models: updatedModels,
      discoveredModels: discovery.discoveredModels,
      ...(discovery.error ? { discoveryError: discovery.error } : {}),
    },
  };
}

export type GeminiProbeFn = (params: {
  model: string;
  signal: AbortSignal;
}) => Promise<void>;

async function defaultGeminiProbe(params: {
  model: string;
  signal: AbortSignal;
}): Promise<void> {
  const apiKey = process.env.GEMINI_API_KEY?.trim();
  if (!apiKey) {
    throw new AIServiceError({
      message: 'GEMINI_API_KEY is not configured on the server.',
      code: 'unconfigured',
      provider: 'gemini',
      model: params.model,
      statusCode: 503,
      retryable: false,
    });
  }

  const ai = new GoogleGenAI({
    apiKey,
    httpOptions: {
      headers: {
        'User-Agent': 'aistudio-build',
      },
    },
  });

  if (typeof ai.models.get === 'function') {
    await ai.models.get({ model: params.model });
  }

  const useLowThinking =
    params.model.startsWith('gemini-4-') ||
    /^gemini-3\.[5-8]-flash(?:-lite)?$/.test(params.model);

  await ai.models.generateContent({
    model: params.model,
    contents: 'Return JSON {"ok":true}',
    config: {
      ...(params.model.startsWith('gemini-4-') ? {} : { temperature: 0 }),
      ...(useLowThinking ? { thinkingConfig: { thinkingLevel: ThinkingLevel.LOW } } : {}),
      maxOutputTokens: 32,
      responseMimeType: 'application/json',
      abortSignal: params.signal,
    },
  });
}

export async function testProviderConnection(params: {
  provider: 'gemini' | 'openai';
  model?: string;
  uid?: string;
  geminiProbeFn?: GeminiProbeFn;
}): Promise<AIProviderTestResult> {
  const testedAtIso = new Date().toISOString();
  const startedAt = Date.now();

  if (params.provider === 'openai') {
    const cgStatus = getChatGPTAccountStatus(params.uid);
    if (!cgStatus.configured) {
      return {
        ok: false,
        provider: 'openai',
        model: params.model || 'chatgpt-oauth',
        status: 'unavailable',
        latencyMs: Date.now() - startedAt,
        testedAtIso,
        message: cgStatus.message,
        errorCode: 'chatgpt_oauth_unconfigured',
        verifiedByLiveApi: false,
      };
    }
    if (!cgStatus.connected) {
      return {
        ok: false,
        provider: 'openai',
        model: params.model || 'chatgpt-oauth',
        status: 'unavailable',
        latencyMs: Date.now() - startedAt,
        testedAtIso,
        message: 'ChatGPT Account is not signed in yet. Connect via official OAuth PKCE first.',
        errorCode: 'chatgpt_oauth_not_connected',
        verifiedByLiveApi: false,
      };
    }
    return {
      ok: true,
      provider: 'openai',
      model: params.model || 'chatgpt-oauth',
      status: 'connected',
      latencyMs: Date.now() - startedAt,
      testedAtIso,
      message: cgStatus.message,
      verifiedByLiveApi: true,
    };
  }

  const targetModel = (params.model || 'gemini-4-hydrogen').trim();
  const isKnownOrCatalog = isAllowedModel('gemini', targetModel) || isGeminiModelInCatalog(targetModel);
  if (!isKnownOrCatalog) {
    return {
      ok: false,
      provider: 'gemini',
      model: targetModel,
      status: 'unavailable',
      latencyMs: Date.now() - startedAt,
      testedAtIso,
      message: `Model "${targetModel}" is not in PaceFlow's supported Gemini model catalog.`,
      errorCode: 'unsupported_model',
      verifiedByLiveApi: false,
    };
  }

  if (!process.env.GEMINI_API_KEY?.trim() && !params.geminiProbeFn) {
    const msg = 'GEMINI_API_KEY is not configured on the server.';
    liveModelProbeCache.set(targetModel, {
      availability: 'unavailable',
      testedAtIso,
      message: msg,
      verifiedByLiveApi: false,
    });
    return {
      ok: false,
      provider: 'gemini',
      model: targetModel,
      status: 'unavailable',
      latencyMs: Date.now() - startedAt,
      testedAtIso,
      message: msg,
      errorCode: 'unconfigured',
      verifiedByLiveApi: false,
    };
  }

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 12000);
  try {
    const probe = params.geminiProbeFn ?? defaultGeminiProbe;
    await probe({ model: targetModel, signal: controller.signal });
    const latencyMs = Date.now() - startedAt;
    const msg = `Connected to Gemini (${targetModel}) and verified generateContent JSON output.`;
    liveModelProbeCache.set(targetModel, {
      availability: 'available',
      testedAtIso,
      message: msg,
      verifiedByLiveApi: true,
    });
    recordGeminiModelAttemptOutcome({
      model: targetModel,
      ok: true,
      source: 'connection_test',
      latencyMs,
      message: msg,
    });
    return {
      ok: true,
      provider: 'gemini',
      model: targetModel,
      status: 'connected',
      latencyMs,
      testedAtIso,
      message: msg,
      httpStatus: 200,
      verifiedByLiveApi: true,
    };
  } catch (err) {
    const latencyMs = Date.now() - startedAt;
    const normalized = normalizeProviderError(err, 'gemini', targetModel, 1);
    const diag = normalized.diagnostics;
    const classification = diag?.quotaClassification;
    const isCreditOrBilling =
      classification === 'billing_restriction' ||
      normalized.code === 'unconfigured' ||
      diag?.httpStatus === 402;
    const isNotFound =
      diag?.httpStatus === 404 || classification === 'model_unavailable';
    const isUnavailable =
      isNotFound ||
      diag?.httpStatus === 503 ||
      diag?.httpStatus === 429 ||
      classification === 'daily_quota';

    const cachedAvailability: GeminiModelAvailability = isCreditOrBilling
      ? 'requires_paid_key'
      : isNotFound
      ? 'unavailable'
      : isAllowedModel('gemini', targetModel)
      ? 'available'
      : 'unavailable';

    const cleanMessage = sanitizeSecretText(normalized.message);
    liveModelProbeCache.set(targetModel, {
      availability: cachedAvailability,
      testedAtIso,
      message: cleanMessage,
      verifiedByLiveApi: false,
    });
    recordGeminiModelAttemptOutcome({
      model: targetModel,
      ok: false,
      source: 'connection_test',
      latencyMs,
      message: cleanMessage,
      error: normalized,
    });

    return {
      ok: false,
      provider: 'gemini',
      model: targetModel,
      status: isCreditOrBilling || isUnavailable ? 'unavailable' : 'error',
      latencyMs,
      testedAtIso,
      message: cleanMessage,
      httpStatus: diag?.httpStatus ?? normalized.statusCode,
      errorCode: normalized.code,
      ...(diag ? { diagnostics: diag } : {}),
      verifiedByLiveApi: false,
    };
  } finally {
    clearTimeout(timer);
  }
}

export function getAllAllowedGeminiModelsForDiagnostics(): readonly string[] {
  return ALLOWED_MODELS.gemini;
}
