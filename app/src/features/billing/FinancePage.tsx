import { useMemo, useState, type FormEvent } from 'react'
import { apiRequest } from '@/platform/http/api-client.ts'
import { useI18n } from '@/platform/i18n/i18n-context.ts'
import { Link } from '@/platform/router/Router.tsx'
import { useRouter } from '@/platform/router/router-context.ts'
import { useSession } from '@/platform/session/session-context.ts'
import { useApiResource } from '@/shared/hooks/useApiResource.ts'
import { useFormAction } from '@/shared/hooks/useFormAction.ts'
import {
  IconArrowLeft,
  IconBank,
  IconCheck,
  IconCopy,
  IconCreditCard,
  IconEye,
  IconFileText,
  IconPercent,
  IconRefreshCw,
  IconShieldCheck,
  IconSliders,
  IconWallet,
} from '@/shared/ui/Icons.tsx'
import { ModalDialog } from '@/shared/ui/ModalDialog.tsx'
import { RequestState } from '@/shared/ui/RequestState.tsx'
import { SelectField } from '@/shared/ui/SelectField.tsx'
import { formatDateTime } from '@/shared/utils/format.ts'
import { Campaigns } from './Campaigns.tsx'
import { FinanceOperations } from './FinanceOperations.tsx'
import {
  financeBase,
  operations,
  queueStatuses,
  type FinanceRecord,
  type Operation,
  type Queue,
} from './finance-workflows.ts'
import { billingStatus } from './labels.ts'
import { money, type Page } from './types.ts'

const sections = [
  ['withdrawals', 'Lệnh rút tiền', 'Withdrawals', IconWallet],
  ['refunds', 'Hoàn tiền', 'Refunds', IconCreditCard],
  ['review-cases', 'Hồ sơ tra soát', 'Payment reviews', IconFileText],
  ['bank-accounts/pending', 'Duyệt thụ hưởng', 'Beneficiaries', IconBank],
  ['operations', 'Đối soát hệ thống', 'Reconciliation', IconSliders],
  ['campaigns', 'Khuyến mại & banner', 'Promotions', IconPercent],
] as const

function statusBadge(status: string): string {
  if (
    ['paid', 'refunded', 'verified', 'resolved_allocated', 'resolved_wallet_credited', 'resolved_refunded', 'resolved_conflict', 'resolved_dismissed'].includes(
      status,
    )
  ) {
    return 'badge badge--success'
  }
  if (['submitted', 'under_review', 'verifying', 'approved', 'transferring', 'reconciling', 'preparing_payout', 'open', 'refund_pending', 'pending_verification'].includes(status)) {
    return 'badge badge--warning'
  }
  if (['rejected', 'failed', 'cancelled', 'payout_returned', 'needs_reconciliation'].includes(status)) {
    return 'badge badge--danger'
  }
  return 'badge'
}

function isDangerAction(op: Operation): boolean {
  return ['reject', 'return'].includes(op.endpoint) || op.resolution === 'dismiss_duplicate'
}

export default function FinancePage() {
  const { locale } = useI18n()
  const { location } = useRouter()
  const { hasPermission } = useSession()
  const vi = locale === 'vi'

  const tabs = sections.filter(([key]) =>
    key === 'operations'
      ? hasPermission('billing:reconcile')
      : key === 'bank-accounts/pending'
        ? hasPermission('withdrawals:review')
        : key === 'campaigns'
          ? hasPermission('billing:catalog') || hasPermission('billing:banners')
          : true,
  )

  const query = new URLSearchParams(location.search)
  const active = tabs.find(([key]) => key === query.get('tab'))?.[0] ?? 'withdrawals'

  return (
    <div className="ws-page">
      <header className="ws-header">
        <div className="ws-header-copy">
          <span className="ws-eyebrow">{vi ? 'Internal · Tài chính & Kiểm soát 4 mắt' : 'Internal · Finance & 4-Eyes Control'}</span>
          <h1>{vi ? 'Điều hành tài chính' : 'Finance operations'}</h1>
          <p>
            {vi
              ? 'Xét duyệt lệnh rút tiền, hồ sơ hoàn tiền, tra soát giao dịch SePay, xác minh thụ hưởng và khuyến mại.'
              : 'Review withdrawals, refunds, SePay payment exceptions, beneficiary banks, reconciliation, and promotions.'}
          </p>
        </div>
      </header>

      <nav className="ws-tabs" aria-label={vi ? 'Nghiệp vụ tài chính' : 'Finance workflows'}>
        {tabs.map(([key, v, e, Icon]) => (
          <Link
            key={key}
            to={'/internal/billing?tab=' + encodeURIComponent(key)}
            aria-current={active === key ? 'page' : undefined}
            className={active === key ? 'ws-tab ws-tab--active' : 'ws-tab'}
          >
            <Icon size={14} />
            <span>{vi ? v : e}</span>
          </Link>
        ))}
      </nav>

      {active === 'operations' ? (
        <FinanceOperations />
      ) : active === 'campaigns' ? (
        <Campaigns />
      ) : (
        <FinanceQueue key={active} queue={active} recordId={query.get('id')} />
      )}
    </div>
  )
}

function FinanceQueue({ queue, recordId }: { queue: Queue; recordId: string | null }) {
  const { locale } = useI18n()
  const vi = locale === 'vi'
  const { location, navigate } = useRouter()
  const query = new URLSearchParams(location.search)
  const status = query.get('status') ?? ''
  const reference = query.get('reference') ?? ''
  const before = query.get('before') ?? ''
  const cursor = query.get('cursor')

  const [statusInput, setStatusInput] = useState(status)
  const base = '/internal/billing?tab=' + encodeURIComponent(queue)
  const filters = new URLSearchParams()
  if (status && queueStatuses[queue].includes(status)) filters.set('status', status)
  if (reference) filters.set('reference', reference)
  if (/^\d{4}-\d{2}-\d{2}$/.test(before)) filters.set('before', before)
  const filtered = base + (filters.size ? '&' + filters : '')
  const page = filtered + (cursor ? '&cursor=' + encodeURIComponent(cursor) : '')

  const request = new URLSearchParams(filters)
  if (filters.has('before')) {
    const cutoff = new Date(before + 'T00:00:00+07:00')
    if (Number.isFinite(cutoff.getTime())) request.set('before', cutoff.toISOString())
    else request.delete('before')
  }
  request.set('limit', '25')
  if (cursor) request.set('cursor', cursor)

  const resource = useApiResource<Page<FinanceRecord>>(
    financeBase + '/' + queue + '?' + (recordId ? new URLSearchParams({ id: recordId, limit: '1' }) : request),
  )

  const statusOptions = useMemo(
    () => [
      { value: '', label: vi ? 'Tất cả trạng thái' : 'All statuses' },
      ...queueStatuses[queue].map((value) => ({
        value,
        label: billingStatus(value, locale),
      })),
    ],
    [locale, queue, vi],
  )

  const selected = recordId && resource.data?.items[0]

  if (recordId) {
    return (
      <div className="workspace-stack">
        <div>
          <Link className="btn btn--secondary btn--sm" to={page}>
            <IconArrowLeft size={14} />
            <span>{vi ? 'Quay lại hàng đợi' : 'Back to queue'}</span>
          </Link>
        </div>
        <RequestState
          pending={!resource.data && resource.pending}
          error={resource.error}
          retry={resource.reload}
        />
        {selected && <CaseDetail key={selected.id} row={selected} queue={queue} changed={resource.reload} />}
        {resource.data && !selected && (
          <div className="workspace-empty" role="status">
            {vi ? 'Hồ sơ không còn trong hàng đợi này.' : 'This record is no longer in this queue.'}
          </div>
        )}
      </div>
    )
  }

  const rows = resource.data?.items ?? []
  const totalVnd = rows.reduce((sum, r) => sum + (r.amountVnd ?? r.requestedAmountVnd ?? 0), 0)
  const actionableCount = rows.filter((r) =>
    ['submitted', 'under_review', 'verifying', 'approved', 'transferring', 'reconciling', 'open', 'pending_verification'].includes(
      r.status,
    ),
  ).length

  return (
    <div className="workspace-stack">
      {/* Queue KPI Summary Strip */}
      <div className="ws-kpi-grid">
        <div className="ws-kpi">
          <div className="ws-kpi-top">
            <span>{vi ? 'Hồ sơ đang hiển thị' : 'Visible records'}</span>
            <IconFileText size={15} />
          </div>
          <div className="ws-kpi-value">
            {resource.data ? `${rows.length}${resource.data.nextCursor ? '+' : ''}` : '—'}
          </div>
          <div className="ws-kpi-sub">{vi ? 'Theo bộ lọc hiện tại' : 'Matching active filter'}</div>
        </div>
        <div className="ws-kpi">
          <div className="ws-kpi-top">
            <span>{vi ? 'Cần xử lý tiếp' : 'Action required'}</span>
            <IconShieldCheck size={15} />
          </div>
          <div className="ws-kpi-value">{resource.data ? actionableCount : '—'}</div>
          <div className="ws-kpi-sub">{vi ? 'Đang chờ duyệt / chi / đối soát' : 'Pending review, payout, or resolution'}</div>
        </div>
        {queue !== 'bank-accounts/pending' && (
          <div className="ws-kpi">
            <div className="ws-kpi-top">
              <span>{vi ? 'Tổng giá trị trang này' : 'Page volume'}</span>
              <IconWallet size={15} />
            </div>
            <div className="ws-kpi-value">{resource.data ? money(totalVnd, locale) : '—'}</div>
            <div className="ws-kpi-sub">{vi ? 'Tính theo VND' : 'Sum in VND'}</div>
          </div>
        )}
      </div>

      {/* Filter Toolbar */}
      <section className="panel">
        <div className="panel-body">
          <form
            key={filtered}
            className="workspace-form"
            onSubmit={(event) => {
              event.preventDefault()
              const form = new FormData(event.currentTarget)
              const next = new URLSearchParams()
              if (statusInput) next.set('status', statusInput)
              for (const key of ['reference', 'before']) {
                const value = String(form.get(key) ?? '').trim()
                if (value) next.set(key, value)
              }
              navigate(base + (next.size ? '&' + next : ''))
            }}
          >
            {queue !== 'bank-accounts/pending' && (
              <div className="ws-field">
                <span>{vi ? 'Trạng thái' : 'Status'}</span>
                <SelectField value={statusInput} options={statusOptions} onChange={(v) => setStatusInput(v)} />
              </div>
            )}
            <label className="ws-field">
              <span>{vi ? 'Mã hồ sơ / Tài khoản thanh toán' : 'Code or billing account ID'}</span>
              <input
                className="ws-input mono"
                name="reference"
                maxLength={128}
                defaultValue={reference}
                placeholder="WD-..., RF-..., REV-..."
              />
            </label>
            <label className="ws-field">
              <span>{vi ? 'Tạo trước ngày (GMT+7)' : 'Created before (Vietnam time)'}</span>
              <input className="ws-input" type="date" name="before" defaultValue={before} />
            </label>
            <div className="ws-actions">
              <button type="submit" className="btn btn--primary btn--sm">
                {vi ? 'Áp dụng lọc' : 'Apply filter'}
              </button>
              {filters.size > 0 && (
                <Link className="btn btn--secondary btn--sm" to={base} onClick={() => setStatusInput('')}>
                  {vi ? 'Xóa lọc' : 'Clear'}
                </Link>
              )}
              <button type="button" className="btn btn--secondary btn--sm" onClick={resource.reload}>
                <IconRefreshCw size={13} />
                <span>{vi ? 'Làm mới' : 'Refresh'}</span>
              </button>
            </div>
          </form>
        </div>
      </section>

      <RequestState
        pending={!resource.data && resource.pending}
        error={resource.error}
        retry={resource.reload}
      />

      {/* Queue Data Table */}
      {resource.data && (
        <section className="panel">
          {rows.length === 0 ? (
            <div className="panel-body">
              <div className="workspace-empty">
                {vi ? 'Không tìm thấy hồ sơ nào phù hợp.' : 'No matching records in this queue.'}
              </div>
            </div>
          ) : (
            <div className="table-wrap">
              <table className="dt-table">
                <thead>
                  <tr>
                    <th>{vi ? 'Mã hồ sơ' : 'Record'}</th>
                    <th>{vi ? 'Chi tiết' : 'Details'}</th>
                    <th>{vi ? 'Trạng thái' : 'Status'}</th>
                    <th>{vi ? 'Thời gian' : 'Created'}</th>
                    {queue !== 'bank-accounts/pending' && (
                      <th className="table-right">{vi ? 'Số tiền' : 'Amount'}</th>
                    )}
                    <th className="table-right">{vi ? 'Xử lý' : 'Action'}</th>
                  </tr>
                </thead>
                <tbody>
                  {rows.map((row) => {
                    const amount = row.amountVnd ?? row.requestedAmountVnd
                    return (
                      <tr key={row.id}>
                        <td className="dt-primary mono">
                          {row.withdrawalCode ?? row.caseCode ?? row.holderName ?? row.id}
                        </td>
                        <td className="dt-secondary">
                          {[row.bankName, row.accountMasked, row.destinationMasked, row.reason]
                            .filter(Boolean)
                            .join(' · ') || '—'}
                        </td>
                        <td>
                          <span className={statusBadge(row.status)}>
                            {billingStatus(row.status, locale)}
                          </span>
                        </td>
                        <td className="dt-secondary dt-nowrap">{formatDateTime(row.createdAt, locale)}</td>
                        {queue !== 'bank-accounts/pending' && (
                          <td className="table-right ws-amount">
                            {amount !== undefined ? money(amount, locale) : '—'}
                          </td>
                        )}
                        <td className="table-right dt-nowrap">
                          <Link
                            className="btn btn--secondary btn--sm"
                            to={page + '&id=' + encodeURIComponent(row.id)}
                          >
                            <IconEye size={13} />
                            <span>{vi ? 'Xử lý' : 'Inspect'}</span>
                          </Link>
                        </td>
                      </tr>
                    )
                  })}
                </tbody>
              </table>
            </div>
          )}

          {(cursor || resource.data.nextCursor) && (
            <div className="panel-footer">
              <div className="ws-actions">
                {cursor && (
                  <Link className="btn btn--secondary btn--sm" to={filtered}>
                    {vi ? 'Trang đầu' : 'First page'}
                  </Link>
                )}
                {resource.data.nextCursor && (
                  <Link
                    className="btn btn--secondary btn--sm"
                    to={filtered + '&cursor=' + encodeURIComponent(resource.data.nextCursor)}
                  >
                    {vi ? 'Trang sau' : 'Next page'}
                  </Link>
                )}
              </div>
            </div>
          )}
        </section>
      )}
    </div>
  )
}

interface Transfer {
  transferCode: string
  payoutDestination: { bankName: string; holderName: string; accountNumber: string }
}

function CaseDetail({ row, queue, changed }: { row: FinanceRecord; queue: Queue; changed: () => void }) {
  const { locale, t } = useI18n()
  const { session, hasPermission } = useSession()
  const i = locale === 'vi' ? 0 : 1
  const vi = i === 0
  const task = useFormAction()

  const [activeOp, setActiveOp] = useState<Operation | null>(null)
  const [selectFields, setSelectFields] = useState<Record<string, string>>({})
  const [transfer, setTransfer] = useState<Transfer | null>(null)
  const [notice, setNotice] = useState('')
  const [copiedKey, setCopiedKey] = useState('')

  const choices = operations(queue, row).filter((op) => hasPermission(op.permission))
  const record = row.withdrawalCode ?? row.caseCode ?? row.holderName ?? row.id
  const fmt = (n?: number | null) => (n == null ? null : money(n, locale))
  const mainAmount = row.amountVnd ?? row.requestedAmountVnd

  const details = [
    ['ID', row.id],
    [vi ? 'Tài khoản thanh toán' : 'Billing account', row.billingAccountId],
    [vi ? 'Đơn hàng' : 'Order', row.orderId],
    [vi ? 'Giao dịch sao kê' : 'Bank movement', row.movementId],
    [vi ? 'Số tiền yêu cầu' : 'Requested', fmt(mainAmount)],
    [vi ? 'Phí' : 'Fee', fmt(row.feeVnd)],
    [vi ? 'Thực nhận' : 'Net payout', fmt(row.netVnd)],
    [vi ? 'Số tiền duyệt' : 'Approved amount', fmt(row.approvedAmountVnd)],
    [vi ? 'Hoàn về ví' : 'Wallet refund', fmt(row.walletRefundVnd)],
    [vi ? 'Hoàn ngân hàng' : 'Bank refund', fmt(row.bankRefundVnd)],
    [
      vi ? 'Người hưởng' : 'Beneficiary',
      row.destinationMasked ?? [row.bankName, row.accountMasked, row.holderName].filter(Boolean).join(' · '),
    ],
    [vi ? 'Tham chiếu ngân hàng' : 'Bank reference', row.maskedBankReference],
    [vi ? 'Mã chi' : 'Transfer code', row.transferCode],
    [vi ? 'Loại' : 'Kind', row.kind],
    [vi ? 'Lý do' : 'Reason', row.reason],
    [vi ? 'Lý do từ chối' : 'Rejection reason', row.rejectionReason],
    [vi ? 'Kết luận xử lý' : 'Resolution note', row.resolutionNote],
  ]

  async function copy(key: string, value: string) {
    try {
      await navigator.clipboard.writeText(value)
      setCopiedKey(key)
      window.setTimeout(() => setCopiedKey(''), 1800)
    } catch {
      // Ignore clipboard failures.
    }
  }

  async function executeOperation(op: Operation, body: Record<string, string | number>) {
    if (!session) return
    setNotice('')
    await task.run(async () => {
      const group = queue === 'bank-accounts/pending' ? 'bank-accounts' : queue
      const url = financeBase + '/' + group + '/' + encodeURIComponent(row.id) + '/' + op.endpoint
      const response = await apiRequest<Partial<Transfer>>(
        url,
        op.read ? {} : { method: 'POST', body, expectedUserId: session.user.id },
      )
      if (response?.payoutDestination && response.transferCode) {
        setTransfer({
          payoutDestination: response.payoutDestination,
          transferCode: response.transferCode,
        })
      }
      setActiveOp(null)
      if (!op.read) {
        setNotice(vi ? 'Đã cập nhật hồ sơ thành công.' : 'Record updated successfully.')
        changed()
      }
    })
  }

  function handleModalSubmit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault()
    if (!activeOp) return
    const fields = new FormData(event.currentTarget)
    const body: Record<string, string | number> = {}
    for (const f of activeOp.fields) {
      const raw = f.choices ? (selectFields[f.name] ?? '') : String(fields.get(f.name) ?? '')
      const v = raw.trim()
      if (v) body[f.name] = f.number ? Number(v) : v
    }
    if (activeOp.versioned && row.version != null) body.expectedVersion = row.version
    if (activeOp.resolution) body.action = activeOp.resolution
    void executeOperation(activeOp, body)
  }

  return (
    <div className="workspace-stack">
      <RequestState error={task.error} destination="internalBilling" />
      {notice && (
        <div className="ws-callout ws-callout--success" role="status">
          {notice}
        </div>
      )}

      {/* Header Summary Card + Action Bar */}
      <section className="panel">
        <div className="panel-header">
          <div>
            <div className="ws-actions">
              <h2 className="panel-title mono">{record}</h2>
              <span className={statusBadge(row.status)}>{billingStatus(row.status, locale)}</span>
            </div>
            <p className="panel-subtitle">
              {vi ? 'Tạo lúc: ' : 'Created: '}
              {formatDateTime(row.createdAt, locale)}
              {row.version != null ? ` · v${row.version}` : ''}
            </p>
          </div>
          {mainAmount !== undefined && (
            <strong className="ws-kpi-value">{money(mainAmount, locale)}</strong>
          )}
        </div>

        <div className="panel-body workspace-stack">
          <dl className="workspace-facts">
            {details.map(([k, v]) =>
              v ? (
                <div key={String(k)}>
                  <dt>{k}</dt>
                  <dd>{v}</dd>
                </div>
              ) : null,
            )}
          </dl>

          {choices.length > 0 && (
            <div className="ws-callout">
              <div className="workspace-title">
                <div>
                  <strong>{vi ? 'Thao tác nghiệp vụ được phép' : 'Permitted operations'}</strong>
                  <div className="hint">
                    {vi
                      ? 'Các thao tác duyệt chi / hoàn tiền áp dụng kiểm soát 4 mắt và xác thực MFA.'
                      : 'Approval and payout mutations enforce 4-eyes separation of duties and step-up MFA.'}
                  </div>
                </div>
                <div className="ws-actions">
                  {choices.map((op) => (
                    <button
                      key={(op.resolution ?? op.endpoint) + op.title[0]}
                      type="button"
                      disabled={task.busy}
                      className={
                        isDangerAction(op)
                          ? 'btn btn--danger-solid btn--sm'
                          : op.read
                            ? 'btn btn--secondary btn--sm'
                            : 'btn btn--primary btn--sm'
                      }
                      onClick={() => {
                        if (op.read) {
                          void executeOperation(op, {})
                        } else {
                          const defaults: Record<string, string> = {}
                          for (const f of op.fields) {
                            if (f.choices && f.choices[0]) defaults[f.name] = f.choices[0][0]
                          }
                          setSelectFields(defaults)
                          setActiveOp(op)
                        }
                      }}
                    >
                      <span>{op.title[i]}</span>
                    </button>
                  ))}
                </div>
              </div>
            </div>
          )}
        </div>
      </section>

      {/* Revealed Bank Transfer Details (Sensitive) */}
      {transfer && row.status === 'transferring' && (
        <section className="panel">
          <div className="panel-header">
            <div>
              <h3 className="panel-title">{vi ? 'Thông tin chuyển khoản chi trả' : 'Payout transfer instructions'}</h3>
              <p className="panel-subtitle">
                {vi
                  ? 'Chỉ hiển thị tạm thời cho nhân viên vận hành chuyển khoản. Hãy ẩn ngay sau khi đối chiếu.'
                  : 'Temporarily decrypted for payout execution. Hide immediately after completing the transfer.'}
              </p>
            </div>
            <button type="button" className="btn btn--secondary btn--sm" onClick={() => setTransfer(null)}>
              {vi ? 'Ẩn thông tin' : 'Hide details'}
            </button>
          </div>
          <div className="panel-body workspace-stack">
            {(
              [
                ['code', vi ? 'Nội dung / Mã lệnh chi' : 'Transfer code', transfer.transferCode],
                ['amt', vi ? 'Số tiền thực chi' : 'Net payout amount', fmt(row.netVnd) ?? ''],
                ['bank', vi ? 'Ngân hàng' : 'Bank', transfer.payoutDestination.bankName],
                ['holder', vi ? 'Chủ tài khoản' : 'Account holder', transfer.payoutDestination.holderName],
                ['acct', vi ? 'Số tài khoản' : 'Account number', transfer.payoutDestination.accountNumber],
              ] as const
            )
              .filter(([, , val]) => val)
              .map(([k, label, val]) => (
                <div key={k} className="ws-copy-row">
                  <div className="ws-copy-row-meta">
                    <small>{label}</small>
                    <strong className="mono">{val}</strong>
                  </div>
                  <button type="button" className="btn btn--secondary btn--sm" onClick={() => void copy(k, val)}>
                    {copiedKey === k ? <IconCheck size={13} /> : <IconCopy size={13} />}
                    <span>{copiedKey === k ? (vi ? 'Đã chép' : 'Copied') : vi ? 'Chép' : 'Copy'}</span>
                  </button>
                </div>
              ))}
          </div>
        </section>
      )}

      {/* Visual Vertical Timeline */}
      {row.timeline && row.timeline.length > 0 && (
        <section className="panel">
          <div className="panel-header">
            <div>
              <h3 className="panel-title">{vi ? 'Tiến trình xử lý hồ sơ' : 'Audit timeline'}</h3>
            </div>
          </div>
          <div className="panel-body">
            <div className="ws-timeline">
              {row.timeline.map((item, n) => (
                <div key={n} className="ws-timeline-item">
                  <span className="ws-timeline-dot" aria-hidden="true" />
                  <div className="ws-timeline-head">
                    <strong>{billingStatus(item.status, locale)}</strong>
                    <span className="ws-timeline-meta">{formatDateTime(item.at, locale)}</span>
                  </div>
                  {item.note && <p className="ws-timeline-note">{item.note}</p>}
                </div>
              ))}
            </div>
          </div>
        </section>
      )}

      {/* Operation Confirmation & Form Modal */}
      <ModalDialog
        open={Boolean(activeOp)}
        title={activeOp ? `${activeOp.title[i]} · ${record}` : ''}
        onClose={() => setActiveOp(null)}
      >
        {activeOp && (
          <form className="form-stack" onSubmit={handleModalSubmit}>
            <RequestState error={task.error} destination="internalBilling" />

            <div className={isDangerAction(activeOp) ? 'ws-callout ws-callout--danger' : 'ws-callout ws-callout--warning'}>
              <strong>{record}</strong>
              {mainAmount !== undefined && ` · ${money(mainAmount, locale)}`}
              <div>
                {vi
                  ? 'Hành động này sẽ được ghi nhận vào nhật ký kiểm toán tài chính và có thể yêu cầu bước xác thực MFA.'
                  : 'This action is permanently recorded in the financial audit log and may require fresh MFA.'}
              </div>
            </div>

            {activeOp.fields.map((f) => (
              <div className="ws-field" key={f.name}>
                <span>
                  {f.title[i]}
                  {f.optional ? (vi ? ' (tùy chọn)' : ' (optional)') : ''}
                </span>
                {f.choices ? (
                  <SelectField
                    value={selectFields[f.name] ?? ''}
                    options={f.choices.map(([v, lbl]) => ({ value: v, label: lbl[i] }))}
                    onChange={(val) => setSelectFields((prev) => ({ ...prev, [f.name]: val }))}
                  />
                ) : (
                  <input
                    className={f.number ? 'ws-input' : 'ws-input mono'}
                    name={f.name}
                    required={!f.optional}
                    defaultValue={f.value}
                    type={f.number ? 'number' : 'text'}
                    step={f.number ? 1 : undefined}
                    min={f.number ? f.min : undefined}
                    max={f.number ? f.max : undefined}
                    minLength={f.number ? undefined : f.min}
                    maxLength={f.number ? undefined : f.max ?? 300}
                  />
                )}
              </div>
            ))}

            <div className="btn-group justify-end">
              <button type="button" className="btn btn--secondary btn--sm" onClick={() => setActiveOp(null)}>
                {t('cancel')}
              </button>
              <button
                type="submit"
                disabled={task.busy}
                className={isDangerAction(activeOp) ? 'btn btn--danger-solid btn--sm' : 'btn btn--primary btn--sm'}
              >
                <IconCheck size={13} />
                <span>{activeOp.title[i]}</span>
              </button>
            </div>
          </form>
        )}
      </ModalDialog>
    </div>
  )
}
