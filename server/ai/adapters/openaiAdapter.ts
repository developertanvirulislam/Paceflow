import OpenAI from 'openai';
import { ALLOWED_MODELS, isProviderEnabled } from '../config.ts';
import {
  type AdapterResult,
  type AIProviderAdapter,
  AIServiceError,
  type ChatGenerationParams,
  type StructuredGenerationParams,
  type TextGenerationParams,
} from '../types.ts';
import { extractJsonText } from '../validation.ts';

function enforceOpenAIStrictSchema(schema: Record<string, unknown>): Record<string, unknown> {
  const clone: Record<string, unknown> = { ...schema };

  if (clone.type === 'object') {
    clone.additionalProperties = false;
    if (clone.properties && typeof clone.properties === 'object') {
      const props = clone.properties as Record<string, Record<string, unknown>>;
      const normalizedProps: Record<string, Record<string, unknown>> = {};
      for (const [key, val] of Object.entries(props)) {
        normalizedProps[key] = enforceOpenAIStrictSchema(val);
      }
      clone.properties = normalizedProps;
      clone.required = Object.keys(normalizedProps);
    }
  } else if (clone.type === 'array' && clone.items && typeof clone.items === 'object') {
    clone.items = enforceOpenAIStrictSchema(clone.items as Record<string, unknown>);
  }

  return clone;
}

export class OpenAIAdapter implements AIProviderAdapter {
  readonly providerId = 'openai' as const;

  isConfigured(): boolean {
    if (!isProviderEnabled('openai')) {
      return false;
    }
    return Boolean(process.env.OPENAI_API_KEY?.trim());
  }

  supportsModel(model: string): boolean {
    return ALLOWED_MODELS.openai.includes(model);
  }

  private getClient(): OpenAI {
    if (!isProviderEnabled('openai')) {
      throw new AIServiceError({
        message: 'OpenAI provider is globally disabled.',
        code: 'unconfigured',
        provider: 'openai',
        statusCode: 503,
        retryable: false,
      });
    }
    const apiKey = process.env.OPENAI_API_KEY?.trim();
    if (!apiKey) {
      throw new AIServiceError({
        message: 'OPENAI_API_KEY is not configured on the server.',
        code: 'unconfigured',
        provider: 'openai',
        statusCode: 500,
        retryable: false,
      });
    }
    return new OpenAI({ apiKey });
  }

  async generateText(params: TextGenerationParams): Promise<AdapterResult<string>> {
    const client = this.getClient();
    const messages: OpenAI.ChatCompletionMessageParam[] = [];
    if (params.systemInstruction) {
      messages.push({ role: 'system', content: params.systemInstruction });
    }
    messages.push({ role: 'user', content: params.prompt });

    const response = await client.chat.completions.create(
      {
        model: params.model,
        messages,
        ...(params.temperature !== undefined ? { temperature: params.temperature } : {}),
        ...(params.maxOutputTokens !== undefined
          ? { max_completion_tokens: params.maxOutputTokens }
          : {}),
      },
      { signal: params.signal }
    );

    const text = (response.choices[0]?.message?.content ?? '').trim();
    return {
      value: text,
      rawText: text,
      inputTokens: response.usage?.prompt_tokens ?? 0,
      outputTokens: response.usage?.completion_tokens ?? 0,
    };
  }

  async generateStructuredJSON<T>(
    params: StructuredGenerationParams
  ): Promise<AdapterResult<T>> {
    const client = this.getClient();
    const messages: OpenAI.ChatCompletionMessageParam[] = [];
    if (params.systemInstruction) {
      messages.push({ role: 'system', content: params.systemInstruction });
    }
    messages.push({ role: 'user', content: params.prompt });

    const strictSchema = enforceOpenAIStrictSchema(params.jsonSchema);
    const safeName = params.schemaName.replace(/[^a-zA-Z0-9_-]/g, '_').slice(0, 64) || 'output';

    const response = await client.chat.completions.create(
      {
        model: params.model,
        messages,
        ...(params.temperature !== undefined ? { temperature: params.temperature } : {}),
        ...(params.maxOutputTokens !== undefined
          ? { max_completion_tokens: params.maxOutputTokens }
          : {}),
        response_format: {
          type: 'json_schema',
          json_schema: {
            name: safeName,
            strict: true,
            schema: strictSchema,
          },
        },
      },
      { signal: params.signal }
    );

    const rawText = extractJsonText(response.choices[0]?.message?.content ?? '');
    let parsed: unknown;
    try {
      parsed = JSON.parse(rawText || '{}');
    } catch (err) {
      throw new AIServiceError({
        message: 'OpenAI returned malformed JSON output.',
        code: 'invalid_schema',
        provider: 'openai',
        model: params.model,
        statusCode: 502,
        retryable: true,
        cause: err,
      });
    }

    return {
      value: parsed as T,
      rawText,
      inputTokens: response.usage?.prompt_tokens ?? 0,
      outputTokens: response.usage?.completion_tokens ?? 0,
    };
  }

  async chat(params: ChatGenerationParams): Promise<AdapterResult<string>> {
    const client = this.getClient();
    const messages: OpenAI.ChatCompletionMessageParam[] = [
      { role: 'system', content: params.systemInstruction },
      ...params.history.map((turn) => ({
        role: turn.role as 'user' | 'assistant',
        content: turn.text,
      })),
      { role: 'user', content: params.message },
    ];

    const response = await client.chat.completions.create(
      {
        model: params.model,
        messages,
        ...(params.temperature !== undefined ? { temperature: params.temperature } : {}),
        ...(params.maxOutputTokens !== undefined
          ? { max_completion_tokens: params.maxOutputTokens }
          : {}),
      },
      { signal: params.signal }
    );

    const text = (response.choices[0]?.message?.content ?? '').trim();
    return {
      value: text,
      rawText: text,
      inputTokens: response.usage?.prompt_tokens ?? 0,
      outputTokens: response.usage?.completion_tokens ?? 0,
    };
  }
}
