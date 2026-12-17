import { useI18n } from '@/platform/i18n/i18n-context.ts'
import { useTheme } from '@/platform/theme/theme-context.ts'

export function ThemeLocaleControls() {
  const { theme, toggleTheme } = useTheme()
  const { locale, setLocale, t } = useI18n()

  return (
    <div className="glass-controls">
      <div className="lang-pill" role="group" aria-label={t('switchLangLabel')}>
        <button
          type="button"
          className={locale === 'vi' ? 'lang-btn lang-btn--active' : 'lang-btn'}
          aria-pressed={locale === 'vi'}
          onClick={() => setLocale('vi')}
        >
          VI
        </button>
        <button
          type="button"
          className={locale === 'en' ? 'lang-btn lang-btn--active' : 'lang-btn'}
          aria-pressed={locale === 'en'}
          onClick={() => setLocale('en')}
        >
          EN
        </button>
      </div>

      <button
        type="button"
        className="icon-pill"
        onClick={toggleTheme}
        aria-label={theme === 'dark' ? t('themeToLight') : t('themeToDark')}
        title={theme === 'dark' ? t('themeToLight') : t('themeToDark')}
      >
        {theme === 'dark' ? (
          <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
            <circle cx="12" cy="12" r="4" />
            <path d="M12 2v2M12 20v2M4.93 4.93l1.41 1.41M17.66 17.66l1.41 1.41M2 12h2M20 12h2M6.34 17.66l-1.41 1.41M19.07 4.93l-1.41 1.41" />
          </svg>
        ) : (
          <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
            <path d="M21 12.79A9 9 0 1 1 11.21 3 7 7 0 0 0 21 12.79z" />
          </svg>
        )}
      </button>
    </div>
  )
}
