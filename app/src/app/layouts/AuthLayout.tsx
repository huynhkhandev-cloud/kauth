import type { ReactNode } from 'react'
import { Link } from '@/platform/router/Router.tsx'
import { useI18n } from '@/platform/i18n/i18n-context.ts'
import { ROUTES } from '@/app/routes.ts'
import { ThemeLocaleControls } from '@/shared/ui/ThemeLocaleControls.tsx'

interface AuthLayoutProps {
  wide?: boolean
  footer?: ReactNode
  children: ReactNode
}

export function AuthLayout({ wide = false, footer, children }: AuthLayoutProps) {
  const { t } = useI18n()

  return (
    <main className="auth-page">
      <div className="auth-top-controls">
        <ThemeLocaleControls />
      </div>
      <Link className="auth-brand" to={ROUTES.home}>
        <span className="brand-mark" aria-hidden="true">K</span>
        <span className="brand-name">{t('brandFull')}</span>
      </Link>
      <div className={wide ? 'auth-card auth-card--wide' : 'auth-card'}>{children}</div>
      {footer && <footer className="auth-footer">{footer}</footer>}
    </main>
  )
}
