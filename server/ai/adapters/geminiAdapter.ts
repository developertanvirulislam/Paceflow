import { GoogleGenAI, ThinkingLevel } from '@google/genai';
import { isGeminiModelSelectableForExecution } from '../providers.ts';
import {
  type AdapterResult,
  type AIProviderAdapter,
  AIServiceError,
  type ChatGenerationParams,
  type StructuredGenerationParams,
  type TextGenerationParams,
} from '../types.ts';
import { extractJsonText } from '../validation.ts';

const GEMINI_4_MODELS = new Set([
  'gemini-4-hydrogen',
  'gemini-4-neon',
  'gemini-4-argon',
  'gemini-4-carbon',
]);

export function getGeminiThinkingConfig(
  model: string
): { thinkingConfig: { thinkingLevel: ThinkingLevel } } | undefined {
  if (GEMINI_4_MODELS.has(model) || /^gemini-3\.[5-8]-flash(?:-lite)?$/.test(model)) {
    return { thinkingConfig: { thinkingLevel: ThinkingLevel.LOW } };
  }
  return undefined;
}

export function buildGeminiGenerationConfig(params: {
  model: string;
  systemInstruction?: string;
  temperature?: number;
  maxOutputTokens?: number;
  jsonSchema?: Record<string, unknown>;
  signal?: AbortSignal;
}) {
  const includeTemperature = params.temperature !== undefined && !params.model.startsWith('gemini-4-');
  const thinking = getGeminiThinkingConfig(params.model);
  return {
    ...(params.systemInstruction ? { systemInstruction: params.systemInstruction } : {}),
    ...(includeTemperature ? { temperature: params.temperature } : {}),
    ...(thinking ?? {}),
    ...(params.maxOutputTokens !== undefined
      ? { maxOutputTokens: params.maxOutputTokens }
      : {}),
    ...(params.jsonSchema
      ? {
          responseMimeType: 'application/json',
          responseJsonSchema: params.jsonSchema,
        }
      : {}),
    abortSignal: params.signal,
  };
}

export class GeminiAdapter implements AIProviderAdapter {
  readonly providerId = 'gemini' as const;

  isConfigured(): boolean {
    return Boolean(process.env.GEMINI_API_KEY?.trim());
  }

  supportsModel(model: string): boolean {
    return isGeminiModelSelectableForExecution(model);
  }

  private getClient(): GoogleGenAI {
    const apiKey = process.env.GEMINI_API_KEY?.trim();
    if (!apiKey) {
      throw new AIServiceError({
        message: 'GEMINI_API_KEY is not configured on the server.',
        code: 'unconfigured',
        provider: 'gemini',
        statusCode: 500,
        retryable: false,
      });
    }
    return new GoogleGenAI({
      apiKey,
      httpOptions: {
        headers: {
          'User-Agent': 'aistudio-build',
        },
      },
    });
  }

  private supportsSamplingParameters(model: string): boolean {
    return !model.startsWith('gemini-4-');
  }

  async generateText(params: TextGenerationParams): Promise<AdapterResult<string>> {
    const ai = this.getClient();
    const response = await ai.models.generateContent({
      model: params.model,
      contents: params.prompt,
      config: buildGeminiGenerationConfig({
        model: params.model,
        systemInstruction: params.systemInstruction,
        temperature: params.temperature,
        maxOutputTokens: params.maxOutputTokens,
        signal: params.signal,
      }),
    });

    const text = (response.text ?? '').trim();
    return {
      value: text,
      rawText: text,
      inputTokens: response.usageMetadata?.promptTokenCount ?? 0,
      outputTokens: response.usageMetadata?.candidatesTokenCount ?? 0,
    };
  }

  async generateStructuredJSON<T>(
    params: StructuredGenerationParams
  ): Promise<AdapterResult<T>> {
    const ai = this.getClient();
    const response = await ai.models.generateContent({
      model: params.model,
      contents: params.prompt,
      config: buildGeminiGenerationConfig({
        model: params.model,
        systemInstruction: params.systemInstruction,
        temperature: params.temperature,
        maxOutputTokens: params.maxOutputTokens,
        jsonSchema: params.jsonSchema,
        signal: params.signal,
      }),
    });

    const rawText = extractJsonText(response.text ?? '');
    let parsed: unknown;
    try {
      parsed = JSON.parse(rawText || '{}');
    } catch (err) {
      throw new AIServiceError({
        message: 'Gemini returned malformed JSON output.',
        code: 'invalid_schema',
        provider: 'gemini',
        model: params.model,
        statusCode: 502,
        retryable: true,
        cause: err,
      });
    }

    return {
      value: parsed as T,
      rawText,
      inputTokens: response.usageMetadata?.promptTokenCount ?? 0,
      outputTokens: response.usageMetadata?.candidatesTokenCount ?? 0,
    };
  }

  async chat(params: ChatGenerationParams): Promise<AdapterResult<string>> {
    const ai = this.getClient();
    const includeTemperature =
      params.temperature !== undefined && this.supportsSamplingParameters(params.model);
    const history = params.history.map((turn) => ({
      role: (turn.role === 'assistant' ? 'model' : 'user') as 'user' | 'model',
      parts: [{ text: turn.text }],
    }));

    const chatSession = ai.chats.create({
      model: params.model,
      history,
      config: {
        systemInstruction: params.systemInstruction,
        ...(includeTemperature ? { temperature: params.temperature } : {}),
        ...(params.maxOutputTokens !== undefined
          ? { maxOutputTokens: params.maxOutputTokens }
          : {}),
        abortSignal: params.signal,
      },
    });

    const response = await chatSession.sendMessage({
      message: params.message,
      config: {
        abortSignal: params.signal,
      },
    });

    const text = (response.text ?? '').trim();
    return {
      value: text,
      rawText: text,
      inputTokens: response.usageMetadata?.promptTokenCount ?? 0,
      outputTokens: response.usageMetadata?.candidatesTokenCount ?? 0,
    };
  }
}
