import type { AIProviderId, AITaskType, ModelRouteCandidate, ModelRouteConfig } from './types.ts';

export const PROVIDER_ENABLED: Record<AIProviderId, boolean> = {
  gemini: true,
  anthropic: false,
  openai: false,
};

export const PROVIDER_DISABLED_REASONS: Partial<Record<AIProviderId, string>> = {
  anthropic: 'temporarily_disabled',
  openai: 'globally_disabled',
};

export function isProviderEnabled(provider: AIProviderId): boolean {
  return PROVIDER_ENABLED[provider] === true;
}

export const ALLOWED_MODELS: Record<AIProviderId, readonly string[]> = {
  gemini: [
    'gemini-4-hydrogen',
    'gemini-3.1-flash-lite',
    'gemini-4-neon',
    'gemini-2.5-flash',
    'gemini-2.5-pro',
  ],
  anthropic: [
    'claude-sonnet-4-5',
    'claude-haiku-4-5',
    'claude-opus-4-1',
    'claude-3-7-sonnet-latest',
    'claude-3-5-haiku-latest',
  ],
  openai: [
    'gpt-4o',
    'gpt-4o-mini',
    'o3-mini',
    'gpt-4.1',
    'gpt-4.1-mini',
  ],
};

// Approximate USD cost per 1M tokens for server-side cost estimation
export const MODEL_PRICING_USD_PER_1M: Record<string, { input: number; output: number }> = {
  'gemini-4-hydrogen': { input: 0.3, output: 1.2 },
  'gemini-4-neon': { input: 1.25, output: 5.0 },
  'gemini-3.1-flash-lite': { input: 0.075, output: 0.3 },
  'gemini-2.5-flash': { input: 0.15, output: 0.6 },
  'gemini-2.5-pro': { input: 1.25, output: 5.0 },
  'claude-sonnet-4-5': { input: 3.0, output: 15.0 },
  'claude-haiku-4-5': { input: 0.8, output: 4.0 },
  'claude-opus-4-1': { input: 15.0, output: 75.0 },
  'claude-3-7-sonnet-latest': { input: 3.0, output: 15.0 },
  'claude-3-5-haiku-latest': { input: 0.8, output: 4.0 },
  'gpt-4o': { input: 2.5, output: 10.0 },
  'gpt-4o-mini': { input: 0.15, output: 0.6 },
  'o3-mini': { input: 1.1, output: 4.4 },
  'gpt-4.1': { input: 2.0, output: 8.0 },
  'gpt-4.1-mini': { input: 0.4, output: 1.6 },
};

export const DEFAULT_TASK_ROUTES: Record<AITaskType, ModelRouteConfig> = {
  daily_planning: {
    primary: { provider: 'gemini', model: 'gemini-4-hydrogen' },
    fallbacks: [
      { provider: 'gemini', model: 'gemini-2.5-flash' },
      { provider: 'gemini', model: 'gemini-2.5-pro' },
      { provider: 'gemini', model: 'gemini-3.1-flash-lite' },
    ],
    defaultTimeoutMs: 25000,
    defaultTemperature: 0.3,
  },
  weekly_planning: {
    primary: { provider: 'gemini', model: 'gemini-4-hydrogen' },
    fallbacks: [
      { provider: 'gemini', model: 'gemini-2.5-flash' },
      { provider: 'gemini', model: 'gemini-2.5-pro' },
      { provider: 'gemini', model: 'gemini-3.1-flash-lite' },
    ],
    defaultTimeoutMs: 30000,
    defaultTemperature: 0.3,
  },
  task_batching: {
    primary: { provider: 'gemini', model: 'gemini-4-hydrogen' },
    fallbacks: [
      { provider: 'gemini', model: 'gemini-2.5-flash' },
      { provider: 'gemini', model: 'gemini-2.5-pro' },
      { provider: 'gemini', model: 'gemini-3.1-flash-lite' },
    ],
    defaultTimeoutMs: 20000,
    defaultTemperature: 0.2,
  },
  reminder_knock: {
    primary: { provider: 'gemini', model: 'gemini-4-hydrogen' },
    fallbacks: [
      { provider: 'gemini', model: 'gemini-2.5-flash' },
      { provider: 'gemini', model: 'gemini-2.5-pro' },
      { provider: 'gemini', model: 'gemini-3.1-flash-lite' },
    ],
    defaultTimeoutMs: 12000,
    defaultTemperature: 0.6,
  },
  coach_chat: {
    primary: { provider: 'gemini', model: 'gemini-4-hydrogen' },
    fallbacks: [
      { provider: 'gemini', model: 'gemini-2.5-flash' },
      { provider: 'gemini', model: 'gemini-2.5-pro' },
      { provider: 'gemini', model: 'gemini-3.1-flash-lite' },
    ],
    defaultTimeoutMs: 20000,
    defaultTemperature: 0.5,
  },
  goal_decomposition: {
    primary: { provider: 'gemini', model: 'gemini-4-hydrogen' },
    fallbacks: [
      { provider: 'gemini', model: 'gemini-2.5-flash' },
      { provider: 'gemini', model: 'gemini-2.5-pro' },
      { provider: 'gemini', model: 'gemini-3.1-flash-lite' },
    ],
    defaultTimeoutMs: 25000,
    defaultTemperature: 0.3,
  },
  milestone_generation: {
    primary: { provider: 'gemini', model: 'gemini-4-hydrogen' },
    fallbacks: [
      { provider: 'gemini', model: 'gemini-2.5-flash' },
      { provider: 'gemini', model: 'gemini-2.5-pro' },
      { provider: 'gemini', model: 'gemini-3.1-flash-lite' },
    ],
    defaultTimeoutMs: 25000,
    defaultTemperature: 0.25,
  },
  task_generation: {
    primary: { provider: 'gemini', model: 'gemini-4-hydrogen' },
    fallbacks: [
      { provider: 'gemini', model: 'gemini-2.5-flash' },
      { provider: 'gemini', model: 'gemini-2.5-pro' },
      { provider: 'gemini', model: 'gemini-3.1-flash-lite' },
    ],
    defaultTimeoutMs: 25000,
    defaultTemperature: 0.3,
  },
  priority_analysis: {
    primary: { provider: 'gemini', model: 'gemini-4-hydrogen' },
    fallbacks: [
      { provider: 'gemini', model: 'gemini-2.5-flash' },
      { provider: 'gemini', model: 'gemini-2.5-pro' },
      { provider: 'gemini', model: 'gemini-3.1-flash-lite' },
    ],
    defaultTimeoutMs: 20000,
    defaultTemperature: 0.15,
  },
  missed_task_recovery: {
    primary: { provider: 'gemini', model: 'gemini-4-hydrogen' },
    fallbacks: [
      { provider: 'gemini', model: 'gemini-2.5-flash' },
      { provider: 'gemini', model: 'gemini-2.5-pro' },
      { provider: 'gemini', model: 'gemini-3.1-flash-lite' },
    ],
    defaultTimeoutMs: 25000,
    defaultTemperature: 0.3,
  },
  weekly_performance_review: {
    primary: { provider: 'gemini', model: 'gemini-4-hydrogen' },
    fallbacks: [
      { provider: 'gemini', model: 'gemini-2.5-flash' },
      { provider: 'gemini', model: 'gemini-2.5-pro' },
      { provider: 'gemini', model: 'gemini-3.1-flash-lite' },
    ],
    defaultTimeoutMs: 25000,
    defaultTemperature: 0.4,
  },
};

export interface RuntimeAIConfig {
  defaultTimeoutMs: number;
  maxRetries: number;
  enableFallback: boolean;
}

export function getRuntimeAIConfig(): RuntimeAIConfig {
  const rawTimeout = Number(process.env.AI_DEFAULT_TIMEOUT_MS);
  const rawRetries = Number(process.env.AI_MAX_RETRIES);
  const rawFallback = process.env.AI_ENABLE_FALLBACK;

  return {
    defaultTimeoutMs:
      Number.isFinite(rawTimeout) && rawTimeout >= 3000 && rawTimeout <= 120000
        ? Math.round(rawTimeout)
        : 25000,
    maxRetries:
      Number.isFinite(rawRetries) && rawRetries >= 0 && rawRetries <= 5
        ? Math.round(rawRetries)
        : 2,
    enableFallback: rawFallback !== 'false',
  };
}

export function parseRouteOverride(taskType: AITaskType): ModelRouteCandidate | null {
  const envKey = `AI_ROUTE_${taskType.toUpperCase()}`;
  const raw = process.env[envKey]?.trim();
  if (!raw) return null;

  const sepIdx = raw.indexOf(':');
  if (sepIdx <= 0) return null;
  const provider = raw.slice(0, sepIdx).trim() as AIProviderId;
  const model = raw.slice(sepIdx + 1).trim();

  if (provider !== 'gemini' && provider !== 'anthropic' && provider !== 'openai') {
    return null;
  }
  if (!isProviderEnabled(provider)) {
    return null;
  }
  if (!ALLOWED_MODELS[provider].includes(model)) {
    return null;
  }
  return { provider, model };
}

export function isAllowedModel(provider: AIProviderId, model: string): boolean {
  return ALLOWED_MODELS[provider]?.includes(model) ?? false;
}
