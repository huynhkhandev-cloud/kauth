import { useEffect, useRef, useState } from 'react'
import { API_BASE_PATH } from '@/platform/config/env.ts'
import { apiRequest } from '@/platform/http/api-client.ts'
import { useI18n } from '@/platform/i18n/i18n-context.ts'
import { Link } from '@/platform/router/Router.tsx'
import { useRouter } from '@/platform/router/router-context.ts'
import { useSession } from '@/platform/session/session-context.ts'
import { useApiResource } from '@/shared/hooks/useApiResource.ts'
import { useFormAction } from '@/shared/hooks/useFormAction.ts'
import { IconCheck, IconClock, IconCopy, IconRefreshCw } from '@/shared/ui/Icons.tsx'
import { ModalDialog } from '@/shared/ui/ModalDialog.tsx'
import { RequestState } from '@/shared/ui/RequestState.tsx'
import { formatDateTime } from '@/shared/utils/format.ts'
import { billingStatus, billingTime, cycleLabel, purchaseLabel } from './labels.ts'
import { money, type Order, type Page } from './types.ts'

function statusBadgeClass(status: string): string {
  if (status === 'paid' || status === 'completed') return 'badge badge--success'
  if (status === 'awaiting_payment' || status === 'pending') return 'badge badge--warning'
  if (status === 'expired' || status === 'cancelled' || status === 'failed') return 'badge badge--danger'
  return 'badge'
}

export function OrderHistory({
  base,
  pagePath,
  orderId,
  revision,
  canManage,
  changed,
}: {
  base: string
  pagePath: string
  orderId: string | null
  revision: number
  canManage: boolean
  changed: () => void
}) {
  const { locale, t } = useI18n()
  const vi = locale === 'vi'
  const { session } = useSession()
  const { navigate } = useRouter()
  const action = useFormAction()
  const [cursors, setCursors] = useState<string[]>([])
  const [cancelConfirm, setCancelConfirm] = useState(false)
  const cursor = cursors.at(-1)

  const list = useApiResource<Page<Order>>(
    base + '/orders?limit=15' + (cursor ? '&cursor=' + encodeURIComponent(cursor) : ''),
    revision,
  )
  const detail = useApiResource<Order>(
    orderId ? base + '/orders/' + encodeURIComponent(orderId) : null,
    revision,
  )
  const order = detail.data
  const payment = order?.paymentIntent

  function orderLink(id: string): string {
    const sep = pagePath.includes('?') ? '&' : '?'
    return `${pagePath}${sep}order=${encodeURIComponent(id)}`
  }

  return (
    <section className="panel">
      <div className="panel-header">
        <div>
          <h2 className="panel-title">{vi ? 'Đơn hàng & biên nhận' : 'Orders & receipts'}</h2>
          <p className="panel-subtitle">
            {vi
              ? 'Nhấp vào đơn hàng để xem mã chuyển khoản VietQR, biên nhận và thông tin người bán.'
              : 'Select any order to inspect VietQR transfer instructions, receipt details, and status.'}
          </p>
        </div>
        <button type="button" className="btn btn--secondary btn--sm" onClick={list.reload}>
          <IconRefreshCw size={13} />
          <span>{vi ? 'Làm mới' : 'Refresh'}</span>
        </button>
      </div>

      <RequestState error={list.error} pending={!list.data && list.pending} retry={list.reload} />

      {list.data && list.data.items.length === 0 && (
        <div className="panel-body">
          <div className="workspace-empty">{vi ? 'Chưa có đơn hàng nào.' : 'No orders yet.'}</div>
        </div>
      )}

      {list.data && list.data.items.length > 0 && (
        <div className="table-wrap">
          <table className="dt-table">
            <thead>
              <tr>
                <th>{vi ? 'Mã đơn' : 'Order code'}</th>
                <th>{vi ? 'Giao dịch' : 'Purchase'}</th>
                <th>{vi ? 'Trạng thái' : 'Status'}</th>
                <th>{vi ? 'Thời gian' : 'Created'}</th>
                <th className="table-right">{vi ? 'Tổng tiền' : 'Total'}</th>
              </tr>
            </thead>
            <tbody>
              {list.data.items.map((o) => (
                <tr key={o.id}>
                  <td>
                    <Link className="dt-primary mono" to={orderLink(o.id)}>
                      {o.orderCode}
                    </Link>
                  </td>
                  <td>{purchaseLabel(o.kind, locale)}</td>
                  <td>
                    <span className={statusBadgeClass(o.status)}>{billingStatus(o.status, locale)}</span>
                  </td>
                  <td className="dt-secondary dt-nowrap">{formatDateTime(o.createdAt, locale)}</td>
                  <td className="table-right ws-amount">{money(o.totalVnd, locale)}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}

      {(cursors.length > 0 || list.data?.nextCursor) && (
        <div className="panel-footer">
          <div className="ws-actions">
            {cursors.length > 0 && (
              <button
                type="button"
                className="btn btn--secondary btn--sm"
                onClick={() => setCursors((x) => x.slice(0, -1))}
              >
                {vi ? 'Trang trước' : 'Previous'}
              </button>
            )}
            {list.data?.nextCursor && (
              <button
                type="button"
                className="btn btn--secondary btn--sm"
                onClick={() => setCursors((x) => [...x, list.data!.nextCursor!])}
              >
                {vi ? 'Trang sau' : 'Next'}
              </button>
            )}
          </div>
        </div>
      )}

      {/* Order Detail Modal */}
      <ModalDialog
        open={Boolean(orderId)}
        wide
        title={order ? `${vi ? 'Đơn hàng' : 'Order'} · ${order.orderCode}` : vi ? 'Chi tiết đơn hàng' : 'Order details'}
        onClose={() => navigate(pagePath)}
      >
        <div className="workspace-stack">
          <RequestState error={action.error || detail.error} pending={detail.pending && !order} retry={detail.reload} destination="billing" />

          {order && (
            <>
              <div className="workspace-title">
                <div className="ws-actions">
                  <span className={statusBadgeClass(order.status)}>{billingStatus(order.status, locale)}</span>
                  <span className="badge">{purchaseLabel(order.kind, locale)}</span>
                  {order.receiptNumber && <span className="badge mono">{order.receiptNumber}</span>}
                </div>
                <strong className="ws-amount">{money(order.totalVnd, locale)}</strong>
              </div>

              {payment && order.status === 'awaiting_payment' && payment.status === 'pending' && (
                <PaymentInstructions
                  key={order.id}
                  payment={payment}
                  refresh={() => {
                    detail.reload()
                    changed()
                  }}
                  imagePath={API_BASE_PATH + base + '/orders/' + encodeURIComponent(order.id) + '/qr.png'}
                />
              )}

              <dl className="workspace-facts">
                {[
                  [vi ? 'Gói / add-on' : 'Plan / add-on', order.addonSku ?? order.planCode],
                  [vi ? 'Kỳ thanh toán' : 'Billing cycle', cycleLabel(order.billingCycle, locale)],
                  [vi ? 'Số lượng' : 'Quantity', order.addonQuantity],
                  [vi ? 'Mã giảm giá' : 'Coupon', order.couponCode],
                  [vi ? 'Tạm tính' : 'Subtotal', money(order.subtotalVnd, locale)],
                  [vi ? 'Giảm giá' : 'Discount', order.discountVnd ? money(order.discountVnd, locale) : null],
                  [vi ? 'Thuế' : 'Tax', order.taxVnd ? money(order.taxVnd, locale) : null],
                  [vi ? 'Trừ ví' : 'Wallet applied', money(order.walletAppliedVnd, locale)],
                  [vi ? 'Chuyển khoản' : 'Bank transfer', money(order.qrAmountVnd, locale)],
                  [vi ? 'Thanh toán lúc' : 'Paid at', order.paidAt && formatDateTime(order.paidAt, locale)],
                  [vi ? 'Người bán' : 'Seller', order.settingsSnapshot?.legalName || order.settingsSnapshot?.displayName],
                  [vi ? 'Địa chỉ' : 'Address', order.settingsSnapshot?.address],
                  [vi ? 'Mã số thuế' : 'Tax ID', order.settingsSnapshot?.taxId],
                  [vi ? 'Chính sách' : 'Policy', order.policyVersion],
                  [vi ? 'Ngày tạo' : 'Created', formatDateTime(order.createdAt, locale)],
                ]
                  .filter(([, value]) => value)
                  .map(([label, value]) => (
                    <div key={String(label)}>
                      <dt>{label}</dt>
                      <dd>{value}</dd>
                    </div>
                  ))}
              </dl>

              {order.currentSupportContact && (
                <div className="ws-callout">
                  <strong>{vi ? 'Hỗ trợ đơn hàng: ' : 'Order support: '}</strong>
                  <Link to="/contact">{vi ? 'Trang liên hệ' : 'Contact page'}</Link>
                  {order.currentSupportContact.email && (
                    <>
                      {' · '}
                      <a href={'mailto:' + order.currentSupportContact.email}>
                        {order.currentSupportContact.email}
                      </a>
                    </>
                  )}
                  {order.currentSupportContact.phoneE164 && (
                    <>
                      {' · '}
                      <a href={'tel:' + order.currentSupportContact.phoneE164}>
                        {order.currentSupportContact.phoneDisplay}
                      </a>
                    </>
                  )}
                </div>
              )}

              <div className="btn-group justify-end">
                <button type="button" className="btn btn--secondary btn--sm" onClick={detail.reload}>
                  <IconRefreshCw size={13} />
                  <span>{vi ? 'Cập nhật trạng thái' : 'Refresh status'}</span>
                </button>
                {order.status === 'awaiting_payment' && canManage && (
                  <button
                    type="button"
                    className="btn btn--danger-solid btn--sm"
                    disabled={action.busy}
                    onClick={() => setCancelConfirm(true)}
                  >
                    {vi ? 'Hủy đơn hàng' : 'Cancel order'}
                  </button>
                )}
              </div>
            </>
          )}
        </div>
      </ModalDialog>

      {/* Cancel Order Confirm Modal */}
      <ModalDialog
        open={cancelConfirm && Boolean(order)}
        title={vi ? 'Xác nhận hủy đơn hàng' : 'Cancel order'}
        onClose={() => setCancelConfirm(false)}
        footer={
          <>
            <button type="button" className="btn btn--secondary btn--sm" onClick={() => setCancelConfirm(false)}>
              {t('cancel')}
            </button>
            <button
              type="button"
              className="btn btn--danger-solid btn--sm"
              disabled={action.busy}
              onClick={() => {
                if (!order) return
                void action.run(async () => {
                  await apiRequest(base + '/orders/' + encodeURIComponent(order.id) + '/cancel', {
                    method: 'POST',
                    expectedUserId: session?.user.id,
                  })
                  setCancelConfirm(false)
                  changed()
                  detail.reload()
                })
              }}
            >
              <span>{vi ? 'Hủy đơn này' : 'Confirm cancel'}</span>
            </button>
          </>
        }
      >
        <p>
          {vi
            ? `Hủy đơn ${order?.orderCode ?? ''}? Số dư ví đang tạm giữ (nếu có) sẽ được hoàn lại ngay lập tức.`
            : `Cancel order ${order?.orderCode ?? ''}? Any held wallet funds will be released immediately.`}
        </p>
      </ModalDialog>
    </section>
  )
}

function PaymentInstructions({
  payment,
  refresh,
  imagePath,
}: {
  payment: NonNullable<Order['paymentIntent']>
  refresh: () => void
  imagePath: string
}) {
  const { locale } = useI18n()
  const vi = locale === 'vi'
  const end = Date.parse(payment.expiresAt)
  const [remainingMs, setRemainingMs] = useState(() => Math.max(0, end - Date.now()))
  const [copiedKey, setCopiedKey] = useState('')
  const [qrState, setQrState] = useState<'loading' | 'ready' | 'failed'>('loading')
  const sandbox = payment.environment === 'sandbox'
  const refreshedExpiry = useRef<number | null>(null)

  useEffect(() => {
    const tick = () => {
      const rem = Math.max(0, end - Date.now())
      setRemainingMs(rem)
      if (rem <= 0 && refreshedExpiry.current !== end) {
        refreshedExpiry.current = end
        refresh()
      }
    }
    tick()
    const interval = window.setInterval(tick, 1000)
    return () => window.clearInterval(interval)
  }, [end, refresh])

  if (remainingMs <= 0) {
    return (
      <div className="ws-callout ws-callout--warning" role="status">
        {vi
          ? 'Mã thanh toán đã hết hạn. Nếu bạn đã chuyển khoản, vui lòng bấm "Cập nhật trạng thái" để đối soát.'
          : 'This payment code has expired. If you already transferred funds, click Refresh status.'}
      </div>
    )
  }

  const mm = String(Math.floor(remainingMs / 60000)).padStart(2, '0')
  const ss = String(Math.floor((remainingMs % 60000) / 1000)).padStart(2, '0')

  async function copy(key: string, value: string) {
    try {
      await navigator.clipboard.writeText(value)
      setCopiedKey(key)
      window.setTimeout(() => setCopiedKey(''), 1800)
    } catch {
      // Ignore clipboard failures.
    }
  }

  return (
    <div className="ws-qr-card">
      {payment.qrUrl && (
        <div className="ws-qr-frame">
          {qrState !== 'failed' && (
            <img
              className="payment-qr"
              alt={sandbox ? 'SePay Sandbox VietQR' : vi ? 'Mã VietQR thanh toán' : 'VietQR payment code'}
              src={imagePath}
              referrerPolicy="no-referrer"
              onLoad={() => setQrState('ready')}
              onError={() => setQrState('failed')}
            />
          )}
          {qrState === 'loading' && <small className="hint">{vi ? 'Đang tải VietQR…' : 'Loading VietQR…'}</small>}
          {qrState === 'failed' && (
            <>
              <small className="hint">{vi ? 'Không tải được ảnh QR.' : 'The QR image could not be loaded.'}</small>
              <button type="button" className="btn btn--secondary btn--sm" onClick={() => setQrState('loading')}>
                {vi ? 'Tải lại mã QR' : 'Reload QR code'}
              </button>
            </>
          )}
        </div>
      )}

      <div className="workspace-stack">
        <div className="workspace-title">
          <div>
            <strong>{vi ? 'Chuyển khoản VietQR / Napas 247' : 'VietQR Bank Transfer'}</strong>
            <div className="hint">
              {payment.bankCode} · {payment.accountName}
            </div>
          </div>
          <span className="ws-countdown">
            <IconClock size={12} />
            <span>{mm}:{ss}</span>
          </span>
        </div>

        {sandbox && (
          <div className="ws-callout ws-callout--warning">
            <strong>SePay Sandbox</strong>
            <p>{vi
              ? 'Chọn Tiền vào trong trình mô phỏng rồi nhập đúng tài khoản, số tiền và nội dung bên dưới. Không chuyển tiền thật.'
              : 'Simulate an incoming transfer with the account, amount and reference below. Do not send real money.'}</p>
            <a href="https://my.sepay.vn/testmode/transaction/simulate" target="_blank" rel="noreferrer">
              {vi ? 'Mở mô phỏng giao dịch SePay' : 'Open SePay transaction simulator'}
            </a>
          </div>
        )}

        {(
          [
            ['acc', vi ? 'Số tài khoản' : 'Account number', payment.accountNumber, payment.accountNumber],
            ['amt', vi ? 'Số tiền chính xác' : 'Exact amount', money(payment.amountVnd, locale), String(payment.amountVnd)],
            ['ref', vi ? 'Nội dung chuyển khoản (bắt buộc đúng)' : 'Transfer reference (exact match)', payment.paymentCode, payment.paymentCode],
          ] as const
        ).map(([k, label, display, raw]) => (
          <div key={k} className="ws-copy-row">
            <div className="ws-copy-row-meta">
              <small>{label}</small>
              <strong className="mono">{display}</strong>
            </div>
            <button type="button" className="btn btn--secondary btn--sm" onClick={() => void copy(k, raw)}>
              {copiedKey === k ? <IconCheck size={13} /> : <IconCopy size={13} />}
              <span>{copiedKey === k ? (vi ? 'Đã chép' : 'Copied') : vi ? 'Chép' : 'Copy'}</span>
            </button>
          </div>
        ))}

        <small className="hint">
          {vi ? 'Hiệu lực đến: ' : 'Expires at: '}
          {billingTime(payment.expiresAt, locale)}
        </small>
      </div>
    </div>
  )
}
