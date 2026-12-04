import { useEffect, useRef, useState } from 'react';
import { Award, CheckCircle2, Trophy } from 'lucide-react';
import { motion } from 'motion/react';
import { useI18n, type TranslationKey } from '../i18n';

export const MILESTONE_THRESHOLDS = [25, 50, 75, 100] as const;
export type MilestoneThreshold = (typeof MILESTONE_THRESHOLDS)[number];

interface MilestoneConfig {
  threshold: MilestoneThreshold;
  label: string;
  congratsKey: TranslationKey;
}

const MILESTONE_META: Record<MilestoneThreshold, MilestoneConfig> = {
  25: {
    threshold: 25,
    label: '25%',
    congratsKey: 'milestone.congrats.25',
  },
  50: {
    threshold: 50,
    label: '50%',
    congratsKey: 'milestone.congrats.50',
  },
  75: {
    threshold: 75,
    label: '75%',
    congratsKey: 'milestone.congrats.75',
  },
  100: {
    threshold: 100,
    label: '100%',
    congratsKey: 'milestone.congrats.100',
  },
};

export function getReachedMilestones(completedUnits: number, totalUnits: number): MilestoneThreshold[] {
  if (totalUnits <= 0) return [];
  const pct = Math.min(100, (completedUnits / totalUnits) * 100);
  return MILESTONE_THRESHOLDS.filter((t) => pct >= t);
}

export function getHighestMilestone(
  completedUnits: number,
  totalUnits: number
): MilestoneThreshold | null {
  const reached = getReachedMilestones(completedUnits, totalUnits);
  return reached.length > 0 ? reached[reached.length - 1] : null;
}

interface MilestonesProps {
  completedUnits: number;
  totalUnits: number;
  targetTitle?: string;
}

export function Milestones({ completedUnits, totalUnits, targetTitle }: MilestonesProps) {
  const { t } = useI18n();
  const highest = getHighestMilestone(completedUnits, totalUnits);
  const reached = getReachedMilestones(completedUnits, totalUnits);
  const prevHighestRef = useRef<MilestoneThreshold | null>(highest);
  const [justUnlocked, setJustUnlocked] = useState(false);

  useEffect(() => {
    const prev = prevHighestRef.current;
    if (highest !== null && (prev === null || highest > prev)) {
      setJustUnlocked(true);
      const timer = setTimeout(() => setJustUnlocked(false), 2400);
      prevHighestRef.current = highest;
      return () => clearTimeout(timer);
    }
    prevHighestRef.current = highest;
  }, [highest]);

  if (!highest) {
    return null;
  }

  const meta = MILESTONE_META[highest];
  const congratsText = t(meta.congratsKey);
  const isComplete = highest === 100;
  const Icon = isComplete ? Trophy : highest >= 75 ? Award : CheckCircle2;

  return (
    <motion.div
      initial={justUnlocked ? { opacity: 0, scale: 0.96 } : false}
      animate={{ opacity: 1, scale: 1 }}
      transition={{ duration: 0.18, ease: [0.16, 1, 0.3, 1] }}
      aria-label={
        targetTitle
          ? t('milestone.ariaWithTitle', { title: targetTitle, pct: meta.label, text: congratsText })
          : t('milestone.ariaNoTitle', { pct: meta.label, text: congratsText })
      }
      className="mt-2.5 flex flex-wrap items-center justify-between gap-2"
    >
      <div
        className={`inline-flex items-center gap-2 rounded-md border px-2.5 py-1 text-xs font-medium transition-colors ${
          isComplete
            ? 'border-green-200 dark:border-green-900/60 bg-green-50 dark:bg-green-950/40 text-green-800 dark:text-green-300'
            : 'border-blue-200 dark:border-blue-900/60 bg-blue-50 dark:bg-blue-950/40 text-blue-800 dark:text-blue-300'
        }`}
      >
        <Icon className="w-3.5 h-3.5 shrink-0" />
        <span className="font-mono tabular-nums font-semibold">{meta.label}</span>
        <span aria-hidden="true">·</span>
        <span>{congratsText}</span>
      </div>

      <div className="flex items-center gap-2 font-mono tabular-nums text-[11px] text-slate-400 dark:text-slate-500">
        {MILESTONE_THRESHOLDS.map((threshold) => {
          const unlocked = reached.includes(threshold);
          return (
            <span
              key={threshold}
              className={
                unlocked
                  ? isComplete
                    ? 'text-green-600 dark:text-green-400 font-semibold'
                    : 'text-blue-600 dark:text-blue-400 font-semibold'
                  : 'text-slate-400 dark:text-slate-600'
              }
            >
              {threshold}%
            </span>
          );
        })}
      </div>
    </motion.div>
  );
}
