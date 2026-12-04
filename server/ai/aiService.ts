import { randomUUID } from 'crypto';
import { z } from 'zod';
import { AnthropicAdapter } from './adapters/anthropicAdapter.ts';
import { GeminiAdapter } from './adapters/geminiAdapter.ts';
import { OpenAIAdapter } from './adapters/openaiAdapter.ts';
import { ALLOWED_MODELS } from './config.ts';
import {
  getGeminiModelDisplayName,
  recordGeminiModelAttemptOutcome,
} from './providers.ts';
import { withTimeoutAndRetry } from './resilience.ts';
import { AIModelRouter } from './router.ts';
import { calculateEstimatedCostUsd, usageTracker } from './telemetry.ts';
import {
  type AdapterResult,
  type AIExecutionEvent,
  type AIExecutionMeta,
  type AIProviderAdapter,
  type AIProviderId,
  type AIResponse,
  AIServiceError,
  type AITaskType,
  type ChatTurn,
  type ExecutionOptions,
} from './types.ts';
import { parseAndValidateJson } from './validation.ts';

export class MultiProviderAIService {
  private readonly router: AIModelRouter;

  constructor(adapters: AIProviderAdapter[]) {
    this.router = new AIModelRouter(adapters);
  }

  getCapabilities() {
    const providers = this.router.getConfiguredProviders();
    const providerStatus = this.router.getProviderStatus();
    return {
      providers,
      providerStatus,
      activeProviders: (Object.keys(providerStatus) as AIProviderId[]).filter(
        (id) => providerStatus[id].status === 'active'
      ),
      disabledProviders: (Object.keys(providerStatus) as AIProviderId[]).filter(
        (id) => providerStatus[id].status === 'disabled'
      ),
      anyConfigured: Object.values(providers).some(Boolean),
      allowedModels: {
        gemini: ALLOWED_MODELS.gemini,
      },
      routing: this.router.describeActiveRouting(),
    };
  }

  getUsageSummary() {
    return usageTracker.getSummary();
  }

  async generateText(params: {
    taskType: AITaskType;
    systemInstruction?: string;
    prompt: string;
    options?: ExecutionOptions;
  }): Promise<AIResponse<string>> {
    return this.executeWithFallback(
      params.taskType,
      params.options,
      async (adapter, model, temperature, signal) =>
        adapter.generateText({
          model,
          systemInstruction: params.systemInstruction,
          prompt: params.prompt,
          temperature,
          maxOutputTokens: params.options?.maxOutputTokens,
          signal,
        })
    );
  }

  async generateStructured<T>(params: {
    taskType: AITaskType;
    schemaName: string;
    jsonSchema: Record<string, unknown>;
    zodSchema: z.ZodType<T>;
    systemInstruction: string;
    prompt: string;
    options?: ExecutionOptions;
  }): Promise<AIResponse<T>> {
    return this.executeWithFallback<T>(
      params.taskType,
      params.options,
      async (adapter, model, temperature, signal) => {
        const rawResult = await adapter.generateStructuredJSON<unknown>({
          model,
          schemaName: params.schemaName,
          jsonSchema: params.jsonSchema,
          systemInstruction: params.systemInstruction,
          prompt: params.prompt,
          temperature,
          maxOutputTokens: params.options?.maxOutputTokens,
          signal,
        });

        const validated = parseAndValidateJson(
          rawResult.value,
          params.zodSchema,
          adapter.providerId,
          model
        );

        return {
          value: validated,
          rawText: rawResult.rawText,
          inputTokens: rawResult.inputTokens,
          outputTokens: rawResult.outputTokens,
        };
      }
    );
  }

  async chat(params: {
    taskType?: AITaskType;
    systemInstruction: string;
    history: ChatTurn[];
    message: string;
    options?: ExecutionOptions;
  }): Promise<AIResponse<string>> {
    const taskType = params.taskType ?? 'coach_chat';
    return this.executeWithFallback(
      taskType,
      params.options,
      async (adapter, model, temperature, signal) =>
        adapter.chat({
          model,
          systemInstruction: params.systemInstruction,
          history: params.history,
          message: params.message,
          temperature,
          maxOutputTokens: params.options?.maxOutputTokens,
          signal,
        })
    );
  }

  private async executeWithFallback<T>(
    taskType: AITaskType,
    options: ExecutionOptions | undefined,
    runner: (
      adapter: AIProviderAdapter,
      model: string,
      temperature: number,
      signal: AbortSignal
    ) => Promise<AdapterResult<T>>
  ): Promise<AIResponse<T>> {
    const requestId = randomUUID();
    const plan = this.router.resolveRouteCandidates(taskType, options);
    const executionTrace: AIExecutionEvent[] = [];
    const triedModels: string[] = [];
    let lastError: AIServiceError | null = null;
    let totalAttempts = 0;

    const emitEvent = async (event: Omit<AIExecutionEvent, 'timestamp'>) => {
      const fullEvent: AIExecutionEvent = {
        ...event,
        timestamp: new Date().toISOString(),
      };
      executionTrace.push(fullEvent);
      if (options?.onExecutionEvent) {
        try {
          await options.onExecutionEvent(fullEvent);
        } catch {
          // Never fail AI execution because a progress listener threw
        }
      }
    };

    const runnableCandidates = plan.candidates.filter((c) => Boolean(this.router.getAdapter(c.provider)));
    const seenCandidateKeys = new Set<string>();

    const formatDiagHint = (err: AIServiceError): string => {
      const diag = err.diagnostics;
      const status = diag?.httpStatus ?? err.statusCode;
      const qClass = diag?.quotaClassification;
      if (qClass === 'billing_restriction') return `${status || 429} · billing/credit limit`;
      if (qClass === 'daily_quota') return `${status || 429} · daily quota`;
      if (qClass === 'tpm_limit') return `${status || 429} · TPM limit`;
      if (qClass === 'rpm_limit') return `${status || 429} · RPM limit`;
      if (qClass === 'model_unavailable') return `${status || 404} · unavailable`;
      if (qClass === 'temporary_overload') return `${status || 503} · overloaded`;
      if (qClass === 'timeout') return 'timeout';
      return String(status || err.code);
    };

    for (let idx = 0; idx < runnableCandidates.length; idx++) {
      if (options?.signal?.aborted) {
        throw new AIServiceError({
          message: 'Planning request was aborted before completion.',
          code: 'timeout',
          statusCode: 504,
          retryable: false,
          executionTrace,
        });
      }
      const candidate = runnableCandidates[idx];
      const candidateKey = `${candidate.provider}:${candidate.model}`;
      if (seenCandidateKeys.has(candidateKey)) {
        continue;
      }
      seenCandidateKeys.add(candidateKey);

      const adapter = this.router.getAdapter(candidate.provider);
      if (!adapter) continue;

      const usedFallback = triedModels.length > 0;
      const modelLabel =
        candidate.provider === 'gemini'
          ? getGeminiModelDisplayName(candidate.model)
          : candidate.model;
      triedModels.push(candidate.model);

      if (usedFallback) {
        const prevModel = triedModels[triedModels.length - 2] || candidate.model;
        await emitEvent({
          stage: 'switching_fallback',
          provider: candidate.provider,
          model: prevModel,
          fallbackModel: candidate.model,
          attempt: 1,
          maxRetries: plan.maxRetries,
          message: `Switching to ${modelLabel}...`,
        });
      }

      const startedAt = Date.now();
      let candidateAttempts = 0;

      try {
        const { result, attempts } = await withTimeoutAndRetry(
          (signal) => runner(adapter, candidate.model, plan.temperature, signal),
          {
            provider: candidate.provider,
            model: candidate.model,
            timeoutMs: plan.timeoutMs,
            maxRetries: plan.maxRetries,
            backoffBaseMs: options?.backoffBaseMs,
            signal: options?.signal,
            onAttemptStart: async ({ attempt }) => {
              candidateAttempts = attempt;
              if (attempt === 1) {
                await emitEvent({
                  stage: 'attempt_start',
                  provider: candidate.provider,
                  model: candidate.model,
                  attempt,
                  maxRetries: plan.maxRetries,
                  message: usedFallback
                    ? `Executing fallback ${modelLabel}...`
                    : `Running ${modelLabel}...`,
                });
              }
            },
            onAttemptError: async ({ error }) => {
              if (candidate.provider === 'gemini') {
                recordGeminiModelAttemptOutcome({
                  model: candidate.model,
                  ok: false,
                  source: 'generation',
                  latencyMs: Date.now() - startedAt,
                  taskType,
                  error,
                });
              }
            },
            onRetry: async ({ attempt, maxRetries, delayMs, error }) => {
              await emitEvent({
                stage: 'retrying',
                provider: candidate.provider,
                model: candidate.model,
                attempt,
                maxRetries,
                errorCode: error.code,
                statusCode: error.statusCode,
                delayMs,
                ...(error.diagnostics ? { diagnostics: error.diagnostics } : {}),
                message: `Retrying: ${attempt}/${maxRetries} (${modelLabel} · ${formatDiagHint(error)})`,
              });
            },
          }
        );

        totalAttempts += attempts;
        const latencyMs = Date.now() - startedAt;
        const inputTokens = result.inputTokens || 0;
        const outputTokens = result.outputTokens || 0;
        const totalTokens = inputTokens + outputTokens;
        const estimatedCostUsd = calculateEstimatedCostUsd(
          candidate.model,
          inputTokens,
          outputTokens
        );

        if (candidate.provider === 'gemini') {
          recordGeminiModelAttemptOutcome({
            model: candidate.model,
            ok: true,
            source: 'generation',
            latencyMs,
            taskType,
            message: `${taskType} succeeded via ${candidate.model} in ${latencyMs}ms.`,
          });
        }

        if (usedFallback) {
          await emitEvent({
            stage: 'fallback_succeeded',
            provider: candidate.provider,
            model: candidate.model,
            fallbackModel: candidate.model,
            attempt: attempts,
            maxRetries: plan.maxRetries,
            message: `Fallback ${modelLabel} succeeded (attempt ${attempts}).`,
          });
        }

        const meta: AIExecutionMeta = {
          requestId,
          taskType,
          provider: candidate.provider,
          model: candidate.model,
          latencyMs,
          attempts: totalAttempts,
          usedFallback,
          attemptedModels: [...triedModels],
          usage: {
            inputTokens,
            outputTokens,
            totalTokens,
            estimatedCostUsd,
          },
          timestamp: new Date().toISOString(),
          executionTrace,
        };

        usageTracker.recordSuccess(meta);
        return { data: result.value, meta };
      } catch (err) {
        if (options?.signal?.aborted) {
          throw new AIServiceError({
            message: 'Planning request timed out or was cancelled.',
            code: 'timeout',
            provider: candidate.provider,
            model: candidate.model,
            statusCode: 504,
            retryable: false,
            executionTrace,
            cause: err,
          });
        }
        const normalized =
          err instanceof AIServiceError
            ? err
            : new AIServiceError({
                message: err instanceof Error ? err.message : 'AI provider call failed.',
                code: 'server_error',
                provider: candidate.provider,
                model: candidate.model,
                cause: err,
              });

        const attemptsForCandidate = Math.max(1, candidateAttempts);
        totalAttempts += attemptsForCandidate;
        lastError = normalized;

        usageTracker.recordFailure({
          requestId,
          taskType,
          provider: candidate.provider,
          model: candidate.model,
          latencyMs: Date.now() - startedAt,
          attempts: totalAttempts,
          usedFallback,
          errorCode: normalized.code,
        });

        // Do not retry or fail over on permanent request, auth, billing, or shared project-wide quota exhaustion
        if (
          normalized.code === 'bad_request' ||
          normalized.code === 'auth_error' ||
          normalized.code === 'unconfigured' ||
          normalized.diagnostics?.sharesProjectQuota === true
        ) {
          await emitEvent({
            stage: 'failed',
            provider: candidate.provider,
            model: candidate.model,
            attempt: attemptsForCandidate,
            maxRetries: plan.maxRetries,
            errorCode: normalized.code,
            statusCode: normalized.statusCode,
            ...(normalized.diagnostics ? { diagnostics: normalized.diagnostics } : {}),
            message: normalized.message,
          });
          throw new AIServiceError({
            message: normalized.message,
            code: normalized.code,
            provider: normalized.provider,
            model: normalized.model,
            statusCode: normalized.statusCode,
            retryable: false,
            executionTrace,
            ...(normalized.diagnostics ? { diagnostics: normalized.diagnostics } : {}),
            cause: normalized,
          });
        }

        const hasNextCandidate = idx + 1 < runnableCandidates.length;
        if (triedModels.length === 1 && hasNextCandidate) {
          await emitEvent({
            stage: 'primary_exhausted',
            provider: candidate.provider,
            model: candidate.model,
            attempt: attemptsForCandidate,
            maxRetries: plan.maxRetries,
            errorCode: normalized.code,
            statusCode: normalized.statusCode,
            ...(normalized.diagnostics ? { diagnostics: normalized.diagnostics } : {}),
            message: `Primary model exhausted (${modelLabel} · ${formatDiagHint(normalized)}).`,
          });
        } else if (!hasNextCandidate) {
          if (runnableCandidates.length === 1) {
            const skippedMsg =
              plan.skippedFallbacks.length > 0
                ? ` Configured fallback skipped (${plan.skippedFallbacks
                    .map((s) => `${s.model}: ${s.reason}`)
                    .join('; ')}).`
                : ' No fallback model was configured.';
            await emitEvent({
              stage: 'no_fallback_configured',
              provider: candidate.provider,
              model: candidate.model,
              attempt: attemptsForCandidate,
              maxRetries: plan.maxRetries,
              errorCode: normalized.code,
              statusCode: normalized.statusCode,
              ...(normalized.diagnostics ? { diagnostics: normalized.diagnostics } : {}),
              message: `${modelLabel} failed (${formatDiagHint(normalized)}).${skippedMsg} Existing schedule was preserved.`,
            });
          } else {
            await emitEvent({
              stage: 'failed',
              provider: candidate.provider,
              model: candidate.model,
              attempt: attemptsForCandidate,
              maxRetries: plan.maxRetries,
              errorCode: normalized.code,
              statusCode: normalized.statusCode,
              ...(normalized.diagnostics ? { diagnostics: normalized.diagnostics } : {}),
              message: `Fallback model ${modelLabel} also failed (${formatDiagHint(normalized)}).`,
            });
          }
        } else {
          await emitEvent({
            stage: 'failed',
            provider: candidate.provider,
            model: candidate.model,
            attempt: attemptsForCandidate,
            maxRetries: plan.maxRetries,
            errorCode: normalized.code,
            statusCode: normalized.statusCode,
            ...(normalized.diagnostics ? { diagnostics: normalized.diagnostics } : {}),
            message: `Fallback model ${modelLabel} failed (${formatDiagHint(normalized)}); trying next model.`,
          });
        }
      }
    }

    if (lastError) {
      const baseCleanMsg = lastError.message.replace(/\s*Retrying with backoff or fallback model\.?/gi, '').trim();
      const summaryMessage =
        triedModels.length <= 1
          ? `${baseCleanMsg} ${
              plan.skippedFallbacks.length > 0
                ? `Fallback model unavailable (${plan.skippedFallbacks
                    .map((s) => `${s.model}: ${s.reason}`)
                    .join('; ')}).`
                : 'No fallback model configured — existing schedule was preserved.'
            }`.trim()
          : `Primary (${triedModels[0]}) and fallback (${triedModels.slice(1).join(', ')}) failed after ${totalAttempts} attempts. Last error: ${baseCleanMsg}`;

      throw new AIServiceError({
        message: summaryMessage,
        code: lastError.code,
        provider: lastError.provider,
        model: lastError.model,
        statusCode: lastError.statusCode,
        retryable: false,
        executionTrace,
        ...(lastError.diagnostics ? { diagnostics: lastError.diagnostics } : {}),
        cause: lastError,
      });
    }

    throw new AIServiceError({
      message: 'All configured AI providers failed to complete the request.',
      code: 'server_error',
      statusCode: 502,
      executionTrace,
    });
  }
}

export const aiService = new MultiProviderAIService([
  new GeminiAdapter(),
  new AnthropicAdapter(),
  new OpenAIAdapter(),
]);

export type { AIProviderId, AITaskType, ExecutionOptions };
