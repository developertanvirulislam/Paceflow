import assert from 'node:assert/strict';
import test from 'node:test';
import { AnthropicAdapter } from '../ai/adapters/anthropicAdapter.ts';
import { OpenAIAdapter } from '../ai/adapters/openaiAdapter.ts';
import { aiService } from '../ai/aiService.ts';
import { DEFAULT_TASK_ROUTES, isProviderEnabled, parseRouteOverride } from '../ai/config.ts';
import { AIModelRouter } from '../ai/router.ts';
import type { AIProviderAdapter, AITaskType } from '../ai/types.ts';

function makeFakeGeminiAdapter(shouldFail = false): AIProviderAdapter & { calls: number } {
  const adapter: AIProviderAdapter & { calls: number } = {
    providerId: 'gemini',
    calls: 0,
    isConfigured() {
      return true;
    },
    supportsModel() {
      return true;
    },
    async generateText() {
      adapter.calls += 1;
      if (shouldFail) throw new Error('boom');
      return { value: 'Gemini test text', inputTokens: 12, outputTokens: 8 };
    },
    async generateStructuredJSON<T>() {
      adapter.calls += 1;
      if (shouldFail) throw new Error('boom');
      return {
        value: { ok: true } as T,
        rawText: '{"ok":true}',
        inputTokens: 20,
        outputTokens: 15,
      };
    },
    async chat() {
      adapter.calls += 1;
      if (shouldFail) throw new Error('boom');
      return { value: 'Gemini chat response', inputTokens: 15, outputTokens: 10 };
    },
  };
  return adapter;
}

test('OpenAI and Anthropic are globally disabled even if env keys exist', () => {
  const prevOpenAI = process.env.OPENAI_API_KEY;
  const prevAnthropic = process.env.ANTHROPIC_API_KEY;
  process.env.OPENAI_API_KEY = 'sk-test-fake-openai';
  process.env.ANTHROPIC_API_KEY = 'sk-ant-test-fake-anthropic';

  try {
    assert.equal(isProviderEnabled('gemini'), true);
    assert.equal(isProviderEnabled('openai'), false);
    assert.equal(isProviderEnabled('anthropic'), false);

    const openaiAdapter = new OpenAIAdapter();
    const anthropicAdapter = new AnthropicAdapter();
    assert.equal(openaiAdapter.isConfigured(), false);
    assert.equal(anthropicAdapter.isConfigured(), false);
  } finally {
    if (prevOpenAI === undefined) delete process.env.OPENAI_API_KEY;
    else process.env.OPENAI_API_KEY = prevOpenAI;
    if (prevAnthropic === undefined) delete process.env.ANTHROPIC_API_KEY;
    else process.env.ANTHROPIC_API_KEY = prevAnthropic;
  }
});

test('Disabled OpenAI and Anthropic adapters reject before authentication', async () => {
  const openaiAdapter = new OpenAIAdapter();
  const anthropicAdapter = new AnthropicAdapter();
  const controller = new AbortController();

  await assert.rejects(
    () =>
      openaiAdapter.generateText({
        model: 'gpt-4o',
        prompt: 'hello',
        temperature: 0.2,
        signal: controller.signal,
      }),
    /disabled/i
  );

  await assert.rejects(
    () =>
      anthropicAdapter.chat({
        model: 'claude-sonnet-4-5',
        systemInstruction: 'Coach',
        history: [],
        message: 'hi',
        temperature: 0.2,
        signal: controller.signal,
      }),
    /disabled/i
  );
});

test('aiService.getCapabilities accurately reports Gemini active and OpenAI/Anthropic disabled', () => {
  const prevGemini = process.env.GEMINI_API_KEY;
  process.env.GEMINI_API_KEY = 'AIzaTestDummyGeminiKeyForCapabilitiesCheck';
  try {
    const caps = aiService.getCapabilities();
    assert.deepEqual(caps.activeProviders, ['gemini']);
    assert.equal(caps.disabledProviders.includes('openai'), true);
    assert.equal(caps.disabledProviders.includes('anthropic'), true);
    assert.equal(caps.providers.openai, false);
    assert.equal(caps.providers.anthropic, false);
    assert.equal(caps.providerStatus.openai.enabled, false);
    assert.equal(caps.providerStatus.anthropic.enabled, false);
    assert.equal(caps.providerStatus.gemini.enabled, true);
    assert.equal('openai' in caps.allowedModels, false);
    assert.equal('anthropic' in caps.allowedModels, false);
  } finally {
    if (prevGemini === undefined) delete process.env.GEMINI_API_KEY;
    else process.env.GEMINI_API_KEY = prevGemini;
  }
});

test('parseRouteOverride rejects disabled providers and accepts Gemini overrides', () => {
  const prev = process.env.AI_ROUTE_GOAL_DECOMPOSITION;
  try {
    process.env.AI_ROUTE_GOAL_DECOMPOSITION = 'openai:gpt-4o';
    assert.equal(parseRouteOverride('goal_decomposition'), null);

    process.env.AI_ROUTE_GOAL_DECOMPOSITION = 'anthropic:claude-sonnet-4-5';
    assert.equal(parseRouteOverride('goal_decomposition'), null);

    process.env.AI_ROUTE_GOAL_DECOMPOSITION = 'gemini:gemini-2.5-pro';
    assert.deepEqual(parseRouteOverride('goal_decomposition'), {
      provider: 'gemini',
      model: 'gemini-2.5-pro',
    });
  } finally {
    if (prev === undefined) delete process.env.AI_ROUTE_GOAL_DECOMPOSITION;
    else process.env.AI_ROUTE_GOAL_DECOMPOSITION = prev;
  }
});

test('AIModelRouter resolves all PaceFlow tasks strictly to Gemini and skips disabled preferredProvider', () => {
  const gemini = makeFakeGeminiAdapter();
  const openai = new OpenAIAdapter();
  const anthropic = new AnthropicAdapter();
  const router = new AIModelRouter([gemini, anthropic, openai]);

  const tasksToVerify: AITaskType[] = [
    'goal_decomposition',
    'task_generation',
    'daily_planning',
    'missed_task_recovery',
    'coach_chat',
    'weekly_planning',
  ];

  for (const taskType of tasksToVerify) {
    // Even if client requests preferredProvider: 'openai' or 'anthropic', router skips disabled providers
    const withOpenAI = router.resolveRouteCandidates(taskType, { preferredProvider: 'openai' });
    assert.equal(withOpenAI.candidates.length > 0, true);
    assert.equal(
      withOpenAI.candidates.every((c) => c.provider === 'gemini'),
      true,
      `${taskType} should route only to gemini`
    );

    const withAnthropic = router.resolveRouteCandidates(taskType, {
      preferredProvider: 'anthropic',
    });
    assert.equal(
      withAnthropic.candidates.every((c) => c.provider === 'gemini'),
      true,
      `${taskType} must never include anthropic`
    );

    // Ensure static defaults also point solely to Gemini
    const def = DEFAULT_TASK_ROUTES[taskType];
    assert.equal(def.primary.provider, 'gemini');
    assert.equal(
      def.fallbacks.every((f) => f.provider === 'gemini'),
      true
    );
  }
});
