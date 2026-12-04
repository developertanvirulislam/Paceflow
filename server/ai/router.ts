import {
  ALLOWED_MODELS,
  DEFAULT_TASK_ROUTES,
  getRuntimeAIConfig,
  isAllowedModel,
  isProviderEnabled,
  parseRouteOverride,
  PROVIDER_DISABLED_REASONS,
} from './config.ts';
import {
  isGeminiModelEligibleForFallback,
  isGeminiModelInCatalog,
  isGeminiModelLiveVerified,
} from './providers.ts';
import {
  type AIProviderAdapter,
  type AIProviderId,
  AIServiceError,
  type AITaskType,
  type ExecutionOptions,
  type ModelRouteCandidate,
} from './types.ts';

export class AIModelRouter {
  private readonly adapters: Map<AIProviderId, AIProviderAdapter>;

  constructor(adapters: AIProviderAdapter[]) {
    this.adapters = new Map(adapters.map((a) => [a.providerId, a]));
  }

  getAdapter(provider: AIProviderId): AIProviderAdapter | undefined {
    if (!isProviderEnabled(provider)) return undefined;
    return this.adapters.get(provider);
  }

  getConfiguredProviders(): Record<AIProviderId, boolean> {
    return {
      gemini: isProviderEnabled('gemini') && Boolean(this.adapters.get('gemini')?.isConfigured()),
      anthropic: false,
      openai: false,
    };
  }

  getProviderStatus(): Record<
    AIProviderId,
    { enabled: boolean; configured: boolean; status: 'active' | 'disabled' | 'unconfigured'; reason?: string }
  > {
    const geminiConfigured =
      isProviderEnabled('gemini') && Boolean(this.adapters.get('gemini')?.isConfigured());
    return {
      gemini: {
        enabled: isProviderEnabled('gemini'),
        configured: geminiConfigured,
        status: !isProviderEnabled('gemini')
          ? 'disabled'
          : geminiConfigured
          ? 'active'
          : 'unconfigured',
      },
      anthropic: {
        enabled: isProviderEnabled('anthropic'),
        configured: false,
        status: 'disabled',
        reason: PROVIDER_DISABLED_REASONS.anthropic ?? 'disabled',
      },
      openai: {
        enabled: isProviderEnabled('openai'),
        configured: false,
        status: 'disabled',
        reason: PROVIDER_DISABLED_REASONS.openai ?? 'disabled',
      },
    };
  }

  resolveRouteCandidates(
    taskType: AITaskType,
    options: ExecutionOptions = {}
  ): {
    candidates: ModelRouteCandidate[];
    timeoutMs: number;
    maxRetries: number;
    temperature: number;
    enableFallback: boolean;
    explicitFallbackRequested: boolean;
    skippedFallbacks: Array<{ model: string; reason: string }>;
  } {
    const route = DEFAULT_TASK_ROUTES[taskType];
    const runtime = getRuntimeAIConfig();
    const candidates: ModelRouteCandidate[] = [];
    const skippedFallbacks: Array<{ model: string; reason: string }> = [];
    const explicitFallbackRequested = options.fallbackModels !== undefined;

    const isModelRunnable = (provider: AIProviderId, model: string): boolean => {
      if (isAllowedModel(provider, model)) return true;
      if (provider === 'gemini') return isGeminiModelLiveVerified(model);
      return false;
    };

    const getFallbackEligibility = (
      provider: AIProviderId,
      model: string
    ): { eligible: boolean; reason?: string } => {
      if (provider === 'gemini') {
        return isGeminiModelEligibleForFallback(model);
      }
      return isModelRunnable(provider, model)
        ? { eligible: true }
        : { eligible: false, reason: 'Unsupported model' };
    };

    const pushUnique = (c: ModelRouteCandidate | null | undefined) => {
      if (!c) return;
      if (!isProviderEnabled(c.provider)) return;
      const adapter = this.adapters.get(c.provider);
      if (!adapter || !adapter.isConfigured()) return;
      if (!candidates.some((x) => x.provider === c.provider && x.model === c.model)) {
        candidates.push(c);
      }
    };

    // 1. Optional validated caller override (skip disabled providers without attempting auth)
    if (options.preferredProvider || options.preferredModel) {
      const targetProvider = options.preferredProvider ?? route.primary.provider;
      if (isProviderEnabled(targetProvider)) {
        const targetModel =
          options.preferredModel ??
          (targetProvider === route.primary.provider
            ? route.primary.model
            : ALLOWED_MODELS[targetProvider]?.[0]);

        if (!targetModel || !isModelRunnable(targetProvider, targetModel)) {
          const isUnverifiedCandidate =
            targetProvider === 'gemini' && Boolean(targetModel) && isGeminiModelInCatalog(targetModel!);
          throw new AIServiceError({
            message: isUnverifiedCandidate
              ? `Gemini model "${targetModel}" has not passed live availability verification for this account. Run Test Connection in AI Provider Settings first or choose a verified Gemini model.`
              : `Unsupported model "${targetModel}" for provider "${targetProvider}".`,
            code: 'bad_request',
            provider: targetProvider,
            model: targetModel,
            statusCode: 400,
            retryable: false,
          });
        }

        const adapter = this.adapters.get(targetProvider);
        if (!adapter?.isConfigured()) {
          throw new AIServiceError({
            message: `Requested AI provider "${targetProvider}" is not configured on the server.`,
            code: 'unconfigured',
            provider: targetProvider,
            model: targetModel,
            statusCode: 400,
            retryable: false,
          });
        }

        pushUnique({ provider: targetProvider, model: targetModel });
      } else if (options.strictProviderSelection && options.preferredProvider) {
        const disabledReason =
          PROVIDER_DISABLED_REASONS[targetProvider] ||
          `AI provider "${targetProvider}" is disabled on the server.`;
        throw new AIServiceError({
          message: `Selected AI provider "${targetProvider}" is unavailable: ${disabledReason}`,
          code: 'provider_unavailable',
          provider: targetProvider,
          statusCode: 400,
          retryable: false,
        });
      } else {
        console.info(`[AI Router] Skipped disabled preferredProvider="${targetProvider}"; using active Gemini route.`);
      }
    }

    if (explicitFallbackRequested) {
      // Ensure a single primary model exists if preferredProvider was omitted or disabled
      if (candidates.length === 0) {
        pushUnique(parseRouteOverride(taskType) ?? route.primary);
      }

      // 1b. User-configured fallback models ONLY (respect [] = no automatic fallback)
      if (runtime.enableFallback && Array.isArray(options.fallbackModels)) {
        const targetProvider =
          options.preferredProvider && isProviderEnabled(options.preferredProvider)
            ? options.preferredProvider
            : route.primary.provider;
        for (const rawModel of options.fallbackModels) {
          const cleanModel = String(rawModel || '').trim();
          if (!cleanModel) continue;
          if (candidates.some((c) => c.provider === targetProvider && c.model === cleanModel)) {
            skippedFallbacks.push({ model: cleanModel, reason: 'Matches already queued model' });
            continue;
          }
          const eligibility = getFallbackEligibility(targetProvider, cleanModel);
          if (!eligibility.eligible) {
            skippedFallbacks.push({
              model: cleanModel,
              reason: eligibility.reason || 'Unavailable for fallback',
            });
            continue;
          }
          pushUnique({ provider: targetProvider, model: cleanModel });
        }
      }
    } else {
      // 2. Environment-based route override (disabled providers ignored inside parseRouteOverride)
      pushUnique(parseRouteOverride(taskType));

      // 3. Preserve fast mode behavior for coach_chat (Gemini only while others are disabled)
      if (taskType === 'coach_chat' && options.speedMode === 'fast') {
        pushUnique({ provider: 'gemini', model: 'gemini-3.1-flash-lite' });
      }

      // 4. Default primary & fallback chain (skip unavailable/404 or duplicate candidates)
      pushUnique(route.primary);
      if (runtime.enableFallback) {
        for (const fb of route.fallbacks) {
          const eligibility = getFallbackEligibility(fb.provider, fb.model);
          if (!eligibility.eligible) {
            skippedFallbacks.push({
              model: fb.model,
              reason: eligibility.reason || 'Unavailable for fallback',
            });
            continue;
          }
          pushUnique(fb);
        }
      }
    }

    // 5. Last-resort sweep across enabled configured providers only
    if (candidates.length === 0) {
      for (const providerId of ['gemini', 'openai', 'anthropic'] as const) {
        if (!isProviderEnabled(providerId)) continue;
        const adapter = this.adapters.get(providerId);
        if (adapter?.isConfigured()) {
          pushUnique({ provider: providerId, model: ALLOWED_MODELS[providerId][0] });
        }
      }
    }

    if (candidates.length === 0) {
      throw new AIServiceError({
        message: 'No enabled AI providers are configured on the server. Set GEMINI_API_KEY.',
        code: 'unconfigured',
        statusCode: 500,
        retryable: false,
      });
    }

    return {
      candidates: runtime.enableFallback ? candidates : candidates.slice(0, 1),
      timeoutMs: options.timeoutMs ?? route.defaultTimeoutMs ?? runtime.defaultTimeoutMs,
      maxRetries: options.maxRetries ?? runtime.maxRetries,
      temperature: options.temperature ?? route.defaultTemperature,
      enableFallback: runtime.enableFallback,
      explicitFallbackRequested,
      skippedFallbacks,
    };
  }

  describeActiveRouting(): Record<
    AITaskType,
    {
      configuredCandidates: ModelRouteCandidate[];
      defaultPrimary: ModelRouteCandidate;
      timeoutMs: number;
    }
  > {
    const summary = {} as Record<
      AITaskType,
      {
        configuredCandidates: ModelRouteCandidate[];
        defaultPrimary: ModelRouteCandidate;
        timeoutMs: number;
      }
    >;

    for (const taskType of Object.keys(DEFAULT_TASK_ROUTES) as AITaskType[]) {
      const route = DEFAULT_TASK_ROUTES[taskType];
      let configuredCandidates: ModelRouteCandidate[] = [];
      try {
        configuredCandidates = this.resolveRouteCandidates(taskType).candidates;
      } catch {
        configuredCandidates = [];
      }
      summary[taskType] = {
        configuredCandidates,
        defaultPrimary: parseRouteOverride(taskType) ?? route.primary,
        timeoutMs: route.defaultTimeoutMs,
      };
    }

    return summary;
  }
}
