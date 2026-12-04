import {
  BarChart3,
  BedDouble,
  Bell,
  BookOpen,
  Calendar,
  CalendarClock,
  CalendarDays,
  CheckSquare,
  Layers,
  MapPin,
  MessageSquareText,
  Settings,
  Target,
} from 'lucide-react';
import type { ActiveTab } from '../types';

export interface WorkspaceNavItem {
  id: ActiveTab;
  label: string;
  shortLabel: string;
  icon: typeof CheckSquare;
}

export const WORKSPACE_NAV_ITEMS: WorkspaceNavItem[] = [
  { id: 'today', label: 'Today Focus', shortLabel: 'Today', icon: CheckSquare },
  { id: 'week', label: 'Weekly Flow', shortLabel: 'Week', icon: CalendarDays },
  { id: 'month', label: 'Monthly Targets', shortLabel: 'Monthly', icon: Target },
  { id: 'classes', label: 'Class Routine', shortLabel: 'Classes', icon: BookOpen },
  { id: 'sleep', label: 'Sleep Schedule', shortLabel: 'Sleep', icon: BedDouble },
  { id: 'environments', label: 'Environments', shortLabel: 'Envs', icon: Layers },
  { id: 'distribution', label: 'Distribution', shortLabel: 'Distribute', icon: CalendarClock },
  { id: 'calendar', label: 'Calendar & Tasks', shortLabel: 'Calendar', icon: Calendar },
  { id: 'alarms', label: 'Alarms & Push', shortLabel: 'Alarms', icon: Bell },
  { id: 'places', label: 'Place Alarms', shortLabel: 'Places', icon: MapPin },
  { id: 'insights', label: 'History & Insights', shortLabel: 'Insights', icon: BarChart3 },
  { id: 'chat', label: 'Coach Chat', shortLabel: 'Chat', icon: MessageSquareText },
  { id: 'settings', label: 'Settings & Integrations', shortLabel: 'Settings', icon: Settings },
];

const VALID_TAB_SET = new Set<string>(WORKSPACE_NAV_ITEMS.map((item) => item.id));

export function isValidActiveTab(value: unknown): value is ActiveTab {
  return typeof value === 'string' && VALID_TAB_SET.has(value);
}

/**
 * Safely resolves an ActiveTab from URL hash or history state without disturbing OAuth hash fragments.
 */
export function parseActiveTabFromLocation(
  hash: string,
  historyState?: unknown
): ActiveTab {
  if (historyState && typeof historyState === 'object' && 'tab' in historyState) {
    const stateTab = (historyState as { tab?: unknown }).tab;
    if (stateTab === 'ai') return 'distribution';
    if (isValidActiveTab(stateTab)) {
      return stateTab;
    }
  }

  const trimmed = (hash || '').replace(/^#\/?/, '').trim();
  if (trimmed && !trimmed.includes('=')) {
    if (trimmed === 'ai') return 'distribution';
    if (isValidActiveTab(trimmed)) {
      return trimmed;
    }
  }

  return 'today';
}

export function buildHashUrlForTab(
  loc: { pathname: string; search: string; hash: string },
  tab: ActiveTab
): string {
  // Never clobber OAuth/token hash fragments if present
  if (loc.hash && loc.hash.includes('=')) {
    return `${loc.pathname}${loc.search}${loc.hash}`;
  }
  return `${loc.pathname}${loc.search}#${tab}`;
}
