import React from 'react';
import { Globe } from 'lucide-react';
import { useI18n } from '../i18n';
import type { AppLanguage } from '../types';

interface LanguageSwitcherProps {
  compact?: boolean;
  className?: string;
}

export const LanguageSwitcher: React.FC<LanguageSwitcherProps> = ({
  compact = false,
  className = '',
}) => {
  const { language, setLanguage, t } = useI18n();

  const handleSelect = (nextLang: AppLanguage) => {
    if (nextLang !== language) {
      setLanguage(nextLang);
    }
  };

  return (
    <div
      role="group"
      aria-label={t('language.title')}
      data-testid="language-switcher"
      className={`inline-flex items-center gap-1 rounded-xl border border-slate-200 dark:border-slate-700 bg-slate-100/90 dark:bg-slate-800/80 p-0.5 ${className}`}
    >
      {!compact && (
        <span className="pl-2 pr-1 text-slate-400 dark:text-slate-500 flex items-center">
          <Globe className="w-3.5 h-3.5" aria-hidden="true" />
        </span>
      )}
      <button
        type="button"
        onClick={() => handleSelect('bn')}
        aria-pressed={language === 'bn'}
        title={t('language.switchToBn')}
        className={`px-2.5 py-1 rounded-lg text-xs font-medium transition-colors cursor-pointer ${
          language === 'bn'
            ? 'bg-white dark:bg-slate-900 text-slate-900 dark:text-white shadow-xs'
            : 'text-slate-600 dark:text-slate-300 hover:text-slate-900 dark:hover:text-white'
        }`}
      >
        {t('language.bn')}
      </button>
      <button
        type="button"
        onClick={() => handleSelect('en')}
        aria-pressed={language === 'en'}
        title={t('language.switchToEn')}
        className={`px-2.5 py-1 rounded-lg text-xs font-medium transition-colors cursor-pointer ${
          language === 'en'
            ? 'bg-white dark:bg-slate-900 text-slate-900 dark:text-white shadow-xs'
            : 'text-slate-600 dark:text-slate-300 hover:text-slate-900 dark:hover:text-white'
        }`}
      >
        {t('language.en')}
      </button>
    </div>
  );
};
