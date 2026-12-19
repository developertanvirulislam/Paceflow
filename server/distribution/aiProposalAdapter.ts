import { z } from 'zod';
import { aiService as defaultAIService, type MultiProviderAIService } from '../ai/aiService.ts';
import { type AIProviderId, AIServiceError } from '../ai/types.ts';
import { isSessionCountUnit } from './sessionLengths.ts';
import type {
  AICandidateTaskProposal,
  AIProposalAdapterResult,
  DistributionEngineRequest,
  DistributionTargetInput,
} from './types.ts';

export type ProposalAIService = Pick<
  MultiProviderAIService,
  'getCapabilities' | 'generateStructured'
>;

export function getAIProviderAvailability(
  caps: ReturnType<ProposalAIService['getCapabilities']> | undefined,
  provider?: AIProviderId
): { available: boolean; reason?: string } {
  if (!provider) {
    return {
      available: Boolean(caps?.anyConfigured),
      reason: caps?.anyConfigured ? undefined : 'No AI provider is configured on the server.',
    };
  }

  const statusEntry = caps?.providerStatus?.[provider];
  if (statusEntry) {
    const available = Boolean(
      statusEntry.enabled && statusEntry.configured && statusEntry.status === 'active'
    );
    return {
      available,
      reason: available
        ? undefined
        : statusEntry.reason ||
          (statusEntry.status === 'disabled'
            ? `AI provider "${provider}" is disabled on the server.`
            : `AI provider "${provider}" is not configured on the server.`),
    };
  }

  const rawProv = (caps?.providers as Record<string, unknown> | undefined)?.[provider];
  if (typeof rawProv === 'boolean') {
    return {
      available: rawProv,
      reason: rawProv ? undefined : `AI provider "${provider}" is unavailable on the server.`,
    };
  }
  if (rawProv && typeof rawProv === 'object') {
    const configured = Boolean((rawProv as { configured?: unknown }).configured);
    const enabled = (rawProv as { enabled?: unknown }).enabled !== false;
    const available = configured && enabled;
    return {
      available,
      reason: available
        ? undefined
        : `AI provider "${provider}" is not configured or enabled on the server.`,
    };
  }

  return {
    available: false,
    reason: `AI provider "${provider}" is unavailable on the server.`,
  };
}

const MAX_AI_PROPOSAL_MINUTES = 240;

const AIProposalItemSchema = z.object({
  targetId: z.string().min(1).max(128),
  title: z.string().min(2).max(200),
  plannedUnits: z.number().finite().positive().max(10000),
  unitLabel: z.string().min(1).max(60),
  estimatedMinutes: z.number().finite().min(5).max(720),
  dependsOnIndices: z.array(z.number().int().min(0).max(100)).max(20).optional(),
  rationale: z.string().min(2).max(400),
  splittable: z.boolean().optional(),
});

const AIProposalResponseSchema = z.object({
  strategySummary: z.string().min(2).max(600),
  weeklyPacingNote: z.string().min(2).max(600),
  proposals: z.array(AIProposalItemSchema).max(120),
});

const AI_PROPOSAL_JSON_SCHEMA: Record<string, unknown> = {
  type: 'object',
  additionalProperties: false,
  required: ['strategySummary', 'weeklyPacingNote', 'proposals'],
  properties: {
    strategySummary: { type: 'string' },
    weeklyPacingNote: { type: 'string' },
    proposals: {
      type: 'array',
      items: {
        type: 'object',
        additionalProperties: false,
        required: [
          'targetId',
          'title',
          'plannedUnits',
          'unitLabel',
          'estimatedMinutes',
          'rationale',
        ],
        properties: {
          targetId: { type: 'string' },
          title: { type: 'string' },
          plannedUnits: { type: 'number' },
          unitLabel: { type: 'string' },
          estimatedMinutes: { type: 'number' },
          dependsOnIndices: {
            type: 'array',
            items: { type: 'integer' },
          },
          rationale: { type: 'string' },
          splittable: { type: 'boolean' },
        },
      },
    },
  },
};

function sanitizeTargetProposals(
  target: DistributionTargetInput,
  rawList: z.infer<typeof AIProposalItemSchema>[]
): AICandidateTaskProposal[] {
  // Enforce a valid DAG on dependsOnIndices within the same target
  const count = rawList.length;
  const sanitizedDepsList: number[][] = rawList.map((prop, idx) => {
    const clean = new Set<number>();
    for (const d of prop.dependsOnIndices ?? []) {
      // Only allow forward-referencing prior indices (idx > d) or valid DAG links checked below
      if (Number.isInteger(d) && d >= 0 && d < count && d !== idx) {
        clean.add(d);
      }
    }
    return Array.from(clean);
  });

  // Remove any dependency edge that introduces a cycle
  const hasPath = (start: number, goal: number, edges: number[][]): boolean => {
    const visited = new Set<number>();
    const stack = [start];
    while (stack.length > 0) {
      const cur = stack.pop()!;
      if (cur === goal) return true;
      if (visited.has(cur)) continue;
      visited.add(cur);
      for (const nxt of edges[cur] ?? []) {
        stack.push(nxt);
      }
    }
    return false;
  };

  const dagDeps: number[][] = Array.from({ length: count }, () => []);
  for (let idx = 0; idx < count; idx++) {
    for (const prereq of sanitizedDepsList[idx]) {
      // Adding edge idx -> prereq creates a cycle if prereq can already reach idx
      if (!hasPath(prereq, idx, dagDeps)) {
        dagDeps[idx].push(prereq);
      }
    }
  }

  return rawList.map((prop, idx) => ({
    targetId: target.id,
    title: prop.title.trim().slice(0, 200) || target.title,
    plannedUnits: Math.max(0.1, Number(prop.plannedUnits.toFixed(2))),
    unitLabel: prop.unitLabel.trim().slice(0, 60) || target.unitLabel || 'unit',
    // The schema accepts provider estimates up to 720 minutes, but each generated task is capped at 240 minutes.
    estimatedMinutes: Math.min(MAX_AI_PROPOSAL_MINUTES, Math.max(10, Math.round(prop.estimatedMinutes))),
    dependsOnIndices: dagDeps[idx].length > 0 ? dagDeps[idx] : undefined,
    rationale: prop.rationale.trim().slice(0, 400) || `Actionable step for ${target.title}.`,
    splittable: prop.splittable,
  }));
}

export async function generateAIProposals(
  request: DistributionEngineRequest,
  service: ProposalAIService = defaultAIService
): Promise<AIProposalAdapterResult> {
  const warnings: string[] = [];
  const proposalsByTargetId = new Map<string, AICandidateTaskProposal[]>();
  const caps = service.getCapabilities();

  if (request.preferredProvider) {
    const requestedStatus = getAIProviderAvailability(caps, request.preferredProvider);
    if (!requestedStatus.available) {
      throw new AIServiceError({
        message:
          requestedStatus.reason ||
          `Selected AI provider "${request.preferredProvider}" is unavailable on the server.`,
        code: 'provider_unavailable',
        provider: request.preferredProvider,
        statusCode: 400,
        retryable: false,
      });
    }
  }

  // Only ask AI to decompose active targets with remaining uncovered work and no existing pending tasks
  const activeExistingTargetIds = new Set(
    (request.existingTasks ?? [])
      .filter((t) => !t.isDone && t.status !== 'done' && t.status !== 'cancelled')
      .map((t) => t.targetId)
  );

  const candidateTargets = (request.targets ?? []).filter((t) => {
    if (!t || !t.id || t.paused) return false;
    // Daily habits and target-date work are paced by the engine, not split into steps.
    const frequency = t.schedulingPreferences?.workFrequency;
    if (frequency === 'deadline_based' || (frequency === 'daily' && isSessionCountUnit(t.unitLabel))) return false;
    const rem = Math.max(0, (Number(t.totalUnits) || 0) - (Number(t.completedUnits) || 0));
    return rem > 0 && !activeExistingTargetIds.has(t.id);
  });

  if (candidateTargets.length === 0) {
    return {
      proposalsByTargetId,
      usedFallbackToManual: false,
      warnings,
    };
  }

  if (!caps.anyConfigured) {
    warnings.push(
      'No AI provider key is configured; fell back to deterministic manual target breakdown.'
    );
    return {
      proposalsByTargetId,
      usedFallbackToManual: true,
      warnings,
    };
  }

  const targetPayload = candidateTargets.map((t) => ({
    targetId: t.id,
    title: t.title,
    description: t.description || '',
    category: t.category,
    subcategory: t.subcategory || '',
    remainingUnits: Math.max(0, (Number(t.totalUnits) || 0) - (Number(t.completedUnits) || 0)),
    unitLabel: t.unitLabel,
    priority: t.priority,
    dueDate: t.dueDate || null,
    additionalContext: t.additionalContext || '',
  }));

  const systemInstruction = [
    'You are the task decomposition assistant for PaceFlow (My Growth OS).',
    'Your ONLY job is to break active targets into specific, concrete, executable tasks with realistic duration estimates (estimatedMinutes), plannedUnits, unitLabel, index dependencies (dependsOnIndices within the same target), and brief rationales.',
    'STRICT BOUNDARIES:',
    '- NEVER invent dates (dayDate), clock times (scheduledTime/endTime), time blocks, or database IDs.',
    '- A deterministic scheduling engine handles all calendar placement, capacities, sleep protection, and recurrence rules.',
    '- Never create vague tasks like "Work on business". Create concrete actions.',
    '- Keep Fabricode and Tara (and separate business subcategories) strictly separate by targetId and subcategory; never merge Fabricode and Tara work into a combined task.',
    '- Match the language of each target (Bangla or English).',
    '- Keep each proposed task between 10 and 240 minutes. Split longer work into multiple concrete tasks.',
    '- For small targets (<= 45 minutes total), propose a single concise task.',
  ].join('\n');

  const prompt = JSON.stringify({
    horizon: request.horizon,
    horizonDays: request.datesToPlan.length,
    situationNote: request.situationNote || '',
    targets: targetPayload,
  });

  try {
    const response = await service.generateStructured({
      taskType: 'goal_decomposition',
      schemaName: 'PaceFlowTaskDecompositionProposals',
      jsonSchema: AI_PROPOSAL_JSON_SCHEMA,
      zodSchema: AIProposalResponseSchema,
      systemInstruction,
      prompt,
      options: {
        preferredProvider: request.preferredProvider,
        preferredModel: request.preferredModel,
        strictProviderSelection: Boolean(request.preferredProvider),
      },
    });

    const targetById = new Map(candidateTargets.map((t) => [t.id, t]));
    const groupedRaw = new Map<string, z.infer<typeof AIProposalItemSchema>[]>();

    for (const raw of response.data.proposals) {
      if (!targetById.has(raw.targetId)) continue;
      const list = groupedRaw.get(raw.targetId) ?? [];
      list.push(raw);
      groupedRaw.set(raw.targetId, list);
    }

    for (const [targetId, rawList] of groupedRaw.entries()) {
      const target = targetById.get(targetId)!;
      const clean = sanitizeTargetProposals(target, rawList);
      if (clean.length > 0) {
        proposalsByTargetId.set(targetId, clean);
      }
    }

    if (proposalsByTargetId.size === 0) {
      warnings.push(
        'AI returned no matching proposals for active targets; used deterministic target breakdown.'
      );
      return {
        proposalsByTargetId,
        aiMeta: response.meta,
        usedFallbackToManual: true,
        warnings,
      };
    }

    return {
      proposalsByTargetId,
      strategySummary: response.data.strategySummary,
      weeklyPacingNote: response.data.weeklyPacingNote,
      aiMeta: response.meta,
      usedFallbackToManual: false,
      warnings,
    };
  } catch (err) {
    if (
      err instanceof AIServiceError &&
      request.preferredProvider &&
      (err.code === 'provider_unavailable' || err.code === 'unconfigured' || err.code === 'bad_request')
    ) {
      throw err;
    }
    const msg = err instanceof Error ? err.message : 'AI proposal generation failed.';
    warnings.push(`AI decomposition fell back to deterministic mode: ${msg}`);
    return {
      proposalsByTargetId: new Map(),
      usedFallbackToManual: true,
      warnings,
    };
  }
}
