import assert from 'node:assert/strict';
import test from 'node:test';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { DailyHabitGoalPanel } from '../../src/components/DailyHabitGoalPanel.tsx';
import { I18nProvider } from '../../src/i18n/index.tsx';
import { applyDailyHabitGoal } from '../../shared/dailyHabitGoal.ts';

const habitPrefs = applyDailyHabitGoal(undefined, {
  startDate: '2026-12-21',
  goalDays: 120,
  sessionMinutes: 60,
  dailyTime: '21:00',
});

test('the panel shows a saved habit goal: days, start, daily time and session length', () => {
  const html = renderToStaticMarkup(
    <DailyHabitGoalPanel prefs={habitPrefs} startDate="2026-12-21" todayIso="2026-12-18" onApply={() => undefined} />
  );
  assert.match(html, /Daily habit goal/);
  assert.match(html, /id="habit-days"[^>]*value="120"/);
  assert.match(html, /id="habit-start"[^>]*value="2026-12-21"/);
  assert.match(html, /id="habit-time"[^>]*value="21:00"/);
  assert.match(html, /id="habit-minutes"[^>]*value="60"/);
  assert.match(html, /Every day for 120 days, until 2027-04-19, at 21:00 for 60 min/);
});

test('a target without a goal starts empty, from today, and explains what to enter (Bangla)', () => {
  const html = renderToStaticMarkup(
    <I18nProvider defaultLanguage="bn">
      <DailyHabitGoalPanel prefs={{ workFrequency: 'daily' }} startDate="" todayIso="2026-12-18" onApply={() => undefined} />
    </I18nProvider>
  );
  assert.match(html, /দৈনিক অভ্যাস লক্ষ্য/);
  assert.match(html, /id="habit-days"[^>]*value=""/);
  assert.match(html, /id="habit-start"[^>]*value="2026-12-18"/);
  assert.match(html, /কত দিন করবেন লিখুন/);
});
