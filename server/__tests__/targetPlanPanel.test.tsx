import assert from 'node:assert/strict';
import test from 'node:test';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { TargetPlanPanel, switchPlan } from '../../src/components/TargetPlanPanel.tsx';
import { I18nProvider } from '../../src/i18n/index.tsx';
import { applyDailyHabitGoal } from '../../shared/dailyHabitGoal.ts';
import { applyDeadlineGoal } from '../../shared/deadlinePace.ts';
import type { SchedulingPreferences } from '../../shared/schedulingPreferences.ts';

const render = (prefs: SchedulingPreferences | undefined, language: 'en' | 'bn' = 'en') =>
  renderToStaticMarkup(
    <I18nProvider defaultLanguage={language}>
      <TargetPlanPanel
        prefs={prefs}
        startDate=""
        dueDate=""
        todayIso="2026-12-21"
        remainingUnits={600}
        unitLabel="pages"
        onPrefsChange={() => undefined}
        onHabitApply={() => undefined}
        onTargetDateChange={() => undefined}
      />
    </I18nProvider>
  );

test('the choice is always visible, also for a new target', () => {
  const html = render(undefined, 'bn');
  for (const text of ['কাজটা কীভাবে চলবে?', 'প্রতিদিন', 'টার্গেট তারিখের মধ্যে', 'অন্যভাবে']) assert.ok(html.includes(text), text);
  assert.ok(!html.includes('id="plan-date"') && !html.includes('id="habit-days"'));
});

test('a target-date plan shows its date, session and daily share', () => {
  const html = render(applyDeadlineGoal(undefined, { targetDate: '2027-02-18', sessionMinutes: 30, dailyTime: '20:00' }));
  assert.match(html, /id="plan-date"[^>]*value="2027-02-18"/);
  assert.match(html, /id="plan-time"[^>]*value="20:00"/);
  assert.match(html, /600 pages left over 60 days: 60 sessions, about 10 pages each, 30 min/);
  assert.match(render({ workFrequency: 'deadline_based', deadlineDate: '2026-12-01' }), /role="alert"/);
});

test('switching plans removes what belonged to the other plan', () => {
  const habit = applyDailyHabitGoal({ customInstructions: 'x' }, { startDate: '2026-12-21', goalDays: 90, sessionMinutes: 45 });
  assert.deepEqual(switchPlan(habit, 'deadline', '2027-01-31'), {
    customInstructions: 'x',
    workFrequency: 'deadline_based',
    completionUrgency: 'must_finish_before_deadline',
    deadlineDate: '2027-01-31',
    minSessionMinutes: 45,
    maxSessionMinutes: 45,
  });
  const other = switchPlan(habit, 'other', '');
  assert.equal(other.workFrequency, 'flexible');
  assert.equal(other.deadlineDate, undefined);
  assert.equal(other.mustHappenDaily, undefined);
  const daily = switchPlan({ workFrequency: 'selected_days', selectedDays: [1], excludedDays: [5] }, 'daily', '');
  assert.deepEqual(daily, { workFrequency: 'daily', mustHappenDaily: true });
});
