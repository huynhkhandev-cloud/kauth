import { useMemo, useState } from 'react'
import { apiRequest } from '@/platform/http/api-client.ts'
import { useI18n } from '@/platform/i18n/i18n-context.ts'
import { Link } from '@/platform/router/Router.tsx'
import { useRouter } from '@/platform/router/router-context.ts'
import { useSession } from '@/platform/session/session-context.ts'
import { useApiResource } from '@/shared/hooks/useApiResource.ts'
import { useFormAction } from '@/shared/hooks/useFormAction.ts'
import {
  IconBank,
  IconCheck,
  IconFileText,
  IconPlus,
  IconTrash,
  IconWallet,
} from '@/shared/ui/Icons.tsx'
import { ModalDialog } from '@/shared/ui/ModalDialog.tsx'
import { RequestState } from '@/shared/ui/RequestState.tsx'
import { SelectField } from '@/shared/ui/SelectField.tsx'
import { formatDateTime } from '@/shared/utils/format.ts'
import { billingStatus, billingTime } from './labels.ts'
import { money, type BillingAccount, type Page, type Wallet } from './types.ts'

interface Bank {
  id: string
  bankCode: string
  bankName: string
  accountMasked: string
  holderName: string
  status: string
}

interface Policy {
  minAmountVnd: number
  maxPerRequestVnd: number
  maxPerDayVnd: number
  feeVnd: number
}

interface Withdrawal {
  id: string
  withdrawalCode: string
  amountVnd: number
  netVnd: number
  status: string
  destinationMasked: string
  rejectionReason: string | null
  timeline: { status: string; at: string }[]
}

interface Refund {
  id: string
  caseCode: string
  status: string
  requestedAmountVnd: number
  approvedAmountVnd: number | null
  reason: string
  rejectionReason: string | null
  timeline: { status: string; at: string }[]
}

interface Journal {
  id: string
  kind: string
  createdAt: string
  note: string | null
  postings: { account: string; direction: string; amountVnd: number }[]
}

interface Draft {
  amount: string
  bank: string
  key: string
}

function restoreDraft(storageKey: string): Draft {
  try {
    const saved = JSON.parse(sessionStorage.getItem(storageKey) ?? 'null')
    if (
      typeof saved?.amount === 'string' &&
      typeof saved.bank === 'string' &&
      typeof saved.key === 'string'
    )
      return saved
  } catch {
    // Storage is optional.
  }
  return { amount: '', bank: '', key: crypto.randomUUID() }
}

function badgeTone(status: string): string {
  if (['verified', 'paid', 'approved', 'refunded', 'completed'].includes(status))
    return 'badge badge--success'
  if (['submitted', 'under_review', 'pending', 'pending_verification', 'transferring'].includes(status))
    return 'badge badge--warning'
  if (['rejected', 'failed', 'cancelled', 'revoked', 'returned'].includes(status))
    return 'badge badge--danger'
  return 'badge'
}

function ledgerKindLabel(kind: string, vi: boolean): string {
  const map: Record<string, [string, string]> = {
    bank_receipt: ['Nạp tiền / Chuyển khoản vào', 'Bank receipt'],
    wallet_topup: ['Nạp tiền vào ví', 'Wallet top-up'],
    order_payment: ['Thanh toán đơn hàng', 'Order payment'],
    order_settlement: ['Hoàn tất đơn hàng', 'Order settlement'],
    withdrawal_paid: ['Chi tiền rút về ngân hàng', 'Withdrawal payout'],
    withdrawal_return: ['Hoàn tiền lệnh rút bị trả lại', 'Returned withdrawal'],
    refund_wallet: ['Hoàn tiền vào ví', 'Refund to wallet'],
    refund_bank: ['Hoàn tiền về ngân hàng', 'Bank refund'],
  }
  return map[kind]?.[vi ? 0 : 1] ?? kind.replace(/_/g, ' ')
}

function walletDeltaVnd(j: Journal): number | null {
  let delta = 0
  let matched = false
  for (const p of j.postings) {
    if (p.account.includes('wallet_liability')) {
      matched = true
      delta += p.direction === 'credit' ? p.amountVnd : -p.amountVnd
    }
  }
  return matched ? delta : null
}

export function WalletTools({
  base,
  account,
  wallet,
  walletView,
  viewPath,
  revision,
  changed,
  orderId,
  activeTab = 'withdraw',
}: {
  base: string
  account: BillingAccount
  wallet: Wallet
  walletView: boolean
  viewPath: string
  revision: number
  changed: () => void
  orderId: string | null
  activeTab?: 'withdraw' | 'banks' | 'ledger'
}) {
  const { locale, t } = useI18n()
  const vi = locale === 'vi'
  const query = new URLSearchParams(useRouter().location.search)
  const { session } = useSession()
  const action = useFormAction()

  const [refundKind, setRefundKind] = useState(
    orderId || !walletView ? 'order_refund' : 'deposit_refund',
  )
  const [cursors, setCursors] = useState<string[]>([])
  const cursor = cursors.at(-1)
  const [withdrawalPages, setWithdrawalPages] = useState<string[]>([])
  const [refundPages, setRefundPages] = useState<string[]>([])

  // Modals
  const [addBankOpen, setAddBankOpen] = useState(false)
  const [removeBankTarget, setRemoveBankTarget] = useState<Bank | null>(null)
  const [confirmWithdrawOpen, setConfirmWithdrawOpen] = useState(false)
  const [cancelWithdrawalTarget, setCancelWithdrawalTarget] = useState<Withdrawal | null>(null)
  const [inspectWithdrawal, setInspectWithdrawal] = useState<Withdrawal | null>(null)
  const [inspectRefund, setInspectRefund] = useState<Refund | null>(null)
  const [refundModalOpen, setRefundModalOpen] = useState(false)
  const [inspectJournal, setInspectJournal] = useState<Journal | null>(null)

  const withdrawalId = query.get('withdrawal')
  const refundId = query.get('refund')

  function historyPath(path: string, id: string | null, pages: string[]) {
    const params = new URLSearchParams({ limit: '15' })
    if (id) params.set('id', id)
    else if (pages.length) params.set('cursor', pages[pages.length - 1])
    return base + path + '?' + params
  }

  const banks = useApiResource<{ items: Bank[] }>(
    walletView ? base + '/bank-accounts' : null,
    revision,
  )
  const policy = useApiResource<Policy>(walletView ? base + '/withdrawals/policy' : null)
  const withdrawals = useApiResource<Page<Withdrawal>>(
    walletView ? historyPath('/withdrawals', withdrawalId, withdrawalPages) : null,
    revision,
  )
  const refunds = useApiResource<Page<Refund>>(
    historyPath('/refunds', refundId, refundPages),
    revision,
  )
  const entries = useApiResource<Page<Journal>>(
    walletView && activeTab === 'ledger'
      ? base + '/wallet/entries?limit=15' + (cursor ? '&cursor=' + encodeURIComponent(cursor) : '')
      : null,
    revision,
  )

  const storageKey = 'ksso.withdrawal.' + session?.user.id + '.' + account.id
  const [draft, setDraft] = useState(() => restoreDraft(storageKey))

  function updateDraft(amount: string, bank: string) {
    const next = { amount, bank, key: crypto.randomUUID() }
    setDraft(next)
    try {
      sessionStorage.setItem(storageKey, JSON.stringify(next))
    } catch {
      // Keep in memory.
    }
  }

  const verified = useMemo(
    () => banks.data?.items.filter((b) => b.status === 'verified') ?? [],
    [banks.data],
  )

  const bankOptions = useMemo(
    () =>
      verified.map((b) => ({
        value: b.id,
        label: `${b.bankCode} · ${b.accountMasked}`,
        description: `${b.bankName} — ${b.holderName}`,
      })),
    [verified],
  )

  const refundKindOptions = useMemo(
    () => [
      { value: 'order_refund', label: vi ? 'Đơn hàng đã thanh toán' : 'Paid order' },
      { value: 'duplicate_charge', label: vi ? 'Chuyển khoản trùng lặp' : 'Duplicate charge' },
      { value: 'deposit_refund', label: vi ? 'Số dư đã nạp vào ví' : 'Wallet deposit' },
      { value: 'unallocated_payment', label: vi ? 'Khoản tiền chờ đối soát' : 'Unallocated transfer' },
    ],
    [vi],
  )

  const post = (path: string, body: object, method: 'POST' | 'DELETE' = 'POST') =>
    apiRequest(base + path, { method, body, expectedUserId: session?.user.id })
  const fmt = (n: number) => money(n, locale)

  const selectedBank = verified.find((b) => b.id === draft.bank)
  const maxRequest = policy.data
    ? Math.min(wallet.withdrawableVnd, policy.data.maxPerRequestVnd)
    : wallet.withdrawableVnd
  const requestedNum = Number(draft.amount) || 0
  const feeNum = policy.data?.feeVnd ?? 0
  const netNum = Math.max(0, requestedNum - feeNum)

  return (
    <div className="workspace-stack">
      {[banks, policy, withdrawals, refunds, entries].map((r, i) => (
        <RequestState key={i} error={r.error} retry={r.reload} />
      ))}
      <RequestState error={action.error} destination={walletView ? 'wallet' : 'billing'} />

      {/* WALLET TAB 1: WITHDRAWALS */}
      {walletView && activeTab === 'withdraw' && (
        <>
          <section className="panel">
            <div className="panel-header">
              <div>
                <h2 className="panel-title">{vi ? 'Tạo yêu cầu rút tiền' : 'Request withdrawal'}</h2>
                <p className="panel-subtitle">
                  {vi
                    ? 'Bộ phận tài chính kiểm tra và chuyển khoản về tài khoản ngân hàng đã xác minh. '
                    : 'Finance reviews requests and transfers funds to your verified beneficiary bank account. '}
                  <Link to="/policies/wallet">{vi ? 'Xem chính sách ví' : 'Wallet policy'}</Link>
                </p>
              </div>
              {policy.data && (
                <span className="badge">
                  {vi ? `Phí: ${fmt(policy.data.feeVnd)}` : `Fee: ${fmt(policy.data.feeVnd)}`}
                </span>
              )}
            </div>

            <div className="panel-body workspace-stack">
              {wallet.frozen && (
                <div className="ws-callout ws-callout--danger">
                  {vi
                    ? 'Ví đang tạm đóng băng để đối soát. Bạn tạm thời chưa thể tạo yêu cầu rút tiền mới.'
                    : 'This wallet is temporarily frozen for reconciliation. New withdrawals are paused.'}
                </div>
              )}

              {account.canManage && banks.data && verified.length === 0 && (
                <div className="ws-callout ws-callout--warning">
                  {vi
                    ? 'Bạn chưa có tài khoản ngân hàng nào được xác minh. Hãy chuyển sang tab "Tài khoản ngân hàng" để thêm tài khoản thụ hưởng trước.'
                    : 'No verified bank account yet. Switch to the "Bank accounts" tab to submit a beneficiary for verification.'}
                </div>
              )}

              {account.canManage && verified.length > 0 && policy.data && (
                <div className="ws-split">
                  <form
                    className="form-stack"
                    onSubmit={(e) => {
                      e.preventDefault()
                      if (!selectedBank) return
                      setConfirmWithdrawOpen(true)
                    }}
                  >
                    <div className="ws-field">
                      <span>{vi ? 'Tài khoản nhận tiền (đã xác minh)' : 'Verified beneficiary'}</span>
                      <SelectField
                        value={draft.bank}
                        options={bankOptions}
                        placeholder={vi ? 'Chọn tài khoản ngân hàng…' : 'Select bank account…'}
                        disabled={action.busy || wallet.frozen}
                        onChange={(v) => updateDraft(draft.amount, v)}
                      />
                    </div>

                    <div className="ws-field">
                      <span>{vi ? 'Số tiền muốn rút (VND)' : 'Withdrawal amount (VND)'}</span>
                      <div className="ws-actions">
                        <input
                          className="ws-input"
                          type="number"
                          required
                          min={policy.data.minAmountVnd}
                          max={maxRequest}
                          value={draft.amount}
                          disabled={action.busy || wallet.frozen}
                          placeholder={String(policy.data.minAmountVnd)}
                          onChange={(e) => updateDraft(e.target.value, draft.bank)}
                        />
                        {maxRequest >= policy.data.minAmountVnd && (
                          <button
                            type="button"
                            className="btn btn--secondary btn--sm"
                            onClick={() => updateDraft(String(maxRequest), draft.bank)}
                          >
                            {vi ? 'Rút tối đa' : 'Max'}
                          </button>
                        )}
                      </div>
                      <small className="hint">
                        {vi ? 'Tối thiểu' : 'Min'} {fmt(policy.data.minAmountVnd)} ·{' '}
                        {vi ? 'Tối đa/lệnh' : 'Max/request'} {fmt(policy.data.maxPerRequestVnd)} ·{' '}
                        {vi ? 'Tối đa/ngày' : 'Daily limit'} {fmt(policy.data.maxPerDayVnd)}
                      </small>
                    </div>

                    <div>
                      <button
                        type="submit"
                        className="btn btn--primary"
                        disabled={
                          action.busy ||
                          wallet.frozen ||
                          !selectedBank ||
                          requestedNum < policy.data.minAmountVnd ||
                          requestedNum > maxRequest
                        }
                      >
                        <IconWallet size={15} />
                        <span>{vi ? 'Tiếp tục xác nhận rút tiền' : 'Review withdrawal'}</span>
                      </button>
                    </div>
                  </form>

                  <div className="workspace-panel">
                    <h3>{vi ? 'Chi tiết khoản rút' : 'Payout breakdown'}</h3>
                    <dl className="ws-kv-list">
                      <div className="ws-kv-row">
                        <dt>{vi ? 'Số tiền yêu cầu' : 'Requested amount'}</dt>
                        <dd>{fmt(requestedNum)}</dd>
                      </div>
                      <div className="ws-kv-row">
                        <dt>{vi ? 'Phí rút tiền' : 'Withdrawal fee'}</dt>
                        <dd>{fmt(feeNum)}</dd>
                      </div>
                      <div className="ws-kv-row ws-kv-row--total">
                        <dt>{vi ? 'Số tiền thực nhận' : 'Net payout'}</dt>
                        <dd>{fmt(netNum)}</dd>
                      </div>
                    </dl>
                  </div>
                </div>
              )}
            </div>
          </section>

          {/* Withdrawal History Table */}
          <section className="panel">
            <div className="panel-header">
              <div>
                <h2 className="panel-title">{vi ? 'Lịch sử lệnh rút tiền' : 'Withdrawal history'}</h2>
              </div>
              {withdrawalId && (
                <Link className="btn btn--secondary btn--sm" to={viewPath}>
                  {vi ? 'Xem tất cả lệnh rút' : 'All withdrawals'}
                </Link>
              )}
            </div>

            {withdrawals.data && withdrawals.data.items.length === 0 && (
              <div className="panel-body">
                <div className="workspace-empty">
                  {withdrawalId
                    ? vi
                      ? 'Không tìm thấy lệnh rút tiền.'
                      : 'Withdrawal not found.'
                    : vi
                      ? 'Chưa có yêu cầu rút tiền nào.'
                      : 'No withdrawal requests yet.'}
                </div>
              </div>
            )}

            {withdrawals.data && withdrawals.data.items.length > 0 && (
              <div className="table-wrap">
                <table className="dt-table">
                  <thead>
                    <tr>
                      <th>{vi ? 'Mã lệnh' : 'Code'}</th>
                      <th>{vi ? 'Tài khoản nhận' : 'Destination'}</th>
                      <th>{vi ? 'Trạng thái' : 'Status'}</th>
                      <th className="table-right">{vi ? 'Số tiền / Thực nhận' : 'Amount / Net'}</th>
                      <th className="table-right">{vi ? 'Thao tác' : 'Actions'}</th>
                    </tr>
                  </thead>
                  <tbody>
                    {withdrawals.data.items.map((w) => (
                      <tr key={w.id}>
                        <td className="dt-primary mono">{w.withdrawalCode}</td>
                        <td className="dt-secondary">{w.destinationMasked}</td>
                        <td>
                          <span className={badgeTone(w.status)}>{billingStatus(w.status, locale)}</span>
                        </td>
                        <td className="table-right ws-amount">
                          <div>{fmt(w.amountVnd)}</div>
                          <small className="hint">{vi ? 'Thực nhận: ' : 'Net: '}{fmt(w.netVnd)}</small>
                        </td>
                        <td className="table-right dt-nowrap">
                          <div className="btn-group justify-end">
                            <button
                              type="button"
                              className="btn btn--secondary btn--sm"
                              onClick={() => setInspectWithdrawal(w)}
                            >
                              {vi ? 'Chi tiết' : 'Details'}
                            </button>
                            {account.canManage && ['submitted', 'under_review'].includes(w.status) && (
                              <button
                                type="button"
                                className="btn btn--secondary btn--sm"
                                disabled={action.busy}
                                onClick={() => setCancelWithdrawalTarget(w)}
                              >
                                {vi ? 'Hủy' : 'Cancel'}
                              </button>
                            )}
                          </div>
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            )}

            {!withdrawalId && (
              <HistoryPages
                pages={withdrawalPages}
                next={withdrawals.data?.nextCursor}
                setPages={setWithdrawalPages}
              />
            )}
          </section>
        </>
      )}

      {/* WALLET TAB 2: BENEFICIARY BANKS */}
      {walletView && activeTab === 'banks' && (
        <section className="panel">
          <div className="panel-header">
            <div>
              <h2 className="panel-title">{vi ? 'Tài khoản ngân hàng thụ hưởng' : 'Beneficiary bank accounts'}</h2>
              <p className="panel-subtitle">
                {vi
                  ? 'Tài khoản mới cần được bộ phận tài chính xác minh trước khi dùng cho lệnh rút.'
                  : 'Newly submitted accounts require finance verification before withdrawals.'}
              </p>
            </div>
            {account.canManage && (
              <button
                type="button"
                className="btn btn--primary btn--sm"
                onClick={() => setAddBankOpen(true)}
              >
                <IconPlus size={14} />
                <span>{vi ? 'Thêm tài khoản ngân hàng' : 'Add bank account'}</span>
              </button>
            )}
          </div>

          {banks.data && banks.data.items.length === 0 && (
            <div className="panel-body">
              <div className="workspace-empty">
                {vi ? 'Chưa có tài khoản ngân hàng thụ hưởng nào.' : 'No beneficiary accounts yet.'}
              </div>
            </div>
          )}

          {banks.data && banks.data.items.length > 0 && (
            <div className="table-wrap">
              <table className="dt-table">
                <thead>
                  <tr>
                    <th>{vi ? 'Ngân hàng' : 'Bank'}</th>
                    <th>{vi ? 'Số tài khoản' : 'Account'}</th>
                    <th>{vi ? 'Chủ tài khoản' : 'Account holder'}</th>
                    <th>{vi ? 'Trạng thái' : 'Status'}</th>
                    {account.canManage && <th className="table-right">{vi ? 'Thao tác' : 'Actions'}</th>}
                  </tr>
                </thead>
                <tbody>
                  {banks.data.items.map((b) => (
                    <tr key={b.id}>
                      <td>
                        <span className="dt-primary">{b.bankName}</span>
                        <small className="hint mono"> · {b.bankCode}</small>
                      </td>
                      <td className="mono">{b.accountMasked}</td>
                      <td>{b.holderName}</td>
                      <td>
                        <span className={badgeTone(b.status)}>{billingStatus(b.status, locale)}</span>
                      </td>
                      {account.canManage && (
                        <td className="table-right dt-nowrap">
                          <button
                            type="button"
                            className="btn btn--secondary btn--sm"
                            disabled={action.busy}
                            onClick={() => setRemoveBankTarget(b)}
                          >
                            <IconTrash size={13} />
                            <span>{vi ? 'Gỡ' : 'Remove'}</span>
                          </button>
                        </td>
                      )}
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
        </section>
      )}

      {/* WALLET TAB 3: LEDGER ENTRIES */}
      {walletView && activeTab === 'ledger' && (
        <section className="panel">
          <div className="panel-header">
            <div>
              <h2 className="panel-title">{vi ? 'Sổ cái giao dịch ví' : 'Wallet ledger history'}</h2>
              <p className="panel-subtitle">
                {vi
                  ? 'Bút toán kế toán kép bất biến cho mọi khoản nạp, thanh toán, rút tiền và hoàn tiền.'
                  : 'Immutable double-entry ledger records for all wallet credits, debits, and refunds.'}
              </p>
            </div>
          </div>

          {entries.data && entries.data.items.length === 0 && (
            <div className="panel-body">
              <div className="workspace-empty">
                {vi ? 'Chưa có phát sinh giao dịch ví.' : 'No ledger entries yet.'}
              </div>
            </div>
          )}

          {entries.data && entries.data.items.length > 0 && (
            <div className="table-wrap">
              <table className="dt-table">
                <thead>
                  <tr>
                    <th>{vi ? 'Thời gian' : 'Timestamp'}</th>
                    <th>{vi ? 'Nghiệp vụ' : 'Transaction'}</th>
                    <th>{vi ? 'Ghi chú' : 'Note'}</th>
                    <th className="table-right">{vi ? 'Biến động ví' : 'Wallet delta'}</th>
                    <th className="table-right">{vi ? 'Bút toán' : 'Journal'}</th>
                  </tr>
                </thead>
                <tbody>
                  {entries.data.items.map((j) => {
                    const delta = walletDeltaVnd(j)
                    return (
                      <tr key={j.id}>
                        <td className="dt-secondary dt-nowrap">{formatDateTime(j.createdAt, locale)}</td>
                        <td className="dt-primary">{ledgerKindLabel(j.kind, vi)}</td>
                        <td className="dt-secondary">{j.note || '—'}</td>
                        <td className="table-right">
                          {delta !== null ? (
                            <span
                              className={
                                delta >= 0 ? 'ws-amount ws-amount--in' : 'ws-amount ws-amount--out'
                              }
                            >
                              {delta >= 0 ? '+' : '−'}
                              {fmt(Math.abs(delta))}
                            </span>
                          ) : (
                            <span className="hint">—</span>
                          )}
                        </td>
                        <td className="table-right dt-nowrap">
                          <button
                            type="button"
                            className="btn btn--secondary btn--sm"
                            onClick={() => setInspectJournal(j)}
                          >
                            <IconFileText size={13} />
                            <span>{vi ? 'Bút toán' : 'Postings'}</span>
                          </button>
                        </td>
                      </tr>
                    )
                  })}
                </tbody>
              </table>
            </div>
          )}

          {(cursors.length > 0 || entries.data?.nextCursor) && (
            <div className="panel-footer">
              <div className="ws-actions">
                {cursors.length > 0 && (
                  <button
                    type="button"
                    className="btn btn--secondary btn--sm"
                    onClick={() => setCursors((c) => c.slice(0, -1))}
                  >
                    {vi ? 'Trang trước' : 'Previous'}
                  </button>
                )}
                {entries.data?.nextCursor && (
                  <button
                    type="button"
                    className="btn btn--secondary btn--sm"
                    onClick={() => setCursors((c) => [...c, entries.data!.nextCursor!])}
                  >
                    {vi ? 'Trang sau' : 'Next'}
                  </button>
                )}
              </div>
            </div>
          )}
        </section>
      )}

      {/* REFUND REQUESTS (Shown on Billing Orders tab AND Wallet Ledger tab) */}
      {(!walletView || activeTab === 'ledger') && (
        <section className="panel">
          <div className="panel-header">
            <div>
              <h2 className="panel-title">{vi ? 'Yêu cầu hoàn tiền' : 'Refund requests'}</h2>
              <p className="panel-subtitle">
                {vi
                  ? 'Gửi yêu cầu hoàn tiền cho đơn đã thanh toán, giao dịch trùng hoặc số dư ví.'
                  : 'Request refunds for paid orders, duplicate charges, or wallet deposits.'}
              </p>
            </div>
            <div className="ws-actions">
              {refundId && (
                <Link className="btn btn--secondary btn--sm" to={viewPath}>
                  {vi ? 'Tất cả hồ sơ' : 'All refund cases'}
                </Link>
              )}
              {account.canManage && (
                <button
                  type="button"
                  className="btn btn--secondary btn--sm"
                  onClick={() => setRefundModalOpen(true)}
                >
                  <IconPlus size={13} />
                  <span>{vi ? 'Tạo yêu cầu hoàn tiền' : 'Request refund'}</span>
                </button>
              )}
            </div>
          </div>

          {refunds.data && refunds.data.items.length === 0 && (
            <div className="panel-body">
              <div className="workspace-empty">
                {vi ? 'Chưa có hồ sơ hoàn tiền nào.' : 'No refund requests yet.'}
              </div>
            </div>
          )}

          {refunds.data && refunds.data.items.length > 0 && (
            <div className="table-wrap">
              <table className="dt-table">
                <thead>
                  <tr>
                    <th>{vi ? 'Mã hồ sơ' : 'Case'}</th>
                    <th>{vi ? 'Lý do' : 'Reason'}</th>
                    <th>{vi ? 'Trạng thái' : 'Status'}</th>
                    <th className="table-right">{vi ? 'Đề nghị / Đã duyệt' : 'Requested / Approved'}</th>
                    <th className="table-right">{vi ? 'Chi tiết' : 'Inspect'}</th>
                  </tr>
                </thead>
                <tbody>
                  {refunds.data.items.map((r) => (
                    <tr key={r.id}>
                      <td className="dt-primary mono">{r.caseCode}</td>
                      <td className="dt-secondary">{r.reason}</td>
                      <td>
                        <span className={badgeTone(r.status)}>{billingStatus(r.status, locale)}</span>
                      </td>
                      <td className="table-right ws-amount">
                        <div>{fmt(r.requestedAmountVnd)}</div>
                        {r.approvedAmountVnd !== null && (
                          <small className="hint">
                            {vi ? 'Duyệt: ' : 'Approved: '}
                            {fmt(r.approvedAmountVnd)}
                          </small>
                        )}
                      </td>
                      <td className="table-right dt-nowrap">
                        <button
                          type="button"
                          className="btn btn--secondary btn--sm"
                          onClick={() => setInspectRefund(r)}
                        >
                          {vi ? 'Lịch sử' : 'Timeline'}
                        </button>
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}

          {!refundId && (
            <HistoryPages
              pages={refundPages}
              next={refunds.data?.nextCursor}
              setPages={setRefundPages}
            />
          )}
        </section>
      )}

      {/* MODAL: Add Beneficiary Bank Account */}
      <ModalDialog
        open={addBankOpen}
        title={vi ? 'Thêm tài khoản ngân hàng thụ hưởng' : 'Add beneficiary bank account'}
        onClose={() => setAddBankOpen(false)}
      >
        <form
          className="form-stack"
          onSubmit={(e) => {
            e.preventDefault()
            const form = e.currentTarget
            const data = new FormData(form)
            void action.run(async () => {
              await post('/bank-accounts', Object.fromEntries(data))
              setAddBankOpen(false)
              changed()
            })
          }}
        >
          <RequestState error={action.error} destination="wallet" />
          <div className="ws-grid-2">
            <label className="ws-field">
              <span>{vi ? 'Mã ngân hàng (VD: VCB, TCB, MB)' : 'Bank code (e.g. VCB, TCB)'}</span>
              <input className="ws-input mono" name="bankCode" required autoComplete="off" autoFocus />
            </label>
            <label className="ws-field">
              <span>{vi ? 'Tên ngân hàng' : 'Bank name'}</span>
              <input className="ws-input" name="bankName" required autoComplete="off" />
            </label>
          </div>
          <label className="ws-field">
            <span>{vi ? 'Số tài khoản' : 'Account number'}</span>
            <input className="ws-input mono" name="accountNumber" required autoComplete="off" />
          </label>
          <label className="ws-field">
            <span>{vi ? 'Tên chủ tài khoản (không dấu / theo sổ ngân hàng)' : 'Account holder name'}</span>
            <input className="ws-input" name="holderName" required autoComplete="off" />
          </label>
          <div className="btn-group justify-end">
            <button type="button" className="btn btn--secondary btn--sm" onClick={() => setAddBankOpen(false)}>
              {t('cancel')}
            </button>
            <button type="submit" className="btn btn--primary btn--sm" disabled={action.busy}>
              <IconBank size={14} />
              <span>{vi ? 'Gửi xác minh' : 'Submit for verification'}</span>
            </button>
          </div>
        </form>
      </ModalDialog>

      {/* MODAL: Remove Beneficiary Bank */}
      <ModalDialog
        open={Boolean(removeBankTarget)}
        title={vi ? 'Gỡ tài khoản thụ hưởng' : 'Remove beneficiary account'}
        onClose={() => setRemoveBankTarget(null)}
        footer={
          <>
            <button type="button" className="btn btn--secondary btn--sm" onClick={() => setRemoveBankTarget(null)}>
              {t('cancel')}
            </button>
            <button
              type="button"
              className="btn btn--danger-solid btn--sm"
              disabled={action.busy}
              onClick={() => {
                if (!removeBankTarget) return
                void action.run(async () => {
                  await post('/bank-accounts/' + removeBankTarget.id, {}, 'DELETE')
                  setRemoveBankTarget(null)
                  changed()
                })
              }}
            >
              <IconTrash size={13} />
              <span>{vi ? 'Xác nhận gỡ' : 'Remove'}</span>
            </button>
          </>
        }
      >
        {removeBankTarget && (
          <p>
            {vi
              ? `Gỡ tài khoản ${removeBankTarget.bankName} · ${removeBankTarget.accountMasked} (${removeBankTarget.holderName}) khỏi danh sách thụ hưởng?`
              : `Remove ${removeBankTarget.bankName} · ${removeBankTarget.accountMasked} (${removeBankTarget.holderName}) from beneficiaries?`}
          </p>
        )}
      </ModalDialog>

      {/* MODAL: Confirm Withdrawal Submission */}
      <ModalDialog
        open={confirmWithdrawOpen && Boolean(selectedBank)}
        title={vi ? 'Xác nhận gửi yêu cầu rút tiền' : 'Confirm withdrawal request'}
        onClose={() => setConfirmWithdrawOpen(false)}
        footer={
          <>
            <button type="button" className="btn btn--secondary btn--sm" onClick={() => setConfirmWithdrawOpen(false)}>
              {t('cancel')}
            </button>
            <button
              type="button"
              className="btn btn--primary btn--sm"
              disabled={action.busy}
              onClick={() => {
                if (!selectedBank) return
                void action.run(async () => {
                  await post('/withdrawals', {
                    bankAccountId: draft.bank,
                    amountVnd: requestedNum,
                    idempotencyKey: draft.key,
                  })
                  updateDraft('', '')
                  setConfirmWithdrawOpen(false)
                  changed()
                })
              }}
            >
              <IconCheck size={14} />
              <span>{vi ? 'Gửi yêu cầu rút tiền' : 'Submit withdrawal'}</span>
            </button>
          </>
        }
      >
        {selectedBank && (
          <div className="workspace-stack">
            <dl className="ws-kv-list">
              <div className="ws-kv-row">
                <dt>{vi ? 'Ngân hàng nhận' : 'Destination bank'}</dt>
                <dd>{selectedBank.bankCode} · {selectedBank.accountMasked}</dd>
              </div>
              <div className="ws-kv-row">
                <dt>{vi ? 'Chủ tài khoản' : 'Account holder'}</dt>
                <dd>{selectedBank.holderName}</dd>
              </div>
              <div className="ws-kv-row">
                <dt>{vi ? 'Số tiền rút' : 'Withdrawal amount'}</dt>
                <dd>{fmt(requestedNum)}</dd>
              </div>
              <div className="ws-kv-row">
                <dt>{vi ? 'Phí rút' : 'Fee'}</dt>
                <dd>{fmt(feeNum)}</dd>
              </div>
              <div className="ws-kv-row ws-kv-row--total">
                <dt>{vi ? 'Thực nhận' : 'Net payout'}</dt>
                <dd>{fmt(netNum)}</dd>
              </div>
            </dl>
            <div className="ws-callout">
              {vi
                ? 'Khoản tiền này sẽ được tạm giữ trong ví cho đến khi bộ phận tài chính duyệt và chuyển khoản thành công.'
                : 'This amount will be held in your wallet until finance approves and completes the payout.'}
            </div>
          </div>
        )}
      </ModalDialog>

      {/* MODAL: Cancel Withdrawal */}
      <ModalDialog
        open={Boolean(cancelWithdrawalTarget)}
        title={vi ? 'Hủy yêu cầu rút tiền' : 'Cancel withdrawal request'}
        onClose={() => setCancelWithdrawalTarget(null)}
        footer={
          <>
            <button type="button" className="btn btn--secondary btn--sm" onClick={() => setCancelWithdrawalTarget(null)}>
              {t('cancel')}
            </button>
            <button
              type="button"
              className="btn btn--danger-solid btn--sm"
              disabled={action.busy}
              onClick={() => {
                if (!cancelWithdrawalTarget) return
                void action.run(async () => {
                  await post('/withdrawals/' + cancelWithdrawalTarget.id + '/cancel', {})
                  setCancelWithdrawalTarget(null)
                  changed()
                })
              }}
            >
              <span>{vi ? 'Xác nhận hủy lệnh' : 'Cancel withdrawal'}</span>
            </button>
          </>
        }
      >
        {cancelWithdrawalTarget && (
          <p>
            {vi
              ? `Hủy lệnh rút ${cancelWithdrawalTarget.withdrawalCode} (${fmt(cancelWithdrawalTarget.amountVnd)})? Số tiền đang giữ sẽ được giải phóng ngay về số dư khả dụng.`
              : `Cancel withdrawal ${cancelWithdrawalTarget.withdrawalCode} (${fmt(cancelWithdrawalTarget.amountVnd)})? Held funds will return to your available balance immediately.`}
          </p>
        )}
      </ModalDialog>

      {/* MODAL: Withdrawal Detail & Timeline */}
      <ModalDialog
        open={Boolean(inspectWithdrawal)}
        title={inspectWithdrawal ? `${vi ? 'Lệnh rút' : 'Withdrawal'} · ${inspectWithdrawal.withdrawalCode}` : ''}
        onClose={() => setInspectWithdrawal(null)}
      >
        {inspectWithdrawal && (
          <div className="workspace-stack">
            <dl className="ws-kv-list">
              <div className="ws-kv-row">
                <dt>{vi ? 'Trạng thái' : 'Status'}</dt>
                <dd><span className={badgeTone(inspectWithdrawal.status)}>{billingStatus(inspectWithdrawal.status, locale)}</span></dd>
              </div>
              <div className="ws-kv-row">
                <dt>{vi ? 'Tài khoản nhận' : 'Destination'}</dt>
                <dd>{inspectWithdrawal.destinationMasked}</dd>
              </div>
              <div className="ws-kv-row">
                <dt>{vi ? 'Số tiền rút' : 'Amount'}</dt>
                <dd>{fmt(inspectWithdrawal.amountVnd)}</dd>
              </div>
              <div className="ws-kv-row">
                <dt>{vi ? 'Thực nhận' : 'Net payout'}</dt>
                <dd>{fmt(inspectWithdrawal.netVnd)}</dd>
              </div>
            </dl>
            {inspectWithdrawal.rejectionReason && (
              <div className="ws-callout ws-callout--danger">
                <strong>{vi ? 'Lý do từ chối: ' : 'Rejection reason: '}</strong>
                {inspectWithdrawal.rejectionReason}
              </div>
            )}
            <div className="ws-timeline">
              {inspectWithdrawal.timeline.map((step, i) => (
                <div key={i} className="ws-timeline-item">
                  <span className="ws-timeline-dot" aria-hidden="true" />
                  <div className="ws-timeline-head">
                    <strong>{billingStatus(step.status, locale)}</strong>
                    <span className="ws-timeline-meta">{billingTime(step.at, locale)}</span>
                  </div>
                </div>
              ))}
            </div>
          </div>
        )}
      </ModalDialog>

      {/* MODAL: Refund Timeline Detail */}
      <ModalDialog
        open={Boolean(inspectRefund)}
        title={inspectRefund ? `${vi ? 'Hồ sơ hoàn tiền' : 'Refund case'} · ${inspectRefund.caseCode}` : ''}
        onClose={() => setInspectRefund(null)}
      >
        {inspectRefund && (
          <div className="workspace-stack">
            <dl className="ws-kv-list">
              <div className="ws-kv-row">
                <dt>{vi ? 'Trạng thái' : 'Status'}</dt>
                <dd><span className={badgeTone(inspectRefund.status)}>{billingStatus(inspectRefund.status, locale)}</span></dd>
              </div>
              <div className="ws-kv-row">
                <dt>{vi ? 'Số tiền đề nghị' : 'Requested'}</dt>
                <dd>{fmt(inspectRefund.requestedAmountVnd)}</dd>
              </div>
              {inspectRefund.approvedAmountVnd !== null && (
                <div className="ws-kv-row">
                  <dt>{vi ? 'Số tiền duyệt' : 'Approved'}</dt>
                  <dd>{fmt(inspectRefund.approvedAmountVnd)}</dd>
                </div>
              )}
              <div className="ws-kv-row">
                <dt>{vi ? 'Lý do' : 'Reason'}</dt>
                <dd>{inspectRefund.reason}</dd>
              </div>
            </dl>
            {inspectRefund.rejectionReason && (
              <div className="ws-callout ws-callout--danger">{inspectRefund.rejectionReason}</div>
            )}
            <div className="ws-timeline">
              {inspectRefund.timeline.map((step, i) => (
                <div key={i} className="ws-timeline-item">
                  <span className="ws-timeline-dot" aria-hidden="true" />
                  <div className="ws-timeline-head">
                    <strong>{billingStatus(step.status, locale)}</strong>
                    <span className="ws-timeline-meta">{billingTime(step.at, locale)}</span>
                  </div>
                </div>
              ))}
            </div>
          </div>
        )}
      </ModalDialog>

      {/* MODAL: Request Refund */}
      <ModalDialog
        open={refundModalOpen}
        title={vi ? 'Tạo yêu cầu hoàn tiền' : 'Request a refund'}
        onClose={() => setRefundModalOpen(false)}
      >
        <form
          className="form-stack"
          onSubmit={(e) => {
            e.preventDefault()
            const form = e.currentTarget
            const f = new FormData(form)
            void action.run(async () => {
              await post('/refunds', {
                kind: refundKind,
                reason: String(f.get('reason') ?? '').trim(),
                requestedAmountVnd: Number(f.get('amount')),
                ...(refundKind === 'unallocated_payment'
                  ? { paymentReviewCaseId: String(f.get('reference') ?? '').trim() }
                  : refundKind !== 'deposit_refund'
                    ? { orderId: String(f.get('reference') ?? '').trim() }
                    : {}),
              })
              setRefundModalOpen(false)
              changed()
            })
          }}
        >
          <RequestState error={action.error} destination={walletView ? 'wallet' : 'billing'} />
          <div className="ws-field">
            <span>{vi ? 'Nguồn hoàn tiền' : 'Refund source'}</span>
            <SelectField value={refundKind} options={refundKindOptions} onChange={(v) => setRefundKind(v)} />
          </div>
          {refundKind !== 'deposit_refund' && (
            <label className="ws-field">
              <span>
                {refundKind === 'unallocated_payment'
                  ? vi
                    ? 'ID hồ sơ đối soát'
                    : 'Review case ID'
                  : vi
                    ? 'ID đơn hàng'
                    : 'Order ID'}
              </span>
              <input
                className="ws-input mono"
                required
                name="reference"
                defaultValue={refundKind === 'unallocated_payment' ? '' : orderId ?? ''}
              />
            </label>
          )}
          <label className="ws-field">
            <span>{vi ? 'Số tiền đề nghị (VND)' : 'Requested amount (VND)'}</span>
            <input className="ws-input" name="amount" type="number" min={1} required />
          </label>
          <label className="ws-field">
            <span>{vi ? 'Lý do chi tiết' : 'Detailed reason'}</span>
            <textarea className="ws-textarea" name="reason" minLength={5} maxLength={500} required />
          </label>
          <div className="btn-group justify-end">
            <button type="button" className="btn btn--secondary btn--sm" onClick={() => setRefundModalOpen(false)}>
              {t('cancel')}
            </button>
            <button type="submit" className="btn btn--primary btn--sm" disabled={action.busy}>
              <span>{vi ? 'Gửi yêu cầu hoàn tiền' : 'Submit refund request'}</span>
            </button>
          </div>
        </form>
      </ModalDialog>

      {/* MODAL: Double-entry Journal Postings */}
      <ModalDialog
        open={Boolean(inspectJournal)}
        title={inspectJournal ? ledgerKindLabel(inspectJournal.kind, vi) : ''}
        onClose={() => setInspectJournal(null)}
      >
        {inspectJournal && (
          <div className="workspace-stack">
            <div className="hint mono">
              ID: {inspectJournal.id} · {formatDateTime(inspectJournal.createdAt, locale)}
            </div>
            {inspectJournal.note && <p>{inspectJournal.note}</p>}
            <div className="table-wrap">
              <table className="dt-table">
                <thead>
                  <tr>
                    <th>{vi ? 'Tài khoản sổ cái' : 'Ledger account'}</th>
                    <th>{vi ? 'Chiều' : 'Side'}</th>
                    <th className="table-right">{vi ? 'Số tiền' : 'Amount'}</th>
                  </tr>
                </thead>
                <tbody>
                  {inspectJournal.postings.map((p, i) => (
                    <tr key={i}>
                      <td className="mono">{p.account}</td>
                      <td><span className="badge mono">{p.direction}</span></td>
                      <td className="table-right ws-amount">{fmt(p.amountVnd)}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          </div>
        )}
      </ModalDialog>
    </div>
  )
}

function HistoryPages({
  pages,
  next,
  setPages,
}: {
  pages: string[]
  next?: string | null
  setPages: (value: string[]) => void
}) {
  const { locale } = useI18n()
  if (!pages.length && !next) return null
  return (
    <div className="panel-footer">
      <div className="ws-actions">
        <button
          type="button"
          className="btn btn--secondary btn--sm"
          disabled={!pages.length}
          onClick={() => setPages(pages.slice(0, -1))}
        >
          {locale === 'vi' ? 'Trang trước' : 'Previous'}
        </button>
        <button
          type="button"
          className="btn btn--secondary btn--sm"
          disabled={!next}
          onClick={() => {
            if (next) setPages([...pages, next])
          }}
        >
          {locale === 'vi' ? 'Trang sau' : 'Next'}
        </button>
      </div>
    </div>
  )
}
