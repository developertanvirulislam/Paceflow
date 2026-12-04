import Anthropic from '@anthropic-ai/sdk';
import { ALLOWED_MODELS, isProviderEnabled } from '../config.ts';
import {
  type AdapterResult,
  type AIProviderAdapter,
  AIServiceError,
  type ChatGenerationParams,
  type StructuredGenerationParams,
  type TextGenerationParams,
} from '../types.ts';

export class AnthropicAdapter implements AIProviderAdapter {
  readonly providerId = 'anthropic' as const;

  isConfigured(): boolean {
    if (!isProviderEnabled('anthropic')) {
      return false;
    }
    return Boolean(process.env.ANTHROPIC_API_KEY?.trim());
  }

  supportsModel(model: string): boolean {
    return ALLOWED_MODELS.anthropic.includes(model);
  }

  private getClient(): Anthropic {
    if (!isProviderEnabled('anthropic')) {
      throw new AIServiceError({
        message: 'Anthropic provider is temporarily disabled.',
        code: 'unconfigured',
        provider: 'anthropic',
        statusCode: 503,
        retryable: false,
      });
    }
    const apiKey = process.env.ANTHROPIC_API_KEY?.trim();
    if (!apiKey) {
      throw new AIServiceError({
        message: 'ANTHROPIC_API_KEY is not configured on the server.',
        code: 'unconfigured',
        provider: 'anthropic',
        statusCode: 500,
        retryable: false,
      });
    }
    return new Anthropic({ apiKey });
  }

  async generateText(params: TextGenerationParams): Promise<AdapterResult<string>> {
    const client = this.getClient();
    const response = await client.messages.create(
      {
        model: params.model,
        max_tokens: params.maxOutputTokens ?? 1024,
        ...(params.systemInstruction ? { system: params.systemInstruction } : {}),
        ...(params.temperature !== undefined ? { temperature: params.temperature } : {}),
        messages: [{ role: 'user', content: params.prompt }],
      },
      { signal: params.signal }
    );

    const text = response.content
      .filter((block): block is Anthropic.TextBlock => block.type === 'text')
      .map((block) => block.text)
      .join('\n')
      .trim();

    return {
      value: text,
      rawText: text,
      inputTokens: response.usage?.input_tokens ?? 0,
      outputTokens: response.usage?.output_tokens ?? 0,
    };
  }

  async generateStructuredJSON<T>(
    params: StructuredGenerationParams
  ): Promise<AdapterResult<T>> {
    const client = this.getClient();
    const toolName = params.schemaName.replace(/[^a-zA-Z0-9_-]/g, '_').slice(0, 64) || 'structured_output';

    const response = await client.messages.create(
      {
        model: params.model,
        max_tokens: params.maxOutputTokens ?? 4096,
        ...(params.systemInstruction ? { system: params.systemInstruction } : {}),
        ...(params.temperature !== undefined ? { temperature: params.temperature } : {}),
        tools: [
          {
            name: toolName,
            description: 'Return the structured JSON result strictly matching this schema.',
            input_schema: params.jsonSchema as Anthropic.Tool.InputSchema,
          },
        ],
        tool_choice: { type: 'tool', name: toolName },
        messages: [{ role: 'user', content: params.prompt }],
      },
      { signal: params.signal }
    );

    const toolUse = response.content.find(
      (block): block is Anthropic.ToolUseBlock =>
        block.type === 'tool_use' && block.name === toolName
    );

    if (!toolUse || toolUse.input === undefined) {
      throw new AIServiceError({
        message: 'Anthropic did not return structured tool output.',
        code: 'invalid_schema',
        provider: 'anthropic',
        model: params.model,
        statusCode: 502,
        retryable: true,
      });
    }

    return {
      value: toolUse.input as T,
      rawText: JSON.stringify(toolUse.input),
      inputTokens: response.usage?.input_tokens ?? 0,
      outputTokens: response.usage?.output_tokens ?? 0,
    };
  }

  async chat(params: ChatGenerationParams): Promise<AdapterResult<string>> {
    const client = this.getClient();
    const messages: Anthropic.MessageParam[] = [
      ...params.history.map((turn) => ({
        role: turn.role as 'user' | 'assistant',
        content: turn.text,
      })),
      { role: 'user', content: params.message },
    ];

    const response = await client.messages.create(
      {
        model: params.model,
        max_tokens: params.maxOutputTokens ?? 1500,
        system: params.systemInstruction,
        ...(params.temperature !== undefined ? { temperature: params.temperature } : {}),
        messages,
      },
      { signal: params.signal }
    );

    const text = response.content
      .filter((block): block is Anthropic.TextBlock => block.type === 'text')
      .map((block) => block.text)
      .join('\n')
      .trim();

    return {
      value: text,
      rawText: text,
      inputTokens: response.usage?.input_tokens ?? 0,
      outputTokens: response.usage?.output_tokens ?? 0,
    };
  }
}
