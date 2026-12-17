import type { Permission } from '@/platform/http/types.ts'

export const financeBase = '/internal/billing'
export type Queue = 'withdrawals' | 'refunds' | 'review-cases' | 'bank-accounts/pending'

export interface FinanceRecord {
  id: string
  status: string
  createdAt: string
  billingAccountId?: string | null
  orderId?: string | null
  movementId?: string | null
  version?: number
  caseCode?: string
  withdrawalCode?: string
  kind?: string
  reason?: string
  rejectionReason?: string | null
  resolutionNote?: string | null
  requestedAmountVnd?: number
  approvedAmountVnd?: number | null
  bankRefundVnd?: number | null
  walletRefundVnd?: number | null
  amountVnd?: number
  feeVnd?: number
  netVnd?: number
  transferCode?: string | null
  destinationMasked?: string
  maskedBankReference?: string | null
  holderName?: string
  bankName?: string
  accountMasked?: string
  timeline?: { status: string; at: string; note?: string }[]
}
type Text = readonly [string, string]
interface Field {
  name: string
  title: Text
  optional?: boolean
  number?: boolean
  min?: number
  max?: number
  value?: string
  choices?: ReadonlyArray<readonly [string, Text]>
}
export interface Operation {
  endpoint: string
  title: Text
  permission: Permission
  statuses: string[]
  fields: Field[]
  versioned?: boolean
  read?: boolean
  resolution?: string
}

const reason: Field = { name: 'reason', title: ['Lý do', 'Reason'], min: 5 }
const note: Field = { name: 'note', title: ['Ghi chú xử lý', 'Processing note'], min: 3 }
const reference: Field = { name: 'bankReference', title: ['Tham chiếu ngân hàng', 'Bank reference'], min: 3, max: 128 }
const evidence: Field = { name: 'evidence', title: ['Bằng chứng đối chiếu', 'Supporting evidence'], min: 5 }
const movement: Field = { name: 'movementId', title: ['ID giao dịch sao kê', 'Bank movement ID'], optional: true }
const verifyRefund: Operation = { endpoint: 'verify', title: ['Tiếp nhận hồ sơ', 'Start verification'], permission: 'billing:review', statuses: ['submitted'], fields: [] }

export function operations(queue: Queue, row: FinanceRecord): Operation[] {
  let actions: Operation[]
  if (queue === 'withdrawals') {
    actions = [
      { endpoint: 'review', title: ['Nhận xét duyệt', 'Claim for review'], permission: 'withdrawals:review', statuses: ['submitted'], fields: [], versioned: true },
      { endpoint: 'approve', title: ['Duyệt lệnh rút', 'Approve withdrawal'], permission: 'withdrawals:approve', statuses: ['under_review'], fields: [], versioned: true },
      { endpoint: 'reject', title: ['Từ chối', 'Reject'], permission: 'withdrawals:review', statuses: ['submitted','under_review'], fields: [reason], versioned: true },
      { endpoint: 'begin-transfer', title: ['Nhận lệnh chuyển khoản', 'Claim bank transfer'], permission: 'withdrawals:pay', statuses: ['approved'], fields: [], versioned: true },
      { endpoint: 'transfer-details', title: ['Xem thông tin chuyển khoản', 'View transfer instructions'], permission: 'withdrawals:pay', statuses: ['transferring'], fields: [], read: true },
      { endpoint: 'submit-reference', title: ['Ghi nhận giao dịch chi', 'Record outgoing transfer'], permission: 'withdrawals:pay', statuses: ['transferring'], versioned: true, fields: [
        reference, { name: 'actualPaidVnd', title: ['Thực chuyển (VND)', 'Actually sent (VND)'], number: true, min: 1 },
        { name: 'receiptReference', title: ['Tham chiếu biên lai', 'Receipt reference'], optional: true, max: 256 },
      ] },
      { endpoint: 'reconcile', title: ['Đối soát lệnh rút', 'Reconcile payout'], permission: 'withdrawals:reconcile', statuses: ['reconciling'], versioned: true, fields: [
        { name: 'outcome', title: ['Kết quả', 'Outcome'], choices: [['paid',['Đã chi','Paid']],['failed',['Thất bại','Failed']]] },
        reference, movement, evidence,
      ] },
      { endpoint: 'return', title: ['Ghi nhận tiền ngân hàng trả lại', 'Record returned payout'], permission: 'withdrawals:reconcile', statuses: ['paid'], versioned: true, fields: [
        { ...reference, name: 'returnMovementReference', title: ['Tham chiếu tiền về', 'Incoming return reference'] },
        { ...movement, name: 'returnMovementId' }, reason,
      ] },
    ]
  } else if (queue === 'refunds') {
    actions = [
      verifyRefund,
      { endpoint: 'approve', title: ['Duyệt hoàn tiền', 'Approve refund'], permission: 'billing:approve_refund', statuses: ['submitted','verifying'], versioned: true, fields: [
        { name: 'approvedAmountVnd', title: ['Số tiền duyệt (VND)', 'Approved amount (VND)'], number: true, min: 1, max: row.requestedAmountVnd },
        { name: 'addonUnitsToRevoke', title: ['Đơn vị add-on thu hồi', 'Add-on units to revoke'], number: true, min: 0, optional: true }, note,
      ] },
      { endpoint: 'reject', title: ['Từ chối hoàn', 'Reject refund'], permission: 'billing:approve_refund', statuses: ['submitted','verifying'], versioned: true, fields: [reason] },
      { endpoint: 'confirm-payout', title: ['Xác nhận đã chuyển tiền hoàn', 'Confirm refund payout'], permission: 'billing:reconcile', statuses: ['approved','preparing_payout'], versioned: true, fields: [reference,note] },
    ]
  } else if (queue === 'bank-accounts/pending') {
    actions = [{ endpoint: 'verify', title: ['Xác minh thụ hưởng', 'Verify beneficiary'], permission: 'withdrawals:review', statuses: ['pending_verification'], fields: [{ ...evidence, min: 3, max: 200 }] }]
  } else {
    const resolve = (resolution: string, title: Text, fields: Field[]): Operation => ({
      endpoint: 'resolve', resolution, title, fields: [...fields,note], permission: 'billing:reconcile', statuses: ['open'],
    })
    const account: Field = { name: 'billingAccountId', title: ['ID tài khoản thanh toán', 'Billing account ID'], value: row.billingAccountId ?? '', max: 128 }
    actions = row.reason === 'movement_data_conflict'
      ? [resolve('resolve_conflict',['Xác nhận đã đối chiếu sai lệch','Resolve verified discrepancy'],[])]
      : [
        resolve('allocate_to_order',['Khớp vào đơn','Allocate to order'],[{ name: 'orderId', title: ['ID đơn hàng','Order ID'], value: row.orderId ?? '', max: 128 }]),
        resolve('credit_wallet',['Phân bổ vào ví','Credit wallet'],[account]),
        resolve('mark_for_refund',['Mở hồ sơ hoàn','Open refund case'],[account]),
        ...(row.reason === 'missing_bank_reference' ? [resolve('dismiss_duplicate',['Xác nhận bản ghi trùng','Dismiss duplicate'],[])] : []),
      ]
  }
  return actions.filter(action => action.statuses.includes(row.status))
}

export const queueStatuses: Record<Queue, string[]> = {
  withdrawals: ['submitted','under_review','approved','transferring','reconciling','paid','failed','cancelled','rejected','payout_returned'],
  refunds: ['submitted','verifying','approved','preparing_payout','refunded','rejected','needs_reconciliation'],
  'review-cases': ['open','refund_pending','resolved_allocated','resolved_wallet_credited','resolved_refunded','resolved_conflict','resolved_dismissed'],
  'bank-accounts/pending': ['pending_verification'],
}
