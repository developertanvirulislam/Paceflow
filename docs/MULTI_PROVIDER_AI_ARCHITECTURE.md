# PaceFlow / My Growth OS — Multi-Provider AI Architecture

## 1. Executive Summary

PaceFlow decouples product workflows (planning, task batching, coaching, goal decomposition, and reviews) from any single LLM vendor. All AI orchestration executes strictly on the Node.js/Express backend (`server.ts` → `server/ai/*`), exposing uniform REST contracts to the React frontend while keeping provider credentials (`GEMINI_API_KEY`, `ANTHROPIC_API_KEY`, `OPENAI_API_KEY`) isolated on the server.

Key architectural goals:
- **Vendor portability:** Interchangeable adapters for **Google Gemini**, **Anthropic Claude**, and **OpenAI**.
- **Task-aware routing:** An **AI Model Router** selects optimal models per responsibility (`Weekly Planning`, `Daily Planning`, `Goal Decomposition`, etc.).
- **Deterministic reliability:** Timeouts, exponential-backoff retries, cross-provider failover, runtime Zod schema enforcement, and an independent scheduling validator (`server/scheduling/validator.ts`).
- **Full observability:** Token usage, estimated USD cost, latency, and fallback tracking per request.

---

## 2. Layered System Diagram

```text
React Frontend (src/components/*)
   │  HTTP POST /api/ai/*  (zero API keys or AI SDKs in client bundle)
   ▼
Express API Layer (server.ts)
   │
   ▼
AIAgentService Orchestrator (server/ai/aiService.ts)
   ├──► AIModelRouter (server/ai/router.ts)
   │       └─ Resolves [primary, ...fallbacks] by AITaskType + config overrides
   ├──► Resilience Engine (server/ai/resilience.ts)
   │       └─ Per-attempt AbortController timeout + backoff retries + failover
   ├──► Schema Validator (server/ai/validation.ts)
   │       └─ Strips markdown fences + parses & validates JSON with Zod
   ├──► Telemetry & Cost Tracker (server/ai/telemetry.ts)
   │       └─ Tracks provider, model, input/output tokens, USD cost, latencyMs
   └──► Interchangeable Provider Adapters (server/ai/adapters/)
           ├─ GeminiAdapter    (@google/genai)
           ├─ AnthropicAdapter (@anthropic-ai/sdk)
           └─ OpenAIAdapter    (openai)
   │
   ▼ (For scheduling / planning outputs)
Deterministic Scheduling Validator (server/scheduling/validator.ts)
   └─ Enforces daily/weekend capacity, deadlines, dependencies, & Google Calendar busy blocks
```

---

## 3. The `AIAgentService` & Adapter Interfaces

To guarantee that business logic never couples to vendor SDK specifics, all AI requests flow through a provider-independent `AIAgentService` orchestration contract backed by interchangeable `AIProviderAdapter` implementations (`server/ai/types.ts`).

### 3.1 `AIAgentService` Interface Specification

```ts
export type AIProviderId = 'gemini' | 'anthropic' | 'openai';

export type AITaskType =
  | 'daily_planning'
  | 'weekly_planning'
  | 'task_batching'
  | 'reminder_knock'
  | 'coach_chat'
  | 'goal_decomposition'
  | 'milestone_generation'
  | 'task_generation'
  | 'priority_analysis'
  | 'missed_task_recovery'
  | 'weekly_performance_review';

export interface ExecutionOptions {
  preferredProvider?: AIProviderId;
  preferredModel?: string;
  speedMode?: 'balanced' | 'fast';
  timeoutMs?: number;
  maxRetries?: number;
  temperature?: number;
  maxOutputTokens?: number;
}

export interface AIUsageMetrics {
  inputTokens: number;
  outputTokens: number;
  totalTokens: number;
  estimatedCostUsd: number;
}

export interface AIExecutionMeta {
  requestId: string;
  taskType: AITaskType;
  provider: AIProviderId;
  model: string;
  latencyMs: number;
  attempts: number;
  usedFallback: boolean;
  usage: AIUsageMetrics;
  timestamp: string;
}

export interface AIResponse<T> {
  data: T;
  meta: AIExecutionMeta;
}

export interface AIAgentService {
  getCapabilities(): {
    providers: Record<AIProviderId, boolean>;
    anyConfigured: boolean;
    allowedModels: Record<AIProviderId, readonly string[]>;
    routing: Record<AITaskType, unknown>;
  };

  getUsageSummary(): Record<string, unknown>;

  generateText(params: {
    taskType: AITaskType;
    systemInstruction?: string;
    prompt: string;
    options?: ExecutionOptions;
  }): Promise<AIResponse<string>>;

  generateStructured<T>(params: {
    taskType: AITaskType;
    schemaName: string;
    jsonSchema: Record<string, unknown>;
    zodSchema: z.ZodType<T>;
    systemInstruction: string;
    prompt: string;
    options?: ExecutionOptions;
  }): Promise<AIResponse<T>>;

  chat(params: {
    taskType?: AITaskType;
    systemInstruction: string;
    history: Array<{ role: 'user' | 'assistant'; text: string }>;
    message: string;
    options?: ExecutionOptions;
  }): Promise<AIResponse<string>>;
}
```

### 3.2 Interchangeable Provider Adapter Contract (`AIProviderAdapter`)

Each AI vendor implements the exact same three-method adapter interface (`server/ai/types.ts`):

```ts
export interface AIProviderAdapter {
  readonly providerId: AIProviderId;
  isConfigured(): boolean;
  supportsModel(model: string): boolean;
  generateText(params: TextGenerationParams): Promise<AdapterResult<string>>;
  generateStructuredJSON<T>(params: StructuredGenerationParams): Promise<AdapterResult<T>>;
  chat(params: ChatGenerationParams): Promise<AdapterResult<string>>;
}
```

| Adapter | File | SDK | Structured JSON Strategy | Token Metadata Source |
|---|---|---|---|---|
| `GeminiAdapter` | `server/ai/adapters/geminiAdapter.ts` | `@google/genai` | `responseMimeType: 'application/json'` + `responseJsonSchema` | `response.usageMetadata` |
| `AnthropicAdapter` | `server/ai/adapters/anthropicAdapter.ts` | `@anthropic-ai/sdk` | Single tool definition + forced `tool_choice: { type: 'tool', name }` | `response.usage.input_tokens` / `output_tokens` |
| `OpenAIAdapter` | `server/ai/adapters/openaiAdapter.ts` | `openai` | `response_format: { type: 'json_schema', strict: true }` (recursive `additionalProperties: false`) | `response.usage.prompt_tokens` / `completion_tokens` |

---

## 4. AI Model Router & Task Routing Strategy (`server/ai/router.ts`)

The `AIModelRouter` decouples **what cognitive job is needed** (`AITaskType`) from **which model executes it**. Rather than hardcoding model strings in route handlers, callers pass a semantic `taskType`, and the router resolves an ordered candidate list `[primary, ...fallbacks]`.

### 4.1 Task-to-Model Routing Matrix (`server/ai/config.ts`)

| Growth OS Task (`AITaskType`) | Default Primary | Fallback Chain | Timeout | Routing Rationale |
|---|---|---|---|---|
| **Daily Planning** (`daily_planning`) | `gemini` / `gemini-4-hydrogen` | `openai:gpt-4o-mini` → `anthropic:claude-sonnet-4-5` | 30s | Fast structured daily fit with Banglish/English understanding |
| **Weekly Planning** (`weekly_planning`) | `gemini` / `gemini-4-hydrogen` *(overridable to `anthropic:claude-sonnet-4-5`)* | `anthropic:claude-sonnet-4-5` → `openai:gpt-4o` | 35s | Multi-day capacity, energy pacing, and calendar awareness |
| **Goal Decomposition** (`goal_decomposition`) | `anthropic` / `claude-sonnet-4-5` | `openai:gpt-4o` → `gemini:gemini-4-hydrogen` | 35s | Deep hierarchical reasoning across life/business domains |
| **Milestone Generation** (`milestone_generation`) | `openai` / `gpt-4o` | `anthropic:claude-sonnet-4-5` → `gemini:gemini-4-hydrogen` | 30s | Consistent numeric unit pacing and measurable deliverables |
| **Task Generation** (`task_generation`) | `gemini` / `gemini-4-hydrogen` | `openai:gpt-4o-mini` → `anthropic:claude-haiku-4-5` | 25s | High-throughput creation of specific actionable items |
| **Priority Analysis** (`priority_analysis`) | `openai` / `gpt-4o-mini` | `gemini:gemini-4-hydrogen` → `anthropic:claude-haiku-4-5` | 20s | Low-latency Eisenhower urgency/impact classification |
| **Missed-Task Recovery** (`missed_task_recovery`) | `anthropic` / `claude-sonnet-4-5` | `gemini:gemini-4-hydrogen` → `openai:gpt-4o` | 30s | Pragmatic reprioritization when capacity deficits occur |
| **Weekly Performance Review** (`weekly_performance_review`) | `anthropic` / `claude-sonnet-4-5` | `openai:gpt-4o` → `gemini:gemini-4-hydrogen` | 30s | Analytical synthesis across completed tasks and journal notes |
| **Task Batching** (`task_batching`) | `gemini` / `gemini-4-hydrogen` | `openai:gpt-4o-mini` → `anthropic:claude-haiku-4-5` | 25s | Context-switching minimization across daily tasks |
| **Reminder Knock** (`reminder_knock`) | `gemini` / `gemini-4-hydrogen` | `openai:gpt-4o-mini` → `anthropic:claude-haiku-4-5` | 12s | Short Banglish/English reminder phrasing + template fallback |
| **Coach Chat** (`coach_chat`) | `gemini` / `gemini-4-hydrogen` (`gemini-3.1-flash-lite` in `fast` mode) | `openai:gpt-4o-mini` → `anthropic:claude-sonnet-4-5` | 20s | Preserves `balanced` vs `fast` interactive coaching latency |

### 4.2 Precedence & Resolution Algorithm

For every request, `AIModelRouter.resolveRouteCandidates(taskType, options)` applies a deterministic 5-step resolution pipeline:

1. **Validated Caller Override (Highest Precedence):** If `options.preferredProvider` / `options.preferredModel` are supplied, the router checks them against `ALLOWED_MODELS` (`server/ai/config.ts`) and verifies the adapter's API key is configured. Unknown models or unconfigured overrides fail fast with HTTP `400`.
2. **Environment Route Override:** Reads `AI_ROUTE_<TASK_TYPE>` (for example, `AI_ROUTE_WEEKLY_PLANNING=anthropic:claude-sonnet-4-5`) so operators can rebalance cost/quality per task without code edits.
3. **Speed Hint (`coach_chat` fast mode):** Prioritizes lightweight models (`gemini-3.1-flash-lite`, `gpt-4o-mini`, `claude-haiku-4-5`) when `speedMode === 'fast'`.
4. **Default Primary & Fallback Chain:** Appends `DEFAULT_TASK_ROUTES[taskType].primary` followed by `fallbacks` (if `AI_ENABLE_FALLBACK !== 'false'`).
5. **Capability Filtering & Last-Resort Sweep:** Drops any candidate whose adapter reports `isConfigured() === false` (for instance, when `ANTHROPIC_API_KEY` or `OPENAI_API_KEY` is not yet set). If the primary provider for a task such as `goal_decomposition` isn't configured, the router seamlessly falls back to whichever provider *is* configured (e.g., Gemini), guaranteeing zero runtime breakage.

---

## 5. Server-Side Secret Management

- **Server-only `process.env` access:** `GEMINI_API_KEY`, `ANTHROPIC_API_KEY`, and `OPENAI_API_KEY` are read solely in backend adapter classes (`server/ai/adapters/*`).
- **Zero frontend bundle leakage:** Keys never use the `VITE_` prefix and are never mapped in `vite.config.ts`.
- **Safe introspection (`GET /api/ai/capabilities`):** Returns only boolean readiness flags (`{ gemini: true, anthropic: false, openai: false }`), allowlisted model IDs, and resolved routes—never key values or prefixes.
- **Automated log/error redaction (`sanitizeSecretText`):** Strips `AIza...`, `sk-...`, `sk-ant-...`, and `Bearer ...` substrings before logging errors or returning HTTP `500`/`502` responses.

---

## 6. Resilience, Schema Validation, & Telemetry

### 6.1 Timeout, Error Normalization & Retries (`server/ai/resilience.ts`)
- Every adapter call runs under an `AbortController` deadline (`AI_DEFAULT_TIMEOUT_MS` / per-task timeout).
- Provider errors are normalized into `AIErrorCode`:
  - **Retryable + Failover:** `timeout` (504), `rate_limit` (429), `server_error` (502/503), `invalid_schema` (502).
  - **Immediate Failover (no same-provider retry):** `auth_error` (401/403), `unconfigured`.
  - **Immediate Client Error (no failover):** `bad_request` (400).
- Retryable failures execute up to `AI_MAX_RETRIES` (default `2`) with exponential backoff + random jitter before failing over to the next configured provider.

### 6.2 Structured JSON + Deterministic Guardrails
- `parseAndValidateJson()` validates every structured response with `zod` before passing data to application logic.
- Planning results pass through `validateAndResolveSchedule()` (`server/scheduling/validator.ts`), which independently enforces:
  - Daily and weekend focus capacity (`availableMinutes` / `weekendMinutes`),
  - Target deadlines (`dueDate` / `monthKey`),
  - Task prerequisite ordering (`dependencyIndex`), and
  - Non-overlapping schedule slots against existing tasks and Google Calendar `externalBusyBlocks`.

### 6.3 Token & Cost Tracking (`server/ai/telemetry.ts`)
- Every execution computes `estimatedCostUsd` using `MODEL_PRICING_USD_PER_1M` and records `{ requestId, taskType, provider, model, inputTokens, outputTokens, totalTokens, estimatedCostUsd, latencyMs, attempts, usedFallback, success }`.
- Structured `[AI Telemetry]` logs and a rolling 500-entry aggregate summary are exposed at `GET /api/ai/usage`.
