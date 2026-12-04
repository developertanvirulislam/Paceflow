import { MODEL_PRICING_USD_PER_1M } from './config.ts';
import type { AIErrorCode, AIExecutionMeta, AIProviderId, AITaskType } from './types.ts';

export interface AIUsageLogRecord {
  requestId: string;
  taskType: AITaskType;
  provider: AIProviderId;
  model: string;
  inputTokens: number;
  outputTokens: number;
  totalTokens: number;
  estimatedCostUsd: number;
  latencyMs: number;
  attempts: number;
  usedFallback: boolean;
  success: boolean;
  errorCode?: AIErrorCode;
  timestamp: string;
}

export function calculateEstimatedCostUsd(
  model: string,
  inputTokens: number,
  outputTokens: number
): number {
  const pricing = MODEL_PRICING_USD_PER_1M[model] ?? { input: 0.5, output: 1.5 };
  const cost =
    (Math.max(0, inputTokens) / 1_000_000) * pricing.input +
    (Math.max(0, outputTokens) / 1_000_000) * pricing.output;
  return Number(cost.toFixed(6));
}

class AIUsageTracker {
  private readonly maxLogs = 500;
  private readonly logs: AIUsageLogRecord[] = [];

  recordSuccess(meta: AIExecutionMeta): void {
    const entry: AIUsageLogRecord = {
      requestId: meta.requestId,
      taskType: meta.taskType,
      provider: meta.provider,
      model: meta.model,
      inputTokens: meta.usage.inputTokens,
      outputTokens: meta.usage.outputTokens,
      totalTokens: meta.usage.totalTokens,
      estimatedCostUsd: meta.usage.estimatedCostUsd,
      latencyMs: meta.latencyMs,
      attempts: meta.attempts,
      usedFallback: meta.usedFallback,
      success: true,
      timestamp: meta.timestamp,
    };
    this.pushEntry(entry);
    console.info('[AI Telemetry]', JSON.stringify(entry));
  }

  recordFailure(params: {
    requestId: string;
    taskType: AITaskType;
    provider: AIProviderId;
    model: string;
    latencyMs: number;
    attempts: number;
    usedFallback: boolean;
    errorCode: AIErrorCode;
  }): void {
    const entry: AIUsageLogRecord = {
      requestId: params.requestId,
      taskType: params.taskType,
      provider: params.provider,
      model: params.model,
      inputTokens: 0,
      outputTokens: 0,
      totalTokens: 0,
      estimatedCostUsd: 0,
      latencyMs: params.latencyMs,
      attempts: params.attempts,
      usedFallback: params.usedFallback,
      success: false,
      errorCode: params.errorCode,
      timestamp: new Date().toISOString(),
    };
    this.pushEntry(entry);
    console.warn('[AI Telemetry Error]', JSON.stringify(entry));
  }

  private pushEntry(entry: AIUsageLogRecord): void {
    this.logs.unshift(entry);
    if (this.logs.length > this.maxLogs) {
      this.logs.length = this.maxLogs;
    }
  }

  getSummary() {
    let totalInputTokens = 0;
    let totalOutputTokens = 0;
    let totalEstimatedCostUsd = 0;
    let successCount = 0;
    let failureCount = 0;
    let latencySum = 0;

    const byProvider: Record<
      string,
      { requests: number; tokens: number; estimatedCostUsd: number }
    > = {};
    const byTaskType: Record<
      string,
      { requests: number; tokens: number; estimatedCostUsd: number }
    > = {};

    for (const log of this.logs) {
      if (log.success) successCount++;
      else failureCount++;

      totalInputTokens += log.inputTokens;
      totalOutputTokens += log.outputTokens;
      totalEstimatedCostUsd += log.estimatedCostUsd;
      latencySum += log.latencyMs;

      const pStat = byProvider[log.provider] ?? {
        requests: 0,
        tokens: 0,
        estimatedCostUsd: 0,
      };
      pStat.requests++;
      pStat.tokens += log.totalTokens;
      pStat.estimatedCostUsd = Number((pStat.estimatedCostUsd + log.estimatedCostUsd).toFixed(6));
      byProvider[log.provider] = pStat;

      const tStat = byTaskType[log.taskType] ?? {
        requests: 0,
        tokens: 0,
        estimatedCostUsd: 0,
      };
      tStat.requests++;
      tStat.tokens += log.totalTokens;
      tStat.estimatedCostUsd = Number((tStat.estimatedCostUsd + log.estimatedCostUsd).toFixed(6));
      byTaskType[log.taskType] = tStat;
    }

    const totalRequests = this.logs.length;
    return {
      totalRequests,
      successCount,
      failureCount,
      totalInputTokens,
      totalOutputTokens,
      totalTokens: totalInputTokens + totalOutputTokens,
      totalEstimatedCostUsd: Number(totalEstimatedCostUsd.toFixed(6)),
      avgLatencyMs: totalRequests > 0 ? Math.round(latencySum / totalRequests) : 0,
      byProvider,
      byTaskType,
      recentExecutions: this.logs.slice(0, 25),
    };
  }
}

export const usageTracker = new AIUsageTracker();
