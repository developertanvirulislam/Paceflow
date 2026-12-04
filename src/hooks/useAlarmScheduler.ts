import { useCallback, useEffect, useRef, useState } from 'react';
import { DailyTask, KnockStyle } from '../types';
import { apiRequest } from '../services/apiClient';
import {
  addMinutesToHHMM,
  getTaskScheduledTime,
  playAlarmChime,
  sendBrowserNotification,
} from '../utils/alarmUtils';

export interface ActiveAlarmAlert {
  task: DailyTask;
  scheduledTime: string;
  message: string;
  waMeUrl: string;
  deliveredVia: 'whatsapp_cloud' | 'webhook' | 'wa_me_link' | 'pending';
}

interface UseAlarmSchedulerParams {
  todayDate: string;
  tasks: DailyTask[];
  autoAlarmEnabled: boolean;
  whatsappNumber: string;
  knockStyle: KnockStyle;
  onUpdateTaskAlarm: (taskId: string, scheduledTime: string, alarmEnabled: boolean) => Promise<void>;
}

export function useAlarmScheduler({
  todayDate,
  tasks,
  autoAlarmEnabled,
  whatsappNumber,
  knockStyle,
  onUpdateTaskAlarm,
}: UseAlarmSchedulerParams) {
  const [activeAlarm, setActiveAlarm] = useState<ActiveAlarmAlert | null>(null);
  const firedKeysRef = useRef<Set<string>>(new Set());

  const triggerKnockForTask = useCallback(
    async (task: DailyTask, playSound = true) => {
      const timeStr = getTaskScheduledTime(task);
      if (playSound) {
        playAlarmChime();
      }

      const defaultMsg = `PaceFlow (${timeStr}): Time for "${task.title}"`;
      sendBrowserNotification(`Due Now · ${timeStr}`, task.title);

      const cleanDigits = whatsappNumber.replace(/[^\d]/g, '');
      const fallbackWa = cleanDigits
        ? `https://wa.me/${cleanDigits}?text=${encodeURIComponent(defaultMsg)}`
        : `https://wa.me/?text=${encodeURIComponent(defaultMsg)}`;

      setActiveAlarm({
        task,
        scheduledTime: timeStr,
        message: defaultMsg,
        waMeUrl: fallbackWa,
        deliveredVia: 'pending',
      });

      try {
        const data = await apiRequest<{
          message?: string;
          waMeUrl?: string;
          deliveredVia?: 'whatsapp_cloud' | 'webhook' | 'wa_me_link';
        }>('/api/reminders/knock', {
          method: 'POST',
          authMode: 'required',
          bodyJson: {
            taskTitle: task.title,
            scheduledTime: timeStr,
            plannedUnits: task.plannedUnits,
            unitLabel: task.unitLabel,
            estimatedMinutes: task.estimatedMinutes,
            category: task.category,
            whatsappNumber,
            knockStyle,
          },
        });
        setActiveAlarm((prev) =>
          prev && prev.task.id === task.id
            ? {
                ...prev,
                message: data.message || prev.message,
                waMeUrl: data.waMeUrl || prev.waMeUrl,
                deliveredVia: data.deliveredVia || 'wa_me_link',
              }
            : prev
        );
      } catch {
        // Keep fallback alert active even if network knock fails
      }
    },
    [whatsappNumber, knockStyle]
  );

  useEffect(() => {
    if (!autoAlarmEnabled) return;

    const checkAlarms = () => {
      const now = new Date();
      const hh = String(now.getHours()).padStart(2, '0');
      const mm = String(now.getMinutes()).padStart(2, '0');
      const currentHHMM = `${hh}:${mm}`;

      const dueTask = tasks.find((t) => {
        if (t.dayDate !== todayDate || t.isDone || t.alarmEnabled === false) return false;
        const scheduled = getTaskScheduledTime(t);
        if (scheduled !== currentHHMM) return false;
        const key = `${t.id}:${t.dayDate}:${scheduled}`;
        return !firedKeysRef.current.has(key);
      });

      if (dueTask) {
        const scheduled = getTaskScheduledTime(dueTask);
        firedKeysRef.current.add(`${dueTask.id}:${dueTask.dayDate}:${scheduled}`);
        void triggerKnockForTask(dueTask, true);
      }
    };

    checkAlarms();
    const timer = setInterval(checkAlarms, 15000);
    return () => clearInterval(timer);
  }, [tasks, todayDate, autoAlarmEnabled, triggerKnockForTask]);

  const dismissAlarm = useCallback(() => {
    setActiveAlarm(null);
  }, []);

  const snoozeAlarm = useCallback(
    async (minutes = 15) => {
      if (!activeAlarm) return;
      const nextTime = addMinutesToHHMM(activeAlarm.scheduledTime, minutes);
      const taskId = activeAlarm.task.id;
      setActiveAlarm(null);
      await onUpdateTaskAlarm(taskId, nextTime, true);
    },
    [activeAlarm, onUpdateTaskAlarm]
  );

  return {
    activeAlarm,
    triggerKnockForTask,
    dismissAlarm,
    snoozeAlarm,
  };
}
