import { useState } from 'react'
import { apiRequest } from '@/platform/http/api-client.ts'
import { useI18n } from '@/platform/i18n/i18n-context.ts'
import { useSession } from '@/platform/session/session-context.ts'
import { useApiResource } from '@/shared/hooks/useApiResource.ts'
import { useFormAction } from '@/shared/hooks/useFormAction.ts'
import { IconCheck, IconRefreshCw, IconShieldCheck } from '@/shared/ui/Icons.tsx'
import { ModalDialog } from '@/shared/ui/ModalDialog.tsx'
import { RequestState } from '@/shared/ui/RequestState.tsx'
import { financeBase } from './finance-workflows.ts'
import { billingTime } from './labels.ts'
import type { Page } from './types.ts'

interface OpsTask {
  key: 'sepay/sync' | 'sepay/process-pending' | 'lifecycle/run'
  viTitle: string
  enTitle: string
  viDesc: string
  enDesc: string
}

const directJobs: readonly OpsTask[] = [
  {
    key: 'sepay/sync',
    viTitle: 'Đồng bộ sao kê SePay',
    enTitle: 'Sync SePay statements',
    viDesc: 'Quét giao dịch từ SePay v2, đối chiếu mã thanh toán và cách ly các dòng sai lệch.',
    enDesc: 'Pull SePay v2 transactions, match payment codes, and quarantine anomalies.',
  },
  {
    key: 'sepay/process-pending',
    viTitle: 'Xử lý webhook đang chờ',
    enTitle: 'Process queued webhooks',
    viDesc: 'Chạy lại các webhook ngân hàng còn nằm trong hàng đợi pending/retry.',
    enDesc: 'Drain pending or retryable SePay webhook events in the queue.',
  },
  {
    key: 'lifecycle/run',
    viTitle: 'Xử lý đơn hết hạn & gia hạn',
    enTitle: 'Run billing lifecycle',
    viDesc: 'Hủy đơn quá hạn, tự gia hạn thuê bao từ ví, đánh dấu quá hạn hoặc hạ về Free.',
    enDesc: 'Expire unpaid orders, trigger wallet auto-renewals, mark past-due, or downgrade to Free.',
  },
]

const fields: Record<string, [string, string]> = {
  synced: ['Dòng sao kê', 'Statement rows'],
  ingested: ['Đã nhập', 'Ingested'],
  reviewOpened: ['Hồ sơ mới', 'New cases'],
  quarantined: ['Đã cách ly', 'Quarantined'],
  completedWindow: ['Đã đọc hết kỳ', 'Completed window'],
  nextPage: ['Trang tiếp', 'Next page'],
  skipped: ['Bỏ qua', 'Skipped'],
  processed: ['Đã xử lý', 'Processed'],
  failed: ['Lỗi', 'Failed'],
  expiredOrders: ['Đơn hết hạn', 'Expired orders'],
  renewed: ['Đã gia hạn', 'Renewed'],
  markedPastDue: ['Quá hạn', 'Past due'],
  downgradedToFree: ['Chuyển về Free', 'Moved to Free'],
  billingAccountId: ['Tài khoản thanh toán', 'Billing account'],
  matched: ['Khớp sổ cái', 'Ledger matches'],
  ledgerLiabilityVnd: ['Công nợ trên sổ (VND)', 'Ledger liability (VND)'],
  activeHoldTotalVnd: ['Tổng đang giữ (VND)', 'Total held (VND)'],
  expectedAvailableVnd: ['Khả dụng theo sổ (VND)', 'Expected available (VND)'],
  materializedAvailableVnd: ['Khả dụng trên ví (VND)', 'Wallet available (VND)'],
  materializedHeldVnd: ['Đang giữ trên ví (VND)', 'Wallet holds (VND)'],
  frozen: ['Đóng băng', 'Frozen'],
  id: ['ID', 'ID'],
  receivedAt: ['Lúc tiếp nhận', 'Received at'],
  transactionDate: ['Ngày giao dịch', 'Transaction date'],
  amountVnd: ['Số tiền (VND)', 'Amount (VND)'],
  direction: ['Chiều', 'Direction'],
  account: ['Tài khoản', 'Account'],
  reference: ['Tham chiếu', 'Reference'],
  digest: ['Mã kiểm tra', 'Digest'],
  paymentCode: ['Mã thanh toán', 'Payment code'],
  movementId: ['ID giao dịch', 'Movement ID'],
}

function Facts({ data }: { data: Record<string, unknown> }) {
  const { locale } = useI18n()
  const vi = locale === 'vi'
  return (
    <dl className="workspace-facts">
      {Object.entries(data)
        .filter(([k, v]) => fields[k] && v != null)
        .map(([key, value]) => (
          <div key={key}>
            <dt>{fields[key][vi ? 0 : 1]}</dt>
            <dd>
              {typeof value === 'boolean'
                ? value
                  ? vi
                    ? 'Có'
                    : 'Yes'
                  : vi
                    ? 'Không'
                    : 'No'
                : typeof value === 'number'
                  ? value.toLocaleString(locale)
                  : String(value)}
            </dd>
          </div>
        ))}
    </dl>
  )
}

export function FinanceOperations() {
  const { locale, t } = useI18n()
  const vi = locale === 'vi'
  const { session } = useSession()
  const task = useFormAction()

  const [walletAccountId, setWalletAccountId] = useState('')
  const [confirmJob, setConfirmJob] = useState<{ label: string; endpoint: string } | null>(null)
  const [resultTitle, setResultTitle] = useState('')
  const [result, setResult] = useState<Record<string, unknown> | null>(null)
  const [conflictsOpen, setConflictsOpen] = useState(false)
  const [cursor, setCursor] = useState('')

  const conflicts = useApiResource<Page<{ id: string; receivedAt: string; environment: string }>>(
    conflictsOpen
      ? financeBase +
          '/sepay/webhook-conflicts?limit=25' +
          (cursor ? '&cursor=' + encodeURIComponent(cursor) : '')
      : null,
  )

  function runPostJob(label: string, endpoint: string) {
    if (!session) return
    setResult(null)
    setResultTitle(label)
    void task.run(async () => {
      const res = await apiRequest<Record<string, unknown>>(financeBase + endpoint, {
        method: 'POST',
        body: {},
        expectedUserId: session.user.id,
      })
      setConfirmJob(null)
      setResult(res)
    })
  }

  return (
    <div className="workspace-stack">
      <RequestState error={task.error} destination="internalBilling" />

      {/* 5-Card Operations Grid */}
      <div className="ws-ops-grid">
        {directJobs.map((job) => (
          <article key={job.key} className="ws-ops-card">
            <div>
              <h3>{vi ? job.viTitle : job.enTitle}</h3>
              <p>{vi ? job.viDesc : job.enDesc}</p>
            </div>
            <div>
              <button
                type="button"
                className="btn btn--primary btn--sm"
                disabled={task.busy}
                onClick={() =>
                  setConfirmJob({
                    label: vi ? job.viTitle : job.enTitle,
                    endpoint: '/' + job.key,
                  })
                }
              >
                <IconRefreshCw size={13} />
                <span>{vi ? 'Chạy ngay' : 'Run now'}</span>
              </button>
            </div>
          </article>
        ))}

        {/* Card 4: Wallet Reconcile */}
        <article className="ws-ops-card">
          <div className="workspace-stack">
            <div>
              <h3>{vi ? 'Đối chiếu ví với sổ cái' : 'Reconcile wallet vs ledger'}</h3>
              <p>
                {vi
                  ? 'Kiểm tra khớp số dư khả dụng và khoản giữ trên ví với tổng bút toán sổ cái.'
                  : 'Verify materialized wallet balances against immutable double-entry ledger postings.'}
              </p>
            </div>
            <input
              className="ws-input mono"
              maxLength={128}
              value={walletAccountId}
              placeholder={vi ? 'Nhập ID tài khoản thanh toán…' : 'Billing account ID…'}
              onChange={(e) => setWalletAccountId(e.target.value)}
            />
          </div>
          <div>
            <button
              type="button"
              className="btn btn--secondary btn--sm"
              disabled={task.busy || !walletAccountId.trim()}
              onClick={() =>
                setConfirmJob({
                  label: `${vi ? 'Đối chiếu ví' : 'Reconcile wallet'} · ${walletAccountId.trim()}`,
                  endpoint: '/wallets/' + encodeURIComponent(walletAccountId.trim()) + '/reconcile',
                })
              }
            >
              <IconShieldCheck size={13} />
              <span>{vi ? 'Đối chiếu ví' : 'Reconcile'}</span>
            </button>
          </div>
        </article>

        {/* Card 5: Webhook Conflict Evidence */}
        <article className="ws-ops-card">
          <div>
            <h3>{vi ? 'Bằng chứng webhook sai lệch' : 'Webhook redelivery conflicts'}</h3>
            <p>
              {vi
                ? 'So sánh song song payload bản gốc và bản gửi lại khi phát hiện sai lệch dữ liệu ngân hàng.'
                : 'Compare original vs redelivered SePay webhook payloads side by side.'}
            </p>
          </div>
          <div>
            <button
              type="button"
              className={conflictsOpen ? 'btn btn--primary btn--sm' : 'btn btn--secondary btn--sm'}
              onClick={() => setConflictsOpen((v) => !v)}
            >
              <span>{conflictsOpen ? (vi ? 'Ẩn danh sách' : 'Hide list') : vi ? 'Mở danh sách sai lệch' : 'Inspect conflicts'}</span>
            </button>
          </div>
        </article>
      </div>

      {/* Changed Webhook Redeliveries Table */}
      {conflictsOpen && (
        <section className="panel">
          <div className="panel-header">
            <div>
              <h3 className="panel-title">
                {vi ? 'Webhook gửi lại có dữ liệu thay đổi' : 'Webhook redeliveries with changed data'}
              </h3>
            </div>
          </div>
          <RequestState
            pending={!conflicts.data && conflicts.pending}
            error={conflicts.error}
            retry={conflicts.reload}
            destination="internalBilling"
          />
          {conflicts.data && conflicts.data.items.length === 0 && (
            <div className="panel-body">
              <div className="workspace-empty">
                {vi ? 'Chưa ghi nhận bản gửi lại nào sai lệch dữ liệu gốc.' : 'No changed webhook redeliveries found.'}
              </div>
            </div>
          )}
          {conflicts.data && conflicts.data.items.length > 0 && (
            <div className="table-wrap">
              <table className="dt-table">
                <thead>
                  <tr>
                    <th>{vi ? 'Tiếp nhận lúc' : 'Received at'}</th>
                    <th>{vi ? 'Môi trường' : 'Env'}</th>
                    <th>Event ID</th>
                    <th className="table-right">{vi ? 'So sánh' : 'Compare'}</th>
                  </tr>
                </thead>
                <tbody>
                  {conflicts.data.items.map((row) => (
                    <tr key={row.id}>
                      <td className="dt-primary">{billingTime(row.receivedAt, locale)}</td>
                      <td><span className="badge mono">{row.environment}</span></td>
                      <td className="mono dt-secondary">{row.id}</td>
                      <td className="table-right dt-nowrap">
                        <button
                          type="button"
                          className="btn btn--secondary btn--sm"
                          disabled={task.busy}
                          onClick={() => {
                            setResult(null)
                            setResultTitle(`${vi ? 'Bằng chứng webhook' : 'Webhook evidence'} · ${row.id}`)
                            void task.run(async () =>
                              setResult(
                                await apiRequest<Record<string, unknown>>(
                                  financeBase + '/sepay/webhook-conflicts/' + encodeURIComponent(row.id),
                                ),
                              ),
                            )
                          }}
                        >
                          {vi ? 'Xem đối chiếu' : 'Compare'}
                        </button>
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
          {(cursor || conflicts.data?.nextCursor) && (
            <div className="panel-footer">
              <div className="ws-actions">
                {cursor && (
                  <button type="button" className="btn btn--secondary btn--sm" onClick={() => setCursor('')}>
                    {vi ? 'Trang đầu' : 'First page'}
                  </button>
                )}
                {conflicts.data?.nextCursor && (
                  <button
                    type="button"
                    className="btn btn--secondary btn--sm"
                    onClick={() => setCursor(conflicts.data!.nextCursor!)}
                  >
                    {vi ? 'Trang sau' : 'Next page'}
                  </button>
                )}
              </div>
            </div>
          )}
        </section>
      )}

      {/* Operation Result / Side-by-Side Conflict Comparison */}
      {result && (
        <section className="panel" role="status">
          <div className="panel-header">
            <div>
              <h3 className="panel-title">{resultTitle || (vi ? 'Kết quả đối soát' : 'Operation result')}</h3>
            </div>
            <button type="button" className="btn btn--ghost btn--sm" onClick={() => setResult(null)}>
              {vi ? 'Đóng' : 'Dismiss'}
            </button>
          </div>
          <div className="panel-body workspace-stack">
            <Facts data={result} />
            {Boolean(result.original || result.redelivery) && (
              <div className="ws-grid-2">
                {(['original', 'redelivery'] as const).map((key) => {
                  const version = result[key]
                  if (!version || typeof version !== 'object') return null
                  return (
                    <div key={key} className="workspace-panel workspace-stack">
                      <h4>
                        {key === 'original'
                          ? vi
                            ? 'Bản gốc (Original)'
                            : 'Original'
                          : vi
                            ? 'Bản gửi lại (Redelivery)'
                            : 'Redelivery'}
                      </h4>
                      <Facts data={version as Record<string, unknown>} />
                    </div>
                  )
                })}
              </div>
            )}
          </div>
        </section>
      )}

      {/* Confirm Job Modal */}
      <ModalDialog
        open={Boolean(confirmJob)}
        title={confirmJob?.label ?? ''}
        onClose={() => setConfirmJob(null)}
        footer={
          <>
            <button type="button" className="btn btn--secondary btn--sm" onClick={() => setConfirmJob(null)}>
              {t('cancel')}
            </button>
            <button
              type="button"
              className="btn btn--primary btn--sm"
              disabled={task.busy}
              onClick={() => {
                if (confirmJob) runPostJob(confirmJob.label, confirmJob.endpoint)
              }}
            >
              <IconCheck size={14} />
              <span>{vi ? 'Xác nhận chạy' : 'Run operation'}</span>
            </button>
          </>
        }
      >
        <p>
          {vi
            ? `Xác nhận thực thi tác vụ "${confirmJob?.label ?? ''}" ngay bây giờ? Thao tác sẽ được ghi nhận vào nhật ký kiểm toán.`
            : `Confirm running "${confirmJob?.label ?? ''}" now? This execution is recorded in the audit log.`}
        </p>
      </ModalDialog>
    </div>
  )
}
