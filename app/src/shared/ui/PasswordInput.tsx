import { useState, type InputHTMLAttributes } from 'react'
import { useI18n } from '@/platform/i18n/i18n-context.ts'
import { IconEye, IconEyeOff, IconLock } from '@/shared/ui/Icons.tsx'

interface PasswordInputProps extends Omit<InputHTMLAttributes<HTMLInputElement>, 'type'> {
  id: string
}

export function PasswordInput({ id, className, disabled, ...props }: PasswordInputProps) {
  const { locale, t } = useI18n()
  const [visible, setVisible] = useState(false)

  const toggleLabel = visible
    ? locale === 'vi'
      ? 'Ẩn mật khẩu'
      : 'Hide password'
    : locale === 'vi'
      ? 'Hiện mật khẩu'
      : 'Show password'

  return (
    <div className={disabled ? 'field-box field-box--locked' : 'field-box'}>
      <span className="field-box-icon">
        <IconLock size={15} />
      </span>
      <input
        id={id}
        type={visible ? 'text' : 'password'}
        className={className ? `field-box-input ${className}` : 'field-box-input'}
        disabled={disabled}
        {...props}
      />
      <button
        type="button"
        className="field-box-clear"
        onClick={() => setVisible((prev) => !prev)}
        aria-label={toggleLabel}
        title={visible ? t('hide') : t('show')}
      >
        {visible ? <IconEyeOff size={15} /> : <IconEye size={15} />}
      </button>
    </div>
  )
}
