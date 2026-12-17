import { useMemo } from 'react'
import { useI18n } from '@/platform/i18n/i18n-context.ts'
import { encodeQrMatrix } from '@/shared/utils/qr-encoder.ts'

interface QrCodeSvgProps {
  value: string
  label?: string
}

export function QrCodeSvg({ value, label }: QrCodeSvgProps) {
  const { locale } = useI18n()
  const ariaLabel = label ?? (locale === 'vi' ? 'Mã QR cài ứng dụng xác thực' : 'Authenticator QR code')

  const { size, path } = useMemo(() => {
    const matrix = encodeQrMatrix(value)
    const n = matrix.length
    const commands: string[] = []
    for (let y = 0; y < n; y++) {
      for (let x = 0; x < n; x++) {
        if (matrix[y][x]) {
          commands.push(`M${x},${y}h1v1h-1z`)
        }
      }
    }
    return { size: n, path: commands.join('') }
  }, [value])

  return (
    <div className="qr-frame">
      <svg
        className="qr-svg"
        viewBox={`0 0 ${size} ${size}`}
        shapeRendering="crispEdges"
        role="img"
        aria-label={ariaLabel}
      >
        <path d={path} fill="currentColor" />
      </svg>
    </div>
  )
}
