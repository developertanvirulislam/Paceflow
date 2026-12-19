import { isHourUnit } from '../../shared/deadlinePace.ts';
import type { EnginePriority, NormalizedWorkItem } from './types.ts';

/** A crowded day still gives each required session at least this much. */
export const SHORTEST_SESSION_MINUTES = 15;

/**
 * Units that count sessions rather than amounts of work ("120 days", "30 sessions").
 * A recurring target in these units advances exactly one unit per scheduled day.
 */
export function isSessionCountUnit(unitLabel: string | undefined): boolean {
  const unit = String(unitLabel || '').trim().toLowerCase();
  return /^(day|days|session|sessions|দিন|সেশন)$/u.test(unit);
}

/** Units of a session that became shorter. A short daily session still counts as that day. */
export function unitsAfterShortening(units: number, unitLabel: string, share: number): number {
  if (share >= 1 || units <= 0 || isSessionCountUnit(unitLabel)) return units;
  const part = units * share;
  return Number.isInteger(units) && !isHourUnit(unitLabel)
    ? Math.max(1, Math.round(part))
    : Math.max(0.1, Number(part.toFixed(2)));
}

/** Units of the first piece when a session is cut in two; the rest stays with the second piece. */
export function unitsOfFirstPiece(units: number, unitLabel: string, share: number): number {
  const part = units * share;
  return Number.isInteger(units) && units >= 2 && !isHourUnit(unitLabel)
    ? Math.min(units - 1, Math.max(1, Math.round(part)))
    : Number(part.toFixed(2));
}

/** A task that already has its day and time, with nothing done yet, stays one session. */
export function isPlannedAsOneBlock(item: NormalizedWorkItem): boolean {
  return Boolean(item.ownDay && item.existingScheduledTime) && item.alreadyCompletedMinutes === 0;
}

const LEAST_IMPORTANT_FIRST: EnginePriority[] = ['low', 'medium', 'high', 'critical'];

function shortestLength(session: { minutes: number }): number {
  return Math.min(session.minutes, SHORTEST_SESSION_MINUTES);
}

/** The time that sessions need when each of them is as short as it can be. */
export function shortestTotal(sessions: Array<{ minutes: number }>): number {
  return sessions.reduce((sum, session) => sum + shortestLength(session), 0);
}

/**
 * Makes the required sessions of one day fit into the free minutes. Lower priorities give time
 * first, equal priorities share the cut, and no session gets shorter than SHORTEST_SESSION_MINUTES.
 * `null` means that even the shortest sessions do not all fit and this one has to wait.
 */
export function fitRequiredSessions(
  sessions: Array<{ minutes: number; priority: EnginePriority }>,
  freeMinutes: number
): Array<number | null> {
  const lengths: Array<number | null> = sessions.map((s) => s.minutes);
  const floorOf = (i: number) => shortestLength(sessions[i]);
  const groups = LEAST_IMPORTANT_FIRST.map((priority) =>
    sessions.flatMap((s, i) => (s.priority === priority ? [i] : []))
  );

  let needed = shortestTotal(sessions);
  for (const i of groups.flatMap((group) => [...group].reverse())) {
    if (needed <= freeMinutes) break;
    lengths[i] = null;
    needed -= floorOf(i);
  }

  let excess = lengths.reduce<number>((sum, minutes) => sum + (minutes ?? 0), 0) - freeMinutes;
  for (const group of groups) {
    if (excess <= 0) break;
    const open = group.filter((i) => lengths[i] !== null);
    const spare = open.reduce((sum, i) => sum + lengths[i]! - floorOf(i), 0);
    if (spare <= excess) {
      for (const i of open) lengths[i] = floorOf(i);
      excess -= spare;
      continue;
    }
    const share = excess / spare;
    for (const i of open) {
      const cut = Math.min(
        lengths[i]! - floorOf(i),
        Math.ceil(((lengths[i]! - floorOf(i)) * share) / 5) * 5
      );
      lengths[i] = lengths[i]! - cut;
      excess -= cut;
    }
    // Rounding to 5 minutes can cut a little too much: give it back to the first sessions.
    for (const i of open) {
      if (excess > -5) break;
      if (lengths[i]! + 5 > sessions[i].minutes) continue;
      lengths[i] = lengths[i]! + 5;
      excess += 5;
    }
  }
  return lengths;
}
