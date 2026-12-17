import { useI18n } from '@/platform/i18n/i18n-context.ts'
import { describeScope } from '@/shared/utils/format.ts'

interface ConsentStepProps {
  clientName: string
  redirectOrigin?: string
  scopes: string[]
  pending: boolean
  onDecision: (approve: boolean) => Promise<void>
}

export function ConsentStep({ clientName, redirectOrigin, scopes, pending, onDecision }: ConsentStepProps) {
  const { locale } = useI18n()
  const vi = locale === 'vi'

  return (
    <div>
      <h1 className="auth-title">
        {vi
          ? `${clientName} muốn kết nối với tài khoản của bạn`
          : `${clientName} wants to access your account`}
      </h1>
      <p className="auth-subtitle">
        {vi
          ? 'Xem lại các thông tin mà ứng dụng này đang xin phép sử dụng.'
          : 'Review the information this application is requesting.'}
      </p>
      {redirectOrigin && (
        <p>{vi ? 'Sau khi cấp quyền, bạn sẽ quay về ' : 'After approving, you will return to '}
          <strong className="mono">{redirectOrigin}</strong>.
        </p>
      )}

      <ul className="scope-list">
        {scopes.map((scope) => {
          const item = describeScope(scope, locale)
          return (
            <li key={scope} className="scope-item">
              <span className="scope-check" aria-hidden="true">✓</span>
              <div>
                <div className="row-title">{item.title}</div>
                <div className="row-meta">{item.detail}</div>
              </div>
            </li>
          )
        })}
      </ul>

      <div className="btn-group justify-end">
        <button
          type="button"
          className="btn btn--secondary"
          disabled={pending}
          onClick={() => void onDecision(false)}
        >
          {vi ? 'Hủy' : 'Cancel'}
        </button>
        <button
          type="button"
          className="btn btn--primary"
          disabled={pending}
          onClick={() => void onDecision(true)}
        >
          {pending ? (vi ? 'Đang xác nhận...' : 'Authorizing...') : vi ? 'Cho phép' : 'Allow'}
        </button>
      </div>
    </div>
  )
}
