import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { MobileNavDrawer } from '../../src/components/MobileNavDrawer.tsx';
import {
  buildHashUrlForTab,
  isValidActiveTab,
  parseActiveTabFromLocation,
  WORKSPACE_NAV_ITEMS,
} from '../../src/utils/navigation.ts';

const EXPECTED_DESTINATIONS: Array<{ id: string; label: string; shortLabel: string }> = [
  { id: 'today', label: 'Today Focus', shortLabel: 'Today' },
  { id: 'week', label: 'Weekly Flow', shortLabel: 'Week' },
  { id: 'month', label: 'Monthly Targets', shortLabel: 'Monthly' },
  { id: 'classes', label: 'Class Routine', shortLabel: 'Classes' },
  { id: 'sleep', label: 'Sleep Schedule', shortLabel: 'Sleep' },
  { id: 'environments', label: 'Environments', shortLabel: 'Envs' },
  { id: 'distribution', label: 'Distribution', shortLabel: 'Distribute' },
  { id: 'calendar', label: 'Calendar & Tasks', shortLabel: 'Calendar' },
  { id: 'alarms', label: 'Alarms & Push', shortLabel: 'Alarms' },
  { id: 'places', label: 'Place Alarms', shortLabel: 'Places' },
  { id: 'insights', label: 'History & Insights', shortLabel: 'Insights' },
  { id: 'chat', label: 'Coach Chat', shortLabel: 'Chat' },
  { id: 'settings', label: 'Settings & Integrations', shortLabel: 'Settings' },
];

test('WORKSPACE_NAV_ITEMS preserves all 13 existing destinations verbatim with no extra items', () => {
  assert.equal(WORKSPACE_NAV_ITEMS.length, EXPECTED_DESTINATIONS.length);
  const actual = WORKSPACE_NAV_ITEMS.map(({ id, label, shortLabel }) => ({
    id,
    label,
    shortLabel,
  }));
  assert.deepEqual(actual, EXPECTED_DESTINATIONS);
});

test('browser history helpers parse Back/Forward tab state and protect OAuth fragments', () => {
  assert.equal(isValidActiveTab('distribution'), true);
  assert.equal(isValidActiveTab('ai'), false);
  assert.equal(isValidActiveTab('invented_tab'), false);

  assert.equal(parseActiveTabFromLocation('#week', undefined), 'week');
  assert.equal(parseActiveTabFromLocation('#/insights', null), 'insights');
  assert.equal(parseActiveTabFromLocation('#ai', null), 'distribution');
  assert.equal(parseActiveTabFromLocation('#/ai', null), 'distribution');
  assert.equal(parseActiveTabFromLocation('', { tab: 'ai' }), 'distribution');
  assert.equal(parseActiveTabFromLocation('', { tab: 'classes' }), 'classes');
  assert.equal(parseActiveTabFromLocation('#unknown', { tab: 'alarms' }), 'alarms');
  assert.equal(parseActiveTabFromLocation('#unknown', null), 'today');
  assert.equal(parseActiveTabFromLocation('#access_token=abc123&token_type=bearer', null), 'today');

  assert.equal(
    buildHashUrlForTab({ pathname: '/app', search: '?month=2026-11', hash: '#today' }, 'environments'),
    '/app?month=2026-11#environments'
  );
  assert.equal(
    buildHashUrlForTab(
      { pathname: '/', search: '', hash: '#access_token=secret&expires_in=3600' },
      'settings'
    ),
    '/#access_token=secret&expires_in=3600'
  );
});

test('MobileNavDrawer renders all destinations, active highlight, touch targets, and account controls when open', () => {
  const html = renderToStaticMarkup(
    <MobileNavDrawer
      isOpen={true}
      activeTab="insights"
      onSelectTab={() => {}}
      onClose={() => {}}
      isDark={false}
      onToggleDark={() => {}}
      selectedMonth="2026-11"
      monthOptions={['2026-10', '2026-11', '2026-12']}
      onChangeMonth={() => {}}
      placeActiveTriggerCount={2}
      placeIsMonitoring={true}
      userDisplayName="Arefin"
      userEmail="arefin@example.com"
      onSignOut={() => {}}
    />
  );

  assert.ok(html.includes('id="mobile-nav-drawer"'));
  assert.ok(html.includes('role="dialog"'));
  assert.ok(html.includes('aria-modal="true"'));
  assert.ok(html.includes('aria-hidden="false"'));
  assert.ok(html.includes('data-testid="mobile-nav-backdrop"'));
  assert.ok(html.includes('aria-label="Close navigation menu"'));
  assert.ok(html.includes('overflow-y-auto'));
  assert.ok(html.includes('min-h-[44px]'));
  assert.ok(html.includes('translate-x-0'));
  assert.ok(html.includes('aria-label="Sign out"'));
  assert.ok(html.includes('Arefin'));
  assert.ok(html.includes('arefin@example.com'));
  assert.ok(html.includes('Light Theme'));
  assert.ok(html.includes('Active Month'));
  assert.ok(html.includes('>2<'));

  for (const dest of EXPECTED_DESTINATIONS) {
    const htmlEscapedLabel = dest.label.replace(/&/g, '&amp;');
    assert.ok(
      html.includes(`>${htmlEscapedLabel}<`),
      `Missing destination label in mobile drawer: ${dest.label}`
    );
  }

  const currentMatches = html.match(/aria-current="page"/g) || [];
  assert.equal(currentMatches.length, 1);
  assert.ok(html.includes('aria-current="page"'));
});

test('MobileNavDrawer stays hidden from screen readers and off-canvas when closed', () => {
  const html = renderToStaticMarkup(
    <MobileNavDrawer
      isOpen={false}
      activeTab="today"
      onSelectTab={() => {}}
      onClose={() => {}}
      isDark={true}
      onToggleDark={() => {}}
      selectedMonth="2026-11"
      monthOptions={['2026-11']}
      onChangeMonth={() => {}}
      placeActiveTriggerCount={0}
      placeIsMonitoring={true}
      userDisplayName="Arefin"
      userEmail={null}
      onSignOut={() => {}}
    />
  );

  assert.ok(html.includes('-translate-x-full'));
  assert.ok(html.includes('invisible'));
  assert.ok(html.includes('aria-hidden="true"'));
  assert.equal(html.includes('aria-modal="true"'), false);
  assert.ok(html.includes('LIVE'));
  assert.ok(html.includes('Dark Theme'));
});

test('App shell removes fixed bottom nav, reserves no bottom nav padding, and wires hamburger + desktop sidebar + Back/Forward history', () => {
  const appSource = fs.readFileSync(path.resolve(process.cwd(), 'src/App.tsx'), 'utf8');
  const drawerSource = fs.readFileSync(
    path.resolve(process.cwd(), 'src/components/MobileNavDrawer.tsx'),
    'utf8'
  );

  assert.equal(appSource.includes('Mobile navigation'), false);
  assert.equal(appSource.includes('fixed bottom-0'), false);
  assert.equal(appSource.includes('pb-16 lg:pb-0'), false);

  assert.ok(appSource.includes('hidden lg:flex lg:flex-col lg:w-60'));
  assert.ok(appSource.includes('aria-label="Open navigation menu"'));
  assert.ok(appSource.includes('aria-controls="mobile-nav-drawer"'));
  assert.ok(appSource.includes('<MobileNavDrawer'));
  assert.ok(appSource.includes("window.addEventListener('popstate'"));
  assert.ok(appSource.includes("window.addEventListener('hashchange'"));
  assert.ok(appSource.includes('window.history.pushState'));

  assert.ok(drawerSource.includes("document.body.style.overflow = 'hidden'"));
  assert.ok(drawerSource.includes("event.key === 'Escape'"));
  assert.ok(drawerSource.includes("event.key === 'Tab'"));
  assert.ok(drawerSource.includes("window.matchMedia('(min-width: 1024px)')"));
});
