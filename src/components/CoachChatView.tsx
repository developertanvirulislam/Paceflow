import React, { useEffect, useMemo, useRef, useState } from 'react';
import { Send, Trash2 } from 'lucide-react';
import {
  ChatSpeedMode,
  CoachChatMessage,
  CoachRole,
  DailyTask,
  MonthlyTarget,
} from '../types';
import { apiRequest } from '../services/apiClient';
import { getTaskScheduledTime } from '../utils/alarmUtils';
import { useI18n, type TranslationKey } from '../i18n';

interface CoachChatViewProps {
  todayDate: string;
  monthKey: string;
  targets: MonthlyTarget[];
  tasks: DailyTask[];
}

const ROLE_OPTION_KEYS: Array<{
  id: CoachRole;
  labelKey: TranslationKey;
  descKey: TranslationKey;
}> = [
  {
    id: 'coach',
    labelKey: 'coach.role.coach.label',
    descKey: 'coach.role.coach.desc',
  },
  {
    id: 'strategist',
    labelKey: 'coach.role.strategist.label',
    descKey: 'coach.role.strategist.desc',
  },
  {
    id: 'banglish',
    labelKey: 'coach.role.banglish.label',
    descKey: 'coach.role.banglish.desc',
  },
];

const BANGLISH_PROMPTS = [
  'Ajke amar energy kom, 2 ghonta free ache — ki ki task age korbo?',
  'Ei mashe amar sob target thikmoto ses korte hole daily ki routine rakha uchit?',
  'Ekta quick motivation dao jate ami ekhon focus kore kaj start korte pari.',
];

export function CoachChatView({
  todayDate,
  monthKey,
  targets,
  tasks,
}: CoachChatViewProps) {
  const { t, language } = useI18n();
  const [coachRole, setCoachRole] = useState<CoachRole>('coach');
  const [speedMode, setSpeedMode] = useState<ChatSpeedMode>('balanced');
  const [messages, setMessages] = useState<CoachChatMessage[]>([]);
  const [draft, setDraft] = useState('');
  const [sending, setSending] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const threadEndRef = useRef<HTMLDivElement | null>(null);

  const monthTargets = useMemo(
    () => targets.filter((t) => t.monthKey === monthKey && !t.paused),
    [targets, monthKey]
  );

  const todayTasks = useMemo(
    () =>
      tasks
        .filter((t) => t.dayDate === todayDate)
        .sort((a, b) => getTaskScheduledTime(a).localeCompare(getTaskScheduledTime(b))),
    [tasks, todayDate]
  );

  useEffect(() => {
    threadEndRef.current?.scrollIntoView({ behavior: 'smooth' });
  }, [messages, sending]);

  const sendMessage = async (textOverride?: string) => {
    const content = (textOverride ?? draft).trim();
    if (!content || sending) return;

    const userMsg: CoachChatMessage = {
      id: `user-${Date.now()}`,
      role: 'user',
      text: content,
      timestamp: new Date().toLocaleTimeString(language === 'bn' ? 'bn-BD' : [], {
        hour: '2-digit',
        minute: '2-digit',
      }),
    };

    const nextHistory = messages.map((m) => ({ role: m.role, text: m.text }));

    setMessages((prev) => [...prev, userMsg]);
    if (!textOverride) setDraft('');
    setSending(true);
    setError(null);

    try {
      const data = await apiRequest<{
        reply: string;
        modelUsed?: string;
      }>('/api/ai/chat', {
        method: 'POST',
        authMode: 'required',
        bodyJson: {
          history: nextHistory,
          message: content,
          coachRole,
          speedMode,
          workspaceContext: {
            todayDate,
            monthKey,
            activeTargets: monthTargets.map((t) => ({
              title: t.title,
              completedUnits: t.completedUnits,
              totalUnits: t.totalUnits,
              unitLabel: t.unitLabel,
            })),
            todayTasks: todayTasks.map((t) => ({
              title: t.title,
              scheduledTime: getTaskScheduledTime(t),
              isDone: t.isDone,
              estimatedMinutes: t.estimatedMinutes,
            })),
          },
        },
      });

      const modelMsg: CoachChatMessage = {
        id: `model-${Date.now()}`,
        role: 'model',
        text: data.reply,
        timestamp: new Date().toLocaleTimeString(language === 'bn' ? 'bn-BD' : [], {
          hour: '2-digit',
          minute: '2-digit',
        }),
        modelUsed: data.modelUsed,
      };
      setMessages((prev) => [...prev, modelMsg]);
    } catch (err: unknown) {
      setError(err instanceof Error ? err.message : t('coach.errReach'));
    } finally {
      setSending(false);
    }
  };

  const handleSubmit = (e: React.FormEvent) => {
    e.preventDefault();
    void sendMessage();
  };

  const handleKeyDown = (e: React.KeyboardEvent<HTMLTextAreaElement>) => {
    if (e.key === 'Enter' && !e.shiftKey) {
      e.preventDefault();
      void sendMessage();
    }
  };

  const activeRoleMeta = ROLE_OPTION_KEYS.find((r) => r.id === coachRole)!;
  const activeRoleLabel = t(activeRoleMeta.labelKey);
  const activeRoleDesc = t(activeRoleMeta.descKey);
  const activeQuickPrompts: string[] =
    coachRole === 'coach'
      ? [t('coach.prompt.coach.1'), t('coach.prompt.coach.2'), t('coach.prompt.coach.3')]
      : coachRole === 'strategist'
      ? [
          t('coach.prompt.strategist.1'),
          t('coach.prompt.strategist.2'),
          t('coach.prompt.strategist.3'),
        ]
      : BANGLISH_PROMPTS;

  return (
    <div className="grid grid-cols-1 lg:grid-cols-12 gap-6 items-start">
      {/* Left Configuration Column */}
      <div className="lg:col-span-4 rounded-xl border border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-900 p-5 space-y-5">
        <div className="space-y-1">
          <h2 className="font-display text-base font-semibold text-slate-900 dark:text-slate-100">
            {t('coach.personaTitle')}
          </h2>
          <p className="text-xs text-slate-500 dark:text-slate-400">
            {t('coach.personaSubtitle')}
          </p>
        </div>

        <div className="space-y-2">
          <label className="block text-xs font-medium text-slate-600 dark:text-slate-400">
            {t('coach.assistantRoleLabel')}
          </label>
          <div className="space-y-2">
            {ROLE_OPTION_KEYS.map((opt) => {
              const selected = coachRole === opt.id;
              return (
                <button
                  key={opt.id}
                  type="button"
                  onClick={() => setCoachRole(opt.id)}
                  className={`w-full text-left rounded-lg border px-3.5 py-2.5 transition-colors cursor-pointer ${
                    selected
                      ? 'border-blue-600 bg-blue-50/70 dark:bg-blue-950/30 dark:border-blue-500'
                      : 'border-slate-200 dark:border-slate-800 hover:bg-slate-50 dark:hover:bg-slate-800/50'
                  }`}
                >
                  <p className="text-xs font-semibold text-slate-900 dark:text-slate-100">
                    {t(opt.labelKey)}
                  </p>
                  <p className="text-[11px] text-slate-500 dark:text-slate-400 mt-0.5 leading-relaxed">
                    {t(opt.descKey)}
                  </p>
                </button>
              );
            })}
          </div>
        </div>

        <div className="space-y-1.5">
          <label className="block text-xs font-medium text-slate-600 dark:text-slate-400">
            {t('coach.responseModeLabel')}
          </label>
          <div className="grid grid-cols-2 gap-1 p-1 bg-slate-100 dark:bg-slate-950 border border-slate-200 dark:border-slate-800 rounded-lg">
            <button
              type="button"
              onClick={() => setSpeedMode('balanced')}
              className={`py-2 text-xs font-medium rounded-md transition-colors cursor-pointer whitespace-nowrap ${
                speedMode === 'balanced'
                  ? 'bg-white dark:bg-slate-800 text-slate-900 dark:text-slate-100 shadow-xs'
                  : 'text-slate-600 dark:text-slate-400'
              }`}
            >
              {t('coach.speedBalanced')}
            </button>
            <button
              type="button"
              onClick={() => setSpeedMode('fast')}
              className={`py-2 text-xs font-medium rounded-md transition-colors cursor-pointer whitespace-nowrap ${
                speedMode === 'fast'
                  ? 'bg-white dark:bg-slate-800 text-slate-900 dark:text-slate-100 shadow-xs'
                  : 'text-slate-600 dark:text-slate-400'
              }`}
            >
              {t('coach.speedFast')}
            </button>
          </div>
        </div>

        <div className="pt-3 border-t border-slate-200 dark:border-slate-800 flex items-center justify-between text-xs text-slate-500 dark:text-slate-400 font-mono tabular-nums">
          <span>{t('coach.activeTargetsCount', { count: monthTargets.length })}</span>
          <span>·</span>
          <span>{t('coach.todayTasksCount', { count: todayTasks.length })}</span>
        </div>
      </div>

      {/* Right Multi-Turn Scrollable Thread */}
      <div className="lg:col-span-8 rounded-xl border border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-900 flex flex-col h-[560px]">
        <div className="px-5 py-4 border-b border-slate-200 dark:border-slate-800 flex items-center justify-between gap-4 shrink-0">
          <div className="min-w-0">
            <h3 className="font-display text-sm font-semibold text-slate-900 dark:text-slate-100 truncate">
              {t('coach.threadTitle', { role: activeRoleLabel })}
            </h3>
            <p className="text-xs text-slate-500 dark:text-slate-400 truncate mt-0.5">
              {activeRoleDesc}
            </p>
          </div>

          <button
            type="button"
            onClick={() => {
              setMessages([]);
              setError(null);
            }}
            disabled={messages.length === 0 || sending}
            className="inline-flex items-center gap-1.5 px-3 py-1.5 text-xs font-medium rounded-lg border border-slate-200 dark:border-slate-700 text-slate-600 dark:text-slate-300 hover:bg-slate-50 dark:hover:bg-slate-800 transition-colors cursor-pointer disabled:opacity-40 whitespace-nowrap shrink-0"
          >
            <Trash2 className="w-3.5 h-3.5" />
            <span>{t('coach.clearThreadBtn')}</span>
          </button>
        </div>

        {/* Scrollable Message Thread */}
        <div className="flex-1 overflow-y-auto px-5 py-5 space-y-4">
          {messages.length === 0 ? (
            <div className="h-full flex flex-col justify-center space-y-4 max-w-lg mx-auto">
              <div className="space-y-1 text-center">
                <p className="font-display text-sm font-semibold text-slate-900 dark:text-slate-100">
                  {t('coach.emptyTitle', { role: activeRoleLabel })}
                </p>
                <p className="text-xs text-slate-500 dark:text-slate-400">
                  {t('coach.emptySubtitle')}
                </p>
              </div>
              <div className="space-y-2">
                {activeQuickPrompts.map((prompt) => (
                  <button
                    key={prompt}
                    type="button"
                    onClick={() => void sendMessage(prompt)}
                    className="w-full text-left text-xs text-slate-700 dark:text-slate-200 rounded-lg border border-slate-200 dark:border-slate-800 bg-slate-50 dark:bg-slate-950 px-3.5 py-2.5 hover:border-blue-400 dark:hover:border-blue-600 transition-colors cursor-pointer"
                  >
                    {prompt}
                  </button>
                ))}
              </div>
            </div>
          ) : (
            messages.map((msg) => {
              const isUser = msg.role === 'user';
              return (
                <div
                  key={msg.id}
                  className={`flex flex-col ${isUser ? 'items-end' : 'items-start'}`}
                >
                  <div
                    className={`max-w-[85%] rounded-xl px-4 py-3 text-sm leading-relaxed whitespace-pre-wrap ${
                      isUser
                        ? 'bg-slate-900 dark:bg-blue-600 text-white'
                        : 'bg-slate-50 dark:bg-slate-950 border border-slate-200 dark:border-slate-800 text-slate-800 dark:text-slate-200'
                    }`}
                  >
                    {msg.text}
                  </div>
                  <span className="mt-1 text-[11px] text-slate-400 dark:text-slate-500 font-mono tabular-nums">
                    {isUser ? t('coach.youSender') : activeRoleLabel} · {msg.timestamp}
                  </span>
                </div>
              );
            })
          )}

          {sending && (
            <div className="flex flex-col items-start">
              <div className="rounded-xl px-4 py-3 text-xs text-slate-500 dark:text-slate-400 bg-slate-50 dark:bg-slate-950 border border-slate-200 dark:border-slate-800">
                {t('coach.thinking')}
              </div>
            </div>
          )}

          <div ref={threadEndRef} />
        </div>

        {error && (
          <div className="mx-5 mb-3 rounded-lg border border-red-200 dark:border-red-900/50 bg-red-50 dark:bg-red-950/30 px-3.5 py-2 text-xs text-red-700 dark:text-red-300 shrink-0">
            {error}
          </div>
        )}

        {/* Composer */}
        <form
          onSubmit={handleSubmit}
          className="px-5 py-3.5 border-t border-slate-200 dark:border-slate-800 flex items-end gap-3 shrink-0"
        >
          <textarea
            rows={2}
            value={draft}
            onChange={(e) => setDraft(e.target.value)}
            onKeyDown={handleKeyDown}
            placeholder={t('coach.composerPlaceholder')}
            className="flex-1 resize-none rounded-lg border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-950 px-3.5 py-2 text-sm text-slate-900 dark:text-slate-100 placeholder:text-slate-400 focus:outline-none focus:ring-2 focus:ring-blue-600"
          />
          <button
            type="submit"
            disabled={!draft.trim() || sending}
            className="inline-flex items-center gap-1.5 px-4 py-2.5 text-xs font-medium rounded-lg bg-slate-900 dark:bg-blue-600 text-white hover:bg-slate-800 dark:hover:bg-blue-500 transition-colors cursor-pointer disabled:opacity-50 whitespace-nowrap shrink-0"
          >
            <Send className="w-3.5 h-3.5" />
            <span>{t('coach.sendBtn')}</span>
          </button>
        </form>
      </div>
    </div>
  );
}
