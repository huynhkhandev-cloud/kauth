import { useCallback, useEffect, useMemo, useState, type ReactNode } from 'react'
import { I18nContext } from './i18n-context.ts'
import { MESSAGES, type Locale, type MessageKey } from './messages.ts'

const LOCALE_STORAGE_KEY = 'ksso_ui_locale'

function detectInitialLocale(): Locale {
  try {
    const saved = window.localStorage.getItem(LOCALE_STORAGE_KEY)
    if (saved === 'vi' || saved === 'en') return saved
  } catch {
    // Ignore storage failures
  }
  return 'vi'
}

export function I18nProvider({ children }: { children: ReactNode }) {
  const [locale, setLocaleState] = useState<Locale>(detectInitialLocale)

  useEffect(() => {
    document.documentElement.lang = locale
  }, [locale])

  const setLocale = useCallback((next: Locale) => {
    setLocaleState(next)
    try {
      window.localStorage.setItem(LOCALE_STORAGE_KEY, next)
    } catch {
      // Ignore storage failures
    }
  }, [])

  const t = useCallback((key: MessageKey): string => MESSAGES[locale][key], [locale])

  const value = useMemo(() => ({ locale, setLocale, t }), [locale, setLocale, t])
  return <I18nContext.Provider value={value}>{children}</I18nContext.Provider>
}
