import { isPlannedAsOneBlock } from './sessionLengths.ts';
import type {
  AllocatedWorkChunk,
  DayAvailability,
  SessionCandidate,
  SessionSplittingResult,
} from './types.ts';

function chooseBalancedChunkDurations(params: {
  totalMinutes: number;
  minSession: number;
  maxSession: number;
  maxSessions: number;
  prefer30To40: boolean;
}): number[] {
  const { totalMinutes, minSession, maxSession, maxSessions, prefer30To40 } = params;
  if (totalMinutes <= maxSession && !prefer30To40) {
    return [totalMinutes];
  }

  const targetChunk = prefer30To40
    ? Math.min(maxSession, Math.max(minSession, 35))
    : Math.min(maxSession, Math.max(minSession, 45));

  let count = Math.max(1, Math.ceil(totalMinutes / Math.max(minSession, targetChunk)));
  count = Math.min(count, maxSessions);

  // Ensure each resulting piece is at least minSession when splitting > 1
  while (count > 1 && Math.floor(totalMinutes / count) < minSession) {
    count--;
  }

  if (count <= 1) {
    return [totalMinutes];
  }

  // Distribute in clean integer minutes summing exactly to totalMinutes
  const base = Math.floor(totalMinutes / count);
  let remainder = totalMinutes - base * count;
  const parts: number[] = [];
  for (let i = 0; i < count; i++) {
    const extra = remainder > 0 ? 1 : 0;
    if (remainder > 0) remainder--;
    parts.push(base + extra);
  }
  return parts;
}

export function splitIntoSchedulableSessions(params: {
  allocationsByDate: Map<string, AllocatedWorkChunk[]>;
  daysByDate: Map<string, DayAvailability>;
  orderedDates: string[];
}): SessionSplittingResult {
  const { allocationsByDate, daysByDate, orderedDates } = params;
  const sessionsByDate = new Map<string, SessionCandidate[]>();
  const lastSessionKeysByWorkKey = new Map<string, string[]>();
  let splitGroupCount = 0;

  for (const dayDate of orderedDates) {
    const chunks = allocationsByDate.get(dayDate) ?? [];
    const day = daysByDate.get(dayDate);
    const maxContiguousGap = day
      ? day.baseFreeIntervals.reduce((max, [s, e]) => Math.max(max, e - s), 0)
      : 1440;

    const daySessions: SessionCandidate[] = [];

    for (const chunk of chunks) {
      const item = chunk.item;
      const totalMin = chunk.allocatedMinutes;
      const explicitMin = item.explicitMinSessionMinutes;
      const explicitMax = item.explicitMaxSessionMinutes;
      const prerequisiteKeys = Array.from(
        new Set([
          ...item.dependsOnWorkKeys.flatMap((dk) => lastSessionKeysByWorkKey.get(dk) ?? []),
          ...(chunk.isRegularMust ? [] : (lastSessionKeysByWorkKey.get(item.workKey) ?? [])),
        ])
      );
      const addWholeSession = () => {
        const sKey = `sess_${chunk.chunkKey}_1`;
        daySessions.push({
          sessionKey: sKey,
          chunkKey: chunk.chunkKey,
          workKey: item.workKey,
          dayDate,
          item,
          estimatedMinutes: totalMin,
          ...(chunk.shortenedFromMinutes ? { shortenedFromMinutes: chunk.shortenedFromMinutes } : {}),
          plannedUnits: chunk.plannedUnits,
          isRegularMust: chunk.isRegularMust,
          dependsOnSessionKeys: prerequisiteKeys,
          allocationReason: chunk.allocationReason,
        });
        lastSessionKeysByWorkKey.set(item.workKey, [sKey]);
      };

      // 1. Small one-time tasks <= 45m, and tasks that were already planned as one block, stay in
      // ONE session whenever feasible
      const keepIntact =
        ((item.isOneTime && totalMin <= 45) ||
          (isPlannedAsOneBlock(item) && totalMin === item.remainingMinutes)) &&
        totalMin <= maxContiguousGap &&
        (explicitMax === undefined || explicitMax >= totalMin);

      // 2. Non-splittable or fixed-time items stay in ONE session
      const cannotSplit = !item.splittable || item.isFixedTime || item.maxSessionsPerDay <= 1;

      if (keepIntact || cannotSplit) {
        addWholeSession();
        continue;
      }

      const effectiveMin = Math.max(5, explicitMin ?? 30);
      const defaultMaxCap =
        explicitMax ??
        Math.max(40, item.matchedCategory?.defaultSessionMinutes ?? 60);
      const effectiveMax = Math.max(effectiveMin, Math.min(defaultMaxCap, maxContiguousGap || defaultMaxCap));

      const thirtyFortyPermitted =
        (explicitMin === undefined || explicitMin <= 40) &&
        (explicitMax === undefined || explicitMax >= 30);

      const needsSplitForMaxOrGap = totalMin > effectiveMax || totalMin > maxContiguousGap;
      const flexible30To40Candidate =
        thirtyFortyPermitted &&
        totalMin > 45 &&
        (explicitMax === undefined
          ? totalMin > Math.max(45, item.matchedCategory?.defaultSessionMinutes ?? 45) ||
            totalMin > maxContiguousGap
          : totalMin > explicitMax || (explicitMax <= 40 && totalMin > 40));
      const flexibleMaxSession = Math.min(effectiveMax, 40);
      // Do not choose 30–40m chunks when that would require more sessions than
      // the daily limit allows. In that case, use the regular maximum duration.
      const shouldUseFlexible30To40 =
        flexible30To40Candidate &&
        Math.ceil(totalMin / flexibleMaxSession) <= item.maxSessionsPerDay;

      if (!needsSplitForMaxOrGap && !shouldUseFlexible30To40) {
        addWholeSession();
        continue;
      }

      const chunkDurations = chooseBalancedChunkDurations({
        totalMinutes: totalMin,
        minSession: effectiveMin,
        maxSession: shouldUseFlexible30To40 ? Math.min(effectiveMax, 40) : effectiveMax,
        maxSessions: item.maxSessionsPerDay,
        prefer30To40: shouldUseFlexible30To40,
      });

      if (chunkDurations.length <= 1) {
        addWholeSession();
        continue;
      }

      splitGroupCount++;
      const splitGroupId = `sg_${chunk.chunkKey}`.replace(/[^a-zA-Z0-9_-]/g, '_').slice(0, 128);
      const partTotal = chunkDurations.length;
      let prevPartKey: string | undefined;
      let unitsRemaining = chunk.plannedUnits;

      chunkDurations.forEach((dur, idx) => {
        const partIndex = idx + 1;
        const sKey = `sess_${chunk.chunkKey}_${partIndex}`;
        const partUnits =
          partIndex === partTotal || chunk.plannedUnits === 0
            ? Math.max(0, Number(unitsRemaining.toFixed(2)))
            : Math.max(0.1, Number(((chunk.plannedUnits * dur) / totalMin).toFixed(2)));
        unitsRemaining = Math.max(0, Number((unitsRemaining - partUnits).toFixed(2)));

        daySessions.push({
          sessionKey: sKey,
          chunkKey: chunk.chunkKey,
          workKey: item.workKey,
          dayDate,
          item,
          estimatedMinutes: dur,
          ...(chunk.shortenedFromMinutes
            ? { shortenedFromMinutes: Math.round((chunk.shortenedFromMinutes * dur) / totalMin) }
            : {}),
          plannedUnits: partUnits,
          isRegularMust: chunk.isRegularMust,
          splitGroupId,
          partIndex,
          partTotal,
          dependsOnSessionKeys: prevPartKey ? [prevPartKey] : prerequisiteKeys,
          allocationReason: `${chunk.allocationReason} (Part ${partIndex}/${partTotal}, ${dur}m).`,
        });
        prevPartKey = sKey;
      });

      if (prevPartKey) {
        lastSessionKeysByWorkKey.set(item.workKey, [prevPartKey]);
      }
    }

    sessionsByDate.set(dayDate, daySessions);
  }

  return {
    sessionsByDate,
    splitGroupCount,
  };
}
