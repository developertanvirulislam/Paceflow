import { useState } from 'react';
import { BookOpen, Calendar, Layers } from 'lucide-react';
import { signInWithGoogle } from '../firebase';
import { useI18n } from '../i18n';
import { GoogleSignInButton } from './GoogleSignInButton';
import { LanguageSwitcher } from './LanguageSwitcher';

export function SignInView() {
  const { t } = useI18n();
  const [signingIn, setSigningIn] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [imgFailed, setImgFailed] = useState(false);

  const handleSignIn = async () => {
    setSigningIn(true);
    setError(null);
    try {
      await signInWithGoogle();
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : t('auth.authError');
      setError(msg);
      setSigningIn(false);
    }
  };

  return (
    <div className="min-h-screen bg-slate-50 dark:bg-slate-950 text-slate-900 dark:text-slate-100 flex flex-col">
      <header className="border-b border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-900">
        <div className="max-w-6xl mx-auto px-4 sm:px-6 py-4 flex items-center justify-between gap-4 sm:gap-8">
          <span className="font-display text-lg font-bold tracking-tight whitespace-nowrap shrink-0">
            {t('app.name')}
          </span>
          <div className="hidden md:flex items-center gap-6 text-sm text-slate-600 dark:text-slate-400">
            <span className="whitespace-nowrap">{t('nav.month.label')}</span>
            <span className="whitespace-nowrap">{t('nav.week.label')}</span>
            <span className="whitespace-nowrap">{t('nav.today.label')}</span>
          </div>
          <div className="flex items-center gap-2.5 shrink-0">
            <LanguageSwitcher compact />
            <button
              onClick={handleSignIn}
              disabled={signingIn}
              className="px-4 py-2 text-sm font-medium rounded-lg bg-slate-900 dark:bg-blue-600 text-white hover:bg-slate-800 dark:hover:bg-blue-500 transition-colors whitespace-nowrap shrink-0 disabled:opacity-60 cursor-pointer"
            >
              {signingIn ? t('auth.signingIn') : t('auth.googleButton')}
            </button>
          </div>
        </div>
      </header>

      <main className="flex-1 flex items-center py-12 px-6">
        <div className="max-w-6xl mx-auto w-full grid grid-cols-1 lg:grid-cols-12 gap-10 items-stretch">
          <div className="lg:col-span-6 flex flex-col justify-center space-y-6">
            <div className="space-y-3">
              <p className="text-xs font-medium tracking-wide text-blue-600 dark:text-blue-400">
                {t('auth.badge')}
              </p>
              <h1 className="font-display text-3xl sm:text-5xl font-bold tracking-tight text-slate-900 dark:text-white leading-tight [text-wrap:balance]">
                {t('auth.headline')}
              </h1>
              <p className="text-base text-slate-600 dark:text-slate-400 leading-relaxed max-w-xl">
                {t('auth.subheadline')}
              </p>
            </div>

            <div className="grid grid-cols-1 sm:grid-cols-3 gap-4 pt-2 border-t border-slate-200 dark:border-slate-800">
              <div className="pt-3 space-y-1">
                <div className="flex items-center gap-2 text-sm font-semibold text-slate-900 dark:text-slate-100">
                  <Layers className="w-4 h-4 text-blue-600 dark:text-blue-400 shrink-0" />
                  <span>{t('nav.month.label')}</span>
                </div>
                <p className="text-xs text-slate-500 dark:text-slate-400 leading-relaxed">
                  {t('auth.feature1')}
                </p>
              </div>
              <div className="pt-3 space-y-1">
                <div className="flex items-center gap-2 text-sm font-semibold text-slate-900 dark:text-slate-100">
                  <Calendar className="w-4 h-4 text-blue-600 dark:text-blue-400 shrink-0" />
                  <span>{t('nav.distribution.label')}</span>
                </div>
                <p className="text-xs text-slate-500 dark:text-slate-400 leading-relaxed">
                  {t('auth.feature2')}
                </p>
              </div>
              <div className="pt-3 space-y-1">
                <div className="flex items-center gap-2 text-sm font-semibold text-slate-900 dark:text-slate-100">
                  <BookOpen className="w-4 h-4 text-blue-600 dark:text-blue-400 shrink-0" />
                  <span>{t('nav.today.label')}</span>
                </div>
                <p className="text-xs text-slate-500 dark:text-slate-400 leading-relaxed">
                  {t('auth.feature3')}
                </p>
              </div>
            </div>

            {error && (
              <p className="text-sm text-red-600 dark:text-red-400 border border-red-200 dark:border-red-900/50 bg-red-50 dark:bg-red-950/30 rounded-lg px-4 py-2.5">
                {error}
              </p>
            )}

            <div className="pt-2">
              <GoogleSignInButton
                onClick={handleSignIn}
                disabled={signingIn}
                label={signingIn ? t('auth.signingIn') : t('auth.googleButton')}
              />
            </div>
          </div>

          <div className="lg:col-span-6">
            <div className="h-full min-h-[320px] rounded-xl overflow-hidden border border-slate-200 dark:border-slate-800 bg-slate-100 dark:bg-slate-900 relative">
              {!imgFailed ? (
                <img
                  src="/src/assets/images/welcome_growth_desk_1794843866111.jpg"
                  alt="Calm study desk with notebook and books"
                  referrerPolicy="no-referrer"
                  onError={() => setImgFailed(true)}
                  className="w-full h-full object-cover"
                />
              ) : (
                <div className="w-full h-full flex flex-col items-center justify-center p-8 text-center bg-gradient-to-br from-slate-100 to-slate-200 dark:from-slate-900 dark:to-slate-800">
                  <BookOpen className="w-10 h-10 text-slate-400 mb-3" />
                  <p className="text-sm font-medium text-slate-600 dark:text-slate-300">
                    {t('app.name')} · {t('app.tagline')}
                  </p>
                </div>
              )}
            </div>
          </div>
        </div>
      </main>
    </div>
  );
}
