import { normalizeOtpInput } from '@/shared/utils/validation.ts'

interface OtpInputProps {
  id: string
  value: string
  onChange: (value: string) => void
  disabled?: boolean
  autoFocus?: boolean
}

export function OtpInput({ id, value, onChange, disabled, autoFocus }: OtpInputProps) {
  return (
    <input
      id={id}
      type="text"
      inputMode="numeric"
      pattern="[0-9]{6}"
      maxLength={6}
      autoComplete="one-time-code"
      placeholder="000000"
      className="input input--otp"
      value={value}
      disabled={disabled}
      autoFocus={autoFocus}
      required
      onChange={(event) => onChange(normalizeOtpInput(event.target.value))}
    />
  )
}
