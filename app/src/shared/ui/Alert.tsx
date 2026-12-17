import type { ReactNode } from 'react'
import { useI18n } from '@/platform/i18n/i18n-context.ts'
import type { QuotaOfferMessage } from '@/platform/http/api-error.ts'

type AlertTone = 'info' | 'success' | 'warning' | 'danger'

interface AlertProps {
  tone?: AlertTone
  title?: string
  message?: string
  requestId?: string
  quotaOffers?: QuotaOfferMessage[]
  children?: ReactNode
}

const TONE_CLASS: Record<AlertTone, string> = {
  info: 'callout',
  success: 'callout callout--success',
  warning: 'callout callout--warning',
  danger: 'callout callout--danger',
}

export function Alert({ tone = 'info', title, message, requestId, quotaOffers, children }: AlertProps) {
  const { locale } = useI18n()
  const role = tone === 'danger' || tone === 'warning' ? 'alert' : 'status'
  return (
    <div className={TONE_CLASS[tone]} role={role} aria-live={tone === 'danger' ? 'assertive' : 'polite'}>
      {title && <div className="callout-title">{title}</div>}
      {message && <p>{message}</p>}
      {quotaOffers?.map(offer => offer.actionPath
        ? <a className="btn btn--secondary btn--sm" href={offer.actionPath} target="_blank" rel="noopener noreferrer" key={offer.actionPath}>
          {offer.label[locale]}<span className="sr-only">{locale === 'vi' ? ' (mở trong tab mới)' : ' (opens in a new tab)'}</span></a>
        : <p key={offer.label.en}>{offer.label[locale]}</p>)}
      {children}
      {requestId && (
        <div className="callout-ref">
          {locale === 'vi' ? 'Mã tham chiếu: ' : 'Reference: '}
          <code className="mono">{requestId}</code>
        </div>
      )}
    </div>
  )
}
