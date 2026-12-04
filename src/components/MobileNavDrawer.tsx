import React, { useCallback, useEffect, useRef } from 'react';
import { LogOut, Moon, Sun, X } from 'lucide-react';
import { type TranslationKey, useI18n } from '../i18n';
import type { ActiveTab } from '../types';
import { getMonthLabel } from '../utils/dateUtils';
import { WORKSPACE_NAV_ITEMS } from '../utils/navigation';
import { LanguageSwitcher } from './LanguageSwitcher';

interface MobileNavDrawerProps {
  isOpen: boolean;
  activeTab: ActiveTab;
  onSelectTab: (tab: ActiveTab) => void;
  onClose: () => void;
  returnFocusRef?: React.RefObject<HTMLButtonElement | null>;
  isDark: boolean;
  onToggleDark: () => void;
  selectedMonth: string;
  monthOptions: string[];
  onChangeMonth: (monthKey: string) => void;
  placeActiveTriggerCount: number;
  placeIsMonitoring: boolean;
  userDisplayName: string;
  userEmail?: string | null;
  onSignOut: () => void;
}

const FOCUSABLE_SELECTOR =
  'button:not([disabled]), a[href], select:not([disabled]), input:not([disabled]), [tabindex]:not([tabindex="-1"])';

export const MobileNavDrawer: React.FC<MobileNavDrawerProps> = ({
  isOpen,
  activeTab,
  onSelectTab,
  onClose,
  returnFocusRef,
  isDark,
  onToggleDark,
  selectedMonth,
  monthOptions,
  onChangeMonth,
  placeActiveTriggerCount,
  placeIsMonitoring,
  userDisplayName,
  userEmail,
  onSignOut,
}) => {
  const { t } = useI18n();
  const drawerRef = useRef<HTMLElement | null>(null);
  const closeButtonRef = useRef<HTMLButtonElement | null>(null);
  const previousOverflowRef = useRef<string>('');

  const handleCloseWithFocusRestore = useCallback(() => {
    onClose();
    if (typeof window !== 'undefined') {
      window.requestAnimationFrame(() => {
        returnFocusRef?.current?.focus();
      });
    }
  }, [onClose, returnFocusRef]);

  // Body scroll lock, Escape closing, and keyboard focus trap while drawer is open
  useEffect(() => {
    if (!isOpen || typeof document === 'undefined') return;

    previousOverflowRef.current = document.body.style.overflow;
    document.body.style.overflow = 'hidden';

    const focusTimer =
      typeof window !== 'undefined'
        ? window.requestAnimationFrame(() => {
            closeButtonRef.current?.focus();
          })
        : 0;

    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        event.preventDefault();
        handleCloseWithFocusRestore();
        return;
      }

      if (event.key === 'Tab' && drawerRef.current) {
        const focusables = Array.from(
          drawerRef.current.querySelectorAll<HTMLElement>(FOCUSABLE_SELECTOR)
        ).filter((el) => el.offsetParent !== null || el === document.activeElement);

        if (focusables.length === 0) return;
        const first = focusables[0];
        const last = focusables[focusables.length - 1];

        if (event.shiftKey) {
          if (document.activeElement === first || !drawerRef.current.contains(document.activeElement)) {
            event.preventDefault();
            last.focus();
          }
        } else if (
          document.activeElement === last ||
          !drawerRef.current.contains(document.activeElement)
        ) {
          event.preventDefault();
          first.focus();
        }
      }
    };

    document.addEventListener('keydown', handleKeyDown);

    return () => {
      if (typeof window !== 'undefined' && focusTimer) {
        window.cancelAnimationFrame(focusTimer);
      }
      document.removeEventListener('keydown', handleKeyDown);
      document.body.style.overflow = previousOverflowRef.current;
    };
  }, [isOpen, handleCloseWithFocusRestore]);

  // Automatically close the mobile drawer if viewport expands to desktop (lg >= 1024px)
  useEffect(() => {
    if (!isOpen || typeof window === 'undefined' || !window.matchMedia) return;
    const mql = window.matchMedia('(min-width: 1024px)');
    const onChange = (e: MediaQueryListEvent) => {
      if (e.matches) {
        onClose();
      }
    };
    if (mql.matches) {
      onClose();
      return;
    }
    mql.addEventListener('change', onChange);
    return () => mql.removeEventListener('change', onChange);
  }, [isOpen, onClose]);

  return (
    <>
      {/* Subtle backdrop overlay */}
      <div
        aria-hidden="true"
        data-testid="mobile-nav-backdrop"
        onClick={handleCloseWithFocusRestore}
        className={`fixed inset-0 z-40 lg:hidden bg-slate-950/45 backdrop-blur-[1px] transition-opacity duration-200 ${
          isOpen
            ? 'opacity-100 pointer-events-auto'
            : 'opacity-0 pointer-events-none'
        }`}
      />

      {/* Slide-in Side Navigation Drawer */}
      <aside
        id="mobile-nav-drawer"
        ref={drawerRef}
        role="dialog"
        aria-modal={isOpen ? 'true' : undefined}
        aria-label="Workspace navigation"
        aria-hidden={!isOpen}
        className={`fixed inset-y-0 left-0 z-50 lg:hidden w-[min(19rem,calc(100vw-2.75rem))] max-w-full bg-white dark:bg-slate-900 border-r border-slate-200 dark:border-slate-800 shadow-2xl flex flex-col transform transition-[transform,visibility] duration-200 ease-out ${
          isOpen
            ? 'translate-x-0 visible pointer-events-auto'
            : '-translate-x-full invisible pointer-events-none'
        }`}
      >
        {/* Drawer Header */}
        <div className="h-14 px-4 border-b border-slate-200 dark:border-slate-800 flex items-center justify-between gap-2 shrink-0">
          <span className="font-display text-lg font-bold tracking-tight text-slate-900 dark:text-white whitespace-nowrap">
            PaceFlow
          </span>
          <button
            ref={closeButtonRef}
            type="button"
            onClick={handleCloseWithFocusRestore}
            aria-label={t('nav.closeMenu')}
            className="min-w-[44px] min-h-[44px] -mr-2 inline-flex items-center justify-center rounded-lg text-slate-500 dark:text-slate-400 hover:text-slate-900 dark:hover:text-slate-100 hover:bg-slate-100 dark:hover:bg-slate-800 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-blue-600 transition-colors cursor-pointer"
          >
            <X className="w-5 h-5" aria-hidden="true" />
          </button>
        </div>

        {/* Scrollable Navigation Links */}
        <div className="flex-1 overflow-y-auto overscroll-contain p-3 space-y-3">
          {/* Month selector for narrow phones (< sm) where header hides select */}
          <div className="sm:hidden">
            <label
              htmlFor="mobile-drawer-month"
              className="block text-[11px] font-medium text-slate-500 dark:text-slate-400 mb-1 px-1"
            >
              {t('settings.activeMonth')}
            </label>
            <select
              id="mobile-drawer-month"
              value={selectedMonth}
              onChange={(e) => onChangeMonth(e.target.value)}
              className="w-full min-h-[44px] rounded-lg border border-slate-200 dark:border-slate-700 bg-slate-50 dark:bg-slate-950 px-3 py-2 text-xs font-medium text-slate-800 dark:text-slate-100 focus:outline-none focus:ring-2 focus:ring-blue-600"
            >
              {monthOptions.map((m) => (
                <option key={m} value={m}>
                  {getMonthLabel(m)}
                </option>
              ))}
            </select>
          </div>

          <nav aria-label="Mobile workspace navigation" className="space-y-1">
            {WORKSPACE_NAV_ITEMS.map((item) => {
              const Icon = item.icon;
              const active = activeTab === item.id;
              const showPlaceMonitorBadge =
                item.id === 'places' && (placeActiveTriggerCount > 0 || placeIsMonitoring);
              return (
                <button
                  key={item.id}
                  type="button"
                  onClick={() => onSelectTab(item.id)}
                  aria-current={active ? 'page' : undefined}
                  className={`w-full min-h-[44px] flex items-center justify-between gap-2 px-3.5 py-2.5 rounded-lg text-sm font-medium transition-colors cursor-pointer focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-blue-600 ${
                    active
                      ? 'bg-slate-900 dark:bg-blue-600 text-white'
                      : 'text-slate-700 dark:text-slate-300 hover:bg-slate-100 dark:hover:bg-slate-800 hover:text-slate-900 dark:hover:text-slate-100'
                  }`}
                >
                  <span className="flex items-center gap-3 min-w-0">
                    <Icon className="w-4 h-4 shrink-0" aria-hidden="true" />
                    <span className="truncate">
                      {t(`nav.${item.id}.label` as TranslationKey)}
                    </span>
                  </span>
                  {showPlaceMonitorBadge && (
                    <span
                      className={`px-1.5 py-0.5 rounded text-[10px] font-mono shrink-0 ${
                        placeActiveTriggerCount > 0
                          ? 'bg-amber-500 text-slate-950 font-bold'
                          : active
                          ? 'bg-white/20 text-white'
                          : 'bg-emerald-100 dark:bg-emerald-950/60 text-emerald-700 dark:text-emerald-300'
                      }`}
                    >
                      {placeActiveTriggerCount > 0 ? placeActiveTriggerCount : 'LIVE'}
                    </span>
                  )}
                </button>
              );
            })}
          </nav>
        </div>

        {/* Account / Profile, Language & Theme Footer */}
        <div className="p-3 border-t border-slate-200 dark:border-slate-800 space-y-2.5 shrink-0">
          <div className="flex items-center justify-between gap-2 px-1">
            <span className="text-[11px] font-medium text-slate-500 dark:text-slate-400">
              {t('language.title')}
            </span>
            <LanguageSwitcher compact />
          </div>

          <button
            type="button"
            onClick={onToggleDark}
            className="w-full min-h-[44px] flex items-center justify-between px-3 py-2 rounded-lg text-xs font-medium text-slate-600 dark:text-slate-300 hover:bg-slate-100 dark:hover:bg-slate-800 transition-colors cursor-pointer focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-blue-600"
          >
            <span>{isDark ? t('nav.darkMode') : t('nav.lightMode')}</span>
            {isDark ? (
              <Moon className="w-4 h-4" aria-hidden="true" />
            ) : (
              <Sun className="w-4 h-4" aria-hidden="true" />
            )}
          </button>

          <div className="flex items-center justify-between gap-2 px-3 py-2 rounded-lg bg-slate-50 dark:bg-slate-950 border border-slate-200 dark:border-slate-800">
            <div className="min-w-0">
              <p className="text-xs font-medium text-slate-900 dark:text-slate-100 truncate">
                {userDisplayName}
              </p>
              {userEmail && (
                <p className="text-[11px] text-slate-500 dark:text-slate-400 truncate">
                  {userEmail}
                </p>
              )}
            </div>
            <button
              type="button"
              onClick={() => {
                onClose();
                onSignOut();
              }}
              title={t('nav.signOut')}
              aria-label={t('nav.signOut')}
              className="min-w-[40px] min-h-[40px] inline-flex items-center justify-center rounded-md text-slate-500 hover:text-slate-900 dark:hover:text-slate-100 hover:bg-slate-200/70 dark:hover:bg-slate-800 transition-colors cursor-pointer shrink-0 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-blue-600"
            >
              <LogOut className="w-4 h-4" aria-hidden="true" />
            </button>
          </div>
        </div>
      </aside>
    </>
  );
};
