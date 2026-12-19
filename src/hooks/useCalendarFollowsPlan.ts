import { useCallback, useEffect, useRef, useState } from 'react';
import { ApiClientError } from '../services/apiClientCore';
import type { DailyTask } from '../types';
import type { CalendarFollowResult } from '../utils/calendarConflicts';

/** The saved tasks that came and went with a plan. */
export interface AppliedPlan {
  createdTaskIds: string[];
  replacedTaskIds: string[];
}

export type CalendarFollowState =
  | { name: 'idle' }
  | { name: 'working' }
  | { name: 'done'; result: CalendarFollowResult }
  | { name: 'needs_connection' }
  | { name: 'failed' };

interface CalendarFollowParams {
  uid: string | undefined;
  tasks: DailyTask[];
  isConnected: boolean;
  onSync: (tasks: DailyTask[]) => Promise<CalendarFollowResult>;
  onConnect: () => Promise<void>;
}

const SETTLE_MS = 2_000;
const GIVE_UP_MS = 15_000;

const preferenceKey = (uid: string) => `paceflow_calendar_follow_${uid}`;

function readPreference(uid: string | undefined): boolean | null {
  if (!uid || typeof localStorage === 'undefined') return null;
  const stored = localStorage.getItem(preferenceKey(uid));
  return stored === null ? null : stored === 'on';
}

/** Keeps Google Calendar in step with the schedule each time a plan is applied. */
export function useCalendarFollowsPlan({ uid, tasks, isConnected, onSync, onConnect }: CalendarFollowParams) {
  /** null: this person has not connected Google on this device. */
  const [isOn, setIsOn] = useState<boolean | null>(() => readPreference(uid));
  const [state, setState] = useState<CalendarFollowState>({ name: 'idle' });
  const [pending, setPending] = useState<AppliedPlan | null>(null);
  const [isRunning, setIsRunning] = useState(false);
  const latest = useRef({ uid, onSync });
  latest.current = { uid, onSync };

  useEffect(() => {
    setIsOn(readPreference(uid));
    setPending(null);
    setState({ name: 'idle' });
  }, [uid]);

  const choose = useCallback(
    (next: boolean | null) => {
      if (!uid) return;
      if (next === null) localStorage.removeItem(preferenceKey(uid));
      else localStorage.setItem(preferenceKey(uid), next ? 'on' : 'off');
      setIsOn(next);
    },
    [uid]
  );

  useEffect(() => {
    // Read again: right after a change of account, `isOn` still belongs to the one before.
    if (isConnected && isOn === null && readPreference(uid) === null) choose(true);
  }, [choose, isConnected, isOn, uid]);

  useEffect(() => {
    if (!pending || isRunning) return;
    const ids = new Set(tasks.map((task) => task.id));
    const isSaved = pending.createdTaskIds.every((id) => ids.has(id));
    const isCleared = !pending.replacedTaskIds.some((id) => ids.has(id));
    // The tasks reach this screen in parts; a half-loaded plan must not reach the calendar.
    const timer = setTimeout(
      async () => {
        setPending(null);
        if (!isSaved) {
          setState({ name: 'failed' });
          return;
        }
        const startedFor = latest.current.uid;
        const settle = (next: CalendarFollowState) => {
          if (latest.current.uid === startedFor) setState(next);
        };
        setIsRunning(true);
        try {
          settle({ name: 'done', result: await latest.current.onSync(tasks) });
        } catch (err) {
          const isSignedOut =
            err instanceof ApiClientError &&
            (err.code === 'reauthorization_required' || err.status === 401);
          settle({ name: isSignedOut ? 'needs_connection' : 'failed' });
        } finally {
          setIsRunning(false);
        }
      },
      isSaved && isCleared ? SETTLE_MS : GIVE_UP_MS
    );
    return () => clearTimeout(timer);
  }, [isRunning, pending, tasks]);

  const start = useCallback((plan: AppliedPlan) => {
    setPending(plan);
    setState({ name: 'working' });
  }, []);

  const planApplied = useCallback(
    (plan: AppliedPlan) => {
      if (isOn) start(plan);
    },
    [isOn, start]
  );

  const retry = useCallback(() => start({ createdTaskIds: [], replacedTaskIds: [] }), [start]);

  const connectAndRetry = useCallback(async () => {
    await onConnect();
    retry();
  }, [onConnect, retry]);

  return {
    isOn,
    state,
    setIsOn: choose,
    forget: useCallback(() => choose(null), [choose]),
    planApplied,
    retry,
    connectAndRetry,
    dismiss: useCallback(() => setState({ name: 'idle' }), []),
  };
}
