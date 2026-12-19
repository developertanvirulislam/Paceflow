import type { TaskModule } from '../src/types.ts';
import { isValidDateStr } from './classRoutine.ts';

const ID_PATTERN = /^[a-zA-Z0-9_-]{1,128}$/;

/** The steps of a task in the form in which they can be saved. */
export function sanitizeTaskModules(modules?: TaskModule[]): TaskModule[] | undefined {
  if (!Array.isArray(modules)) return undefined;
  return modules.slice(0, 25).map((m, idx) => ({
    id: m.id && ID_PATTERN.test(m.id) ? m.id : `mod_${Date.now()}_${idx}`,
    title: (m.title || `Module ${idx + 1}`).trim().slice(0, 160) || `Module ${idx + 1}`,
    ...(m.description?.trim() ? { description: m.description.trim().slice(0, 400) } : {}),
    estimatedMinutes: Math.min(720, Math.max(1, Math.round(Number(m.estimatedMinutes) || 15))),
    ...(typeof m.actualMinutes === 'number' && Number.isFinite(m.actualMinutes)
      ? { actualMinutes: Math.max(0, Math.round(m.actualMinutes)) }
      : {}),
    status: m.status === 'done' || m.status === 'in_progress' ? m.status : 'pending',
    ...(m.priority ? { priority: m.priority } : {}),
    ...(m.dueDate && isValidDateStr(m.dueDate) ? { dueDate: m.dueDate } : {}),
    ...(m.energyRequirement ? { energyRequirement: m.energyRequirement } : {}),
    ...(m.notes?.trim() ? { notes: m.notes.trim().slice(0, 400) } : {}),
    ...(Array.isArray(m.units)
      ? {
          units: m.units.slice(0, 30).map((u, uIdx) => ({
            id: u.id && ID_PATTERN.test(u.id) ? u.id : `unit_${Date.now()}_${idx}_${uIdx}`,
            title: (u.title || `Unit ${uIdx + 1}`).trim().slice(0, 140) || `Unit ${uIdx + 1}`,
            status: u.status === 'done' ? ('done' as const) : ('pending' as const),
            ...(typeof u.estimatedMinutes === 'number'
              ? { estimatedMinutes: Math.min(360, Math.max(1, Math.round(u.estimatedMinutes))) }
              : {}),
            ...(u.energyRequirement ? { energyRequirement: u.energyRequirement } : {}),
          })),
        }
      : {}),
  }));
}

interface PlannedPart {
  sourceTaskId?: string;
  dayDate: string;
  estimatedMinutes: number;
  isRegularMust?: boolean;
}

/**
 * The steps that each planned session takes over from the task it replaces. A single session keeps
 * them all. The parts of a split task share them out in order of time: finished steps stay with the
 * first part. On further days of a recurring task the steps start anew.
 */
export function stepsForSessions(
  sessions: PlannedPart[],
  taskById: ReadonlyMap<string, { dayDate: string; modules?: TaskModule[] }>
): Array<TaskModule[] | undefined> {
  const partsByTask = new Map<string, number[]>();
  sessions.forEach((session, idx) => {
    if (!session.sourceTaskId || session.isRegularMust) return;
    const parts = partsByTask.get(session.sourceTaskId) ?? [];
    parts.push(idx);
    partsByTask.set(session.sourceTaskId, parts);
  });

  return sessions.map((session, idx) => {
    const task = session.sourceTaskId ? taskById.get(session.sourceTaskId) : undefined;
    const steps = sanitizeTaskModules(task?.modules);
    if (!task || !steps?.length) return undefined;
    if (session.isRegularMust) {
      return session.dayDate === task.dayDate
        ? steps
        : steps.map((step) => ({ ...step, status: 'pending' as const }));
    }
    const parts = partsByTask.get(session.sourceTaskId!)!;
    if (parts.length === 1) return steps;

    const openMinutes = steps.reduce((n, s) => n + (s.status === 'done' ? 0 : s.estimatedMinutes), 0);
    const partMinutes = parts.reduce((n, p) => n + sessions[p].estimatedMinutes, 0);
    const own = parts.indexOf(idx);
    let passed = 0;
    const mine = steps.filter((step) => {
      if (step.status === 'done') return own === 0;
      const middle = ((passed + step.estimatedMinutes / 2) / openMinutes) * partMinutes;
      passed += step.estimatedMinutes;
      let end = 0;
      const part = parts.findIndex((p) => middle < (end += sessions[p].estimatedMinutes));
      return own === (part === -1 ? parts.length - 1 : part);
    });
    return mine.length > 0 ? mine : undefined;
  });
}
