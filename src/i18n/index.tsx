import React, { createContext, useCallback, useContext, useEffect, useMemo, useState } from 'react';
import type { AppLanguage, TargetCategory, TimeBlock } from '../types';
import { bnLocale } from './locales/bn';
import { enLocale, type TranslationKey } from './locales/en';

export type { TranslationKey };

export const LANGUAGE_STORAGE_KEY = 'paceflow_language';

const DICTIONARIES: Record<AppLanguage, Record<TranslationKey, string>> = {
  bn: bnLocale,
  en: enLocale,
};

export interface I18nContextValue {
  language: AppLanguage;
  setLanguage: (lang: AppLanguage) => void;
  t: (key: TranslationKey, vars?: Record<string, string | number>) => string;
  formatDate: (dateStr: string | Date, options?: Intl.DateTimeFormatOptions) => string;
  formatNumber: (value: number, options?: Intl.NumberFormatOptions) => string;
}

export function translateKey(
  language: AppLanguage,
  key: TranslationKey,
  vars?: Record<string, string | number>
): string {
  const primaryDict = DICTIONARIES[language] || bnLocale;
  const template = primaryDict[key] ?? enLocale[key] ?? key;
  if (!vars) return template;
  return template.replace(/\{\{(\w+)\}\}/g, (_match, name: string) => {
    const val = vars[name];
    return val === undefined || val === null ? '' : String(val);
  });
}

function formatWithLang(
  language: AppLanguage,
  dateInput: string | Date,
  options?: Intl.DateTimeFormatOptions
): string {
  const locale = language === 'bn' ? 'bn-BD' : 'en-US';
  const dateObj =
    typeof dateInput === 'string'
      ? /^\d{4}-\d{2}-\d{2}$/.test(dateInput)
        ? new Date(`${dateInput}T12:00:00+06:00`)
        : new Date(dateInput)
      : dateInput;
  if (Number.isNaN(dateObj.getTime())) {
    return typeof dateInput === 'string' ? dateInput : '';
  }
  return new Intl.DateTimeFormat(locale, {
    timeZone: 'Asia/Dhaka',
    ...options,
  }).format(dateObj);
}

function formatNumberWithLang(
  language: AppLanguage,
  value: number,
  options?: Intl.NumberFormatOptions
): string {
  const locale = language === 'bn' ? 'bn-BD' : 'en-US';
  return new Intl.NumberFormat(locale, options).format(value);
}

// Standalone fallback context defaults to 'en' so isolated legacy unit tests
// rendering components without <I18nProvider> continue asserting standard English strings,
// while <I18nProvider> inside the live application defaults to 'bn' (Bangla).
const defaultContextValue: I18nContextValue = {
  language: 'en',
  setLanguage: () => {},
  t: (key, vars) => translateKey('en', key, vars),
  formatDate: (dateInput, options) => formatWithLang('en', dateInput, options),
  formatNumber: (value, options) => formatNumberWithLang('en', value, options),
};

const I18nContext = createContext<I18nContextValue>(defaultContextValue);

export function readStoredLanguage(): AppLanguage | null {
  if (typeof window === 'undefined') return null;
  try {
    const raw = window.localStorage.getItem(LANGUAGE_STORAGE_KEY);
    if (raw === 'bn' || raw === 'en') return raw;
  } catch {
    // ignore storage restriction
  }
  return null;
}

export function writeStoredLanguage(lang: AppLanguage): void {
  if (typeof window === 'undefined') return;
  try {
    window.localStorage.setItem(LANGUAGE_STORAGE_KEY, lang);
  } catch {
    // ignore storage restriction
  }
}

export interface I18nProviderProps {
  children: React.ReactNode;
  userPreferredLanguage?: AppLanguage;
  onPersistLanguage?: (lang: AppLanguage) => Promise<void> | void;
  defaultLanguage?: AppLanguage;
}

export const I18nProvider: React.FC<I18nProviderProps> = ({
  children,
  userPreferredLanguage,
  onPersistLanguage,
  defaultLanguage = 'bn',
}) => {
  const [language, setLanguageState] = useState<AppLanguage>(() => {
    if (userPreferredLanguage === 'bn' || userPreferredLanguage === 'en') {
      return userPreferredLanguage;
    }
    return readStoredLanguage() ?? defaultLanguage;
  });

  // Sync when Firestore user profile preference loads or changes across devices
  useEffect(() => {
    if (userPreferredLanguage === 'bn' || userPreferredLanguage === 'en') {
      setLanguageState(userPreferredLanguage);
      writeStoredLanguage(userPreferredLanguage);
    }
  }, [userPreferredLanguage]);

  // Keep <html lang="..."> synced for screen readers & typography shaping
  useEffect(() => {
    if (typeof document !== 'undefined') {
      document.documentElement.lang = language;
    }
  }, [language]);

  const setLanguage = useCallback(
    (nextLang: AppLanguage) => {
      const normalized: AppLanguage = nextLang === 'en' ? 'en' : 'bn';
      setLanguageState(normalized);
      writeStoredLanguage(normalized);
      if (onPersistLanguage) {
        void Promise.resolve(onPersistLanguage(normalized)).catch(() => {
          // Persisted locally even if offline or unauthenticated
        });
      }
    },
    [onPersistLanguage]
  );

  const t = useCallback(
    (key: TranslationKey, vars?: Record<string, string | number>) =>
      translateKey(language, key, vars),
    [language]
  );

  const formatDate = useCallback(
    (dateInput: string | Date, options?: Intl.DateTimeFormatOptions) =>
      formatWithLang(language, dateInput, options),
    [language]
  );

  const formatNumber = useCallback(
    (value: number, options?: Intl.NumberFormatOptions) =>
      formatNumberWithLang(language, value, options),
    [language]
  );

  const value = useMemo<I18nContextValue>(
    () => ({
      language,
      setLanguage,
      t,
      formatDate,
      formatNumber,
    }),
    [language, setLanguage, t, formatDate, formatNumber]
  );

  return <I18nContext.Provider value={value}>{children}</I18nContext.Provider>;
};

export function useI18n(): I18nContextValue {
  return useContext(I18nContext);
}

export function getTranslatedCategoryLabel(
  category: TargetCategory,
  t: I18nContextValue['t']
): string {
  const key = `category.${category}` as TranslationKey;
  return t(key);
}

export function getTranslatedTimeBlockLabel(
  timeBlock: TimeBlock | 'any',
  t: I18nContextValue['t']
): string {
  const key = `timeBlock.${timeBlock}` as TranslationKey;
  return t(key);
}
