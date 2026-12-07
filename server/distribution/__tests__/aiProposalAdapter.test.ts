import assert from 'node:assert/strict';
import test from 'node:test';
import { generateAIProposals, type ProposalAIService } from '../aiProposalAdapter.ts';
import type { DistributionEngineRequest } from '../types.ts';

const request: DistributionEngineRequest = {
  horizon: 'week',
  mode: 'plan',
  distributionMode: 'manual',
  todayDate: '2026-12-07',
  datesToPlan: ['2026-12-07'],
  timeZone: 'Asia/Dhaka',
  targets: [{
    id: 'target-duration',
    title: 'Duration policy test',
    category: 'business',
    unitLabel: 'task',
    totalUnits: 1,
    completedUnits: 0,
    priority: 'medium',
  }],
};

test('AI proposal durations are normalized to the 10-240 minute task policy', async () => {
  const service = {
    getCapabilities: () => ({ anyConfigured: true }),
    generateStructured: async () => ({
      data: {
        strategySummary: 'Break work into manageable tasks.',
        weeklyPacingNote: 'Complete one task at a time.',
        proposals: [
          { targetId: 'target-duration', title: 'Long task', plannedUnits: 1, unitLabel: 'task', estimatedMinutes: 720, rationale: 'Long source estimate.' },
          { targetId: 'target-duration', title: 'Short task', plannedUnits: 1, unitLabel: 'task', estimatedMinutes: 5, rationale: 'Short source estimate.' },
          { targetId: 'target-duration', title: 'Normal task', plannedUnits: 1, unitLabel: 'task', estimatedMinutes: 125, rationale: 'Within policy.' },
        ],
      },
      meta: undefined,
    }),
  } as unknown as ProposalAIService;

  const result = await generateAIProposals(request, service);
  const proposals = result.proposalsByTargetId.get('target-duration') ?? [];

  assert.deepEqual(proposals.map((proposal) => proposal.estimatedMinutes), [240, 10, 125]);
  assert.equal(result.usedFallbackToManual, false);
});
