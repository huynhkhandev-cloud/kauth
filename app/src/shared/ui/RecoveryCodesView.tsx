import { useState } from 'react'
import { useI18n } from '@/platform/i18n/i18n-context.ts'
import { IconCheck, IconCopy, IconDownload, IconPrinter } from '@/shared/ui/Icons.tsx'

interface RecoveryCodesViewProps {
  codes: string[]
  continueLabel: string
  onContinue: () => void
  disabled?: boolean
}

export function RecoveryCodesView({
  codes,
  continueLabel,
  onContinue,
  disabled = false,
}: RecoveryCodesViewProps) {
  const { locale, t } = useI18n()
  const vi = locale === 'vi'
  const [acknowledged, setAcknowledged] = useState(false)
  const [copied, setCopied] = useState(false)

  const handleCopy = async () => {
    try {
      await navigator.clipboard.writeText(codes.join('\n'))
      setCopied(true)
      window.setTimeout(() => setCopied(false), 2000)
    } catch {
      setCopied(false)
    }
  }

  const handleDownload = () => {
    const content = [
      vi ? 'Mã dự phòng Tài khoản KWork' : 'KWork Account Recovery Codes',
      vi
        ? 'Mỗi mã chỉ dùng được một lần khi bạn không có ứng dụng xác thực bên mình.'
        : 'Each code can be used once if you lose access to your authenticator app.',
      '',
      ...codes,
      '',
    ].join('\n')
    const blob = new Blob([content], { type: 'text/plain;charset=utf-8' })
    const url = URL.createObjectURL(blob)
    const link = document.createElement('a')
    link.href = url
    link.download = 'kwork-recovery-codes.txt'
    link.click()
    URL.revokeObjectURL(url)
  }

  return (
    <div>
      <div className="codes-grid" aria-label={vi ? 'Danh sách mã dự phòng' : 'Recovery codes'}>
        {codes.map((code) => (
          <div key={code} className="code-cell">
            {code}
          </div>
        ))}
      </div>

      <div className="btn-group">
        <button type="button" className="btn btn--secondary btn--sm" onClick={handleCopy}>
          {copied ? <IconCheck size={13} /> : <IconCopy size={13} />}
          <span>{copied ? t('copied') : vi ? 'Sao chép tất cả' : 'Copy codes'}</span>
        </button>
        <button type="button" className="btn btn--secondary btn--sm" onClick={handleDownload}>
          <IconDownload size={13} />
          <span>{vi ? 'Tải tệp .txt' : 'Download .txt'}</span>
        </button>
        <button type="button" className="btn btn--secondary btn--sm" onClick={() => window.print()}>
          <IconPrinter size={13} />
          <span>{vi ? 'In mã' : 'Print'}</span>
        </button>
      </div>

      <label className="checkbox-row">
        <input
          type="checkbox"
          checked={acknowledged}
          onChange={(event) => setAcknowledged(event.target.checked)}
        />
        <span>
          {vi
            ? 'Tôi đã lưu lại bộ mã dự phòng này ở nơi an toàn và hiểu rằng mã sẽ không hiện lại sau khi đóng trang.'
            : 'I have saved these recovery codes in a safe place and understand they will not be shown again.'}
        </span>
      </label>

      <button
        type="button"
        className="btn btn--primary btn--full"
        disabled={!acknowledged || disabled}
        onClick={onContinue}
      >
        {continueLabel}
      </button>
    </div>
  )
}
