import { useState } from 'react'
import { useI18n } from '@/platform/i18n/i18n-context.ts'
import { IconCheck, IconCopy, IconEye, IconEyeOff } from '@/shared/ui/Icons.tsx'

interface SecretRevealBoxProps {
  secret: string
  label?: string
}

export function SecretRevealBox({ secret, label }: SecretRevealBoxProps) {
  const { locale, t } = useI18n()
  const [revealed, setRevealed] = useState(false)
  const [copied, setCopied] = useState(false)

  const ariaLabel = label ?? (locale === 'vi' ? 'Mã bí mật ứng dụng' : 'Application secret')

  const handleCopy = async () => {
    try {
      await navigator.clipboard.writeText(secret)
      setCopied(true)
      window.setTimeout(() => setCopied(false), 2000)
    } catch {
      setRevealed(true)
    }
  }

  return (
    <div className="secret-box" aria-label={ariaLabel}>
      <code className="mono">
        {revealed ? secret : '••••••••••••••••••••••••••••••••••••••••'}
      </code>
      <div className="btn-group">
        <button
          type="button"
          className="btn btn--secondary btn--sm"
          onClick={() => setRevealed((prev) => !prev)}
        >
          {revealed ? <IconEyeOff size={13} /> : <IconEye size={13} />}
          <span>{revealed ? t('hide') : t('show')}</span>
        </button>
        <button type="button" className="btn btn--primary btn--sm" onClick={handleCopy}>
          {copied ? <IconCheck size={13} /> : <IconCopy size={13} />}
          <span>{copied ? t('copied') : t('copy')}</span>
        </button>
      </div>
    </div>
  )
}
