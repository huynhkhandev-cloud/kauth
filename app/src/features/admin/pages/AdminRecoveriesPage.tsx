import { useCallback, useEffect, useMemo, useState } from 'react'
import { internalUserDetailPath } from '@/app/routes.ts'
import {
  errorSummary,
  isPasswordStepUpError,
  isStepUpError,
} from '@/platform/http/api-error.ts'
import { useI18n } from '@/platform/i18n/i18n-context.ts'
import { Link } from '@/platform/router/Router.tsx'
import { useSingleFlight } from '@/platform/security/single-flight.ts'
import { useSession } from '@/platform/session/session-context.ts'
import { Alert } from '@/shared/ui/Alert.tsx'
import {
  IconAlertTriangle,
  IconCheck,
  IconClock,
  IconKeyRound,
  IconRefreshCw,
  IconShieldCheck,
  IconX,
} from '@/shared/ui/Icons.tsx'
import { ModalDialog } from '@/shared/ui/ModalDialog.tsx'
import { StepUpNotice } from '@/shared/ui/StepUpNotice.tsx'
import { formatDateTime, formatTimeRemaining } from '@/shared/utils/format.ts'
import {
  approveRecoveryRequest,
  cancelRecoveryRequest,
  completeRecoveryRequest,
  listRecoveries,
  type RecoveryRequestItem,
} from '../api/admin.api.ts'
import { emergencyCompleteRecovery } from '../api/telegram.api.ts'

type RecoveryFilter = 'all' | 'active' | 'completed' | 'cancelled'

export function AdminRecoveriesPage() {
  const { locale, t } = useI18n()
  const vi = locale === 'vi'
  const { session, hasPermission } = useSession()
  const flight = useSingleFlight()

  const [items, setItems] = useState<RecoveryRequestItem[]>([])
  const [nextCursor, setNextCursor] = useState<string | null>(null)
  const [loading, setLoading] = useState(true)
  const [filter, setFilter] = useState<RecoveryFilter>('all')
  const [banner, setBanner] = useState<{
    tone: 'success' | 'danger'
    message: string
    requestId?: string
  } | null>(null)
  const [stepUpState, setStepUpState] = useState<{ requirePassword: boolean } | null>(null)
  const [completeTarget, setCompleteTarget] = useState<RecoveryRequestItem | null>(null)
  const [emergencyTarget, setEmergencyTarget] = useState<RecoveryRequestItem | null>(null)

  const loadRecoveries = useCallback(
    async (cursor?: string, append = false, signal?: AbortSignal) => {
      if (!append) setLoading(true)
      try {
        const page = await listRecoveries(cursor, 25, signal)
        setItems((prev) => (append ? [...prev, ...page.items] : page.items))
        setNextCursor(page.nextCursor)
      } catch (err) {
        if (!signal?.aborted) {
          if (isStepUpError(err)) {
            setStepUpState({ requirePassword: isPasswordStepUpError(err) })
          } else {
            const info = errorSummary(err, locale)
            setBanner({ tone: 'danger', message: info.message, requestId: info.requestId })
          }
        }
      } finally {
        if (!signal?.aborted) setLoading(false)
      }
    },
    [locale],
  )

  useEffect(() => {
    const controller = new AbortController()
    void loadRecoveries(undefined, false, controller.signal)
    return () => controller.abort()
  }, [loadRecoveries])

  const handleMutationError = (err: unknown) => {
    if (isStepUpError(err)) {
      setStepUpState({ requirePassword: isPasswordStepUpError(err) })
      setBanner(null)
      return
    }
    const info = errorSummary(err, locale)
    setBanner({ tone: 'danger', message: info.message, requestId: info.requestId })
  }

  const handleApprove = async (item: RecoveryRequestItem) => {
    setBanner(null)
    setStepUpState(null)
    await flight.run(async () => {
      try {
        const res = await approveRecoveryRequest(item._id)
        setBanner({
          tone: 'success',
          message:
            res.status === 'approved'
              ? vi
                ? 'Đã ghi nhận phê duyệt thứ hai. Thời gian chờ an toàn 24 giờ đã bắt đầu.'
                : 'Second approval recorded. The 24-hour security hold has started.'
              : vi
                ? 'Đã ghi nhận phê duyệt đầu tiên. Cần thêm một quản trị viên bảo mật độc lập duyệt tiếp.'
                : 'First approval recorded. A second independent security administrator must approve.',
        })
        await loadRecoveries()
      } catch (err) {
        handleMutationError(err)
      }
    })
  }

  const handleCancel = async (item: RecoveryRequestItem) => {
    setBanner(null)
    setStepUpState(null)
    await flight.run(async () => {
      try {
        await cancelRecoveryRequest(item._id)
        setBanner({
          tone: 'success',
          message: vi ? 'Đã hủy yêu cầu khôi phục.' : 'Recovery request cancelled.',
        })
        await loadRecoveries()
      } catch (err) {
        handleMutationError(err)
      }
    })
  }

  const handleComplete = async () => {
    if (!completeTarget) return
    const target = completeTarget
    setCompleteTarget(null)
    setBanner(null)
    setStepUpState(null)
    await flight.run(async () => {
      try {
        await completeRecoveryRequest(target._id)
        setBanner({
          tone: 'success',
          message: vi
            ? 'Đã hoàn tất khôi phục tài khoản. Các thiết bị xác thực cũ đã được gỡ và liên kết đặt lại mật khẩu đã được gửi.'
            : 'Account recovery completed. Previous factors were removed and a password reset link was queued.',
        })
        await loadRecoveries()
      } catch (err) {
        handleMutationError(err)
      }
    })
  }

  const handleEmergencyComplete = async () => {
    if (!emergencyTarget) return
    const target = emergencyTarget
    setEmergencyTarget(null)
    setBanner(null)
    setStepUpState(null)
    await flight.run(async () => {
      try {
        await emergencyCompleteRecovery(target._id)
        setBanner({
          tone: 'success',
          message: vi
            ? 'Đã hoàn tất khôi phục khẩn cấp (Super Admin). Toàn bộ 2FA/phiên cũ đã được gỡ và email đặt lại mật khẩu đã được gửi.'
            : 'Emergency Super Admin recovery completed. Old factors/sessions were revoked and a password reset link was queued.',
        })
        await loadRecoveries()
      } catch (err) {
        handleMutationError(err)
      }
    })
  }

  const currentUserId = session?.user.id ?? ''
  const now = Date.now()

  const summary = useMemo(() => {
    let pending = 0
    let holding = 0
    let ready = 0
    let finished = 0
    for (const item of items) {
      const expired =
        (item.status === 'pending' || item.status === 'approved') &&
        Date.parse(item.expiresAt) <= now
      if (item.status === 'completed' || item.status === 'cancelled' || expired) {
        finished += 1
      } else if (item.status === 'pending') {
        pending += 1
      } else if (item.status === 'approved') {
        if (Date.parse(item.notBefore) <= now) ready += 1
        else holding += 1
      }
    }
    return { pending, holding, ready, finished }
  }, [items, now])

  const filteredItems = useMemo(() => {
    return items.filter((item) => {
      if (filter === 'all') return true
      if (filter === 'active') return item.status === 'pending' || item.status === 'approved'
      return item.status === filter
    })
  }, [filter, items])

  return (
    <>
      <section className="ov-hero" aria-label={vi ? 'Khôi phục tài khoản 2FA' : '2FA account recoveries'}>
        <div className="ov-hero-identity">
          <div className="ov-hero-avatar-wrap">
            <span className="ov-hero-avatar" aria-hidden="true">
              <IconKeyRound size={24} />
            </span>
          </div>
          <div className="ov-hero-copy">
            <span className="ov-hero-eyebrow">
              {vi ? 'Phê duyệt độc lập 2 quản trị · Chờ 24h' : 'Dual-admin quorum · 24h security hold'}
            </span>
            <h1 className="ov-hero-title">
              {vi ? 'Yêu cầu khôi phục tài khoản' : 'Account recovery requests'}
            </h1>
            <div className="ov-hero-meta">
              <span className={summary.pending + summary.ready > 0 ? 'badge badge--warning' : 'badge badge--success'}>
                <IconShieldCheck size={12} />
                <span>
                  {vi
                    ? `${summary.pending + summary.holding + summary.ready} yêu cầu đang xử lý`
                    : `${summary.pending + summary.holding + summary.ready} active requests`}
                </span>
              </span>
              <span className="ov-meta-pill">
                <IconClock size={12} />
                <span>{vi ? 'Hiệu lực tối đa 7 ngày' : '7-day expiry window'}</span>
              </span>
            </div>
          </div>
        </div>

        <div className="ov-hero-actions">
          <button
            type="button"
            className="btn btn--secondary btn--sm"
            disabled={loading || flight.pending}
            onClick={() => void loadRecoveries()}
          >
            <IconRefreshCw size={14} />
            <span>{vi ? 'Làm mới' : 'Refresh'}</span>
          </button>
        </div>
      </section>

      {stepUpState && (
        <StepUpNotice destination="internal" requirePassword={stepUpState.requirePassword} />
      )}
      {banner && (
        <Alert tone={banner.tone} message={banner.message} requestId={banner.requestId} />
      )}

      {/* 4 Live KPI Cards */}
      <section className="ov-kpi-grid" aria-label={vi ? 'Tóm tắt khôi phục' : 'Recovery summary'}>
        <article className="ov-kpi-card">
          <div className="ov-kpi-top">
            <span className="ov-kpi-icon-box">
              <IconKeyRound size={16} />
            </span>
            <span className="badge badge--warning">{vi ? 'Chờ duyệt' : 'Pending'}</span>
          </div>
          <div className="ov-kpi-body">
            <span className="ov-kpi-label">{vi ? 'Cần phê duyệt (0–1/2)' : 'Needs quorum'}</span>
            <span className="ov-kpi-value">{loading ? '—' : summary.pending}</span>
          </div>
          <div className="ov-kpi-foot">
            <span className="ov-kpi-foot-copy">{vi ? 'Yêu cầu 2 security_admin độc lập' : 'Two independent security admins'}</span>
          </div>
        </article>

        <article className="ov-kpi-card">
          <div className="ov-kpi-top">
            <span className="ov-kpi-icon-box">
              <IconClock size={16} />
            </span>
            <span className="badge">{vi ? 'Chờ 24h' : 'Hold'}</span>
          </div>
          <div className="ov-kpi-body">
            <span className="ov-kpi-label">{vi ? 'Đang chờ an toàn' : 'In 24h hold'}</span>
            <span className="ov-kpi-value">{loading ? '—' : summary.holding}</span>
          </div>
          <div className="ov-kpi-foot">
            <span className="ov-kpi-foot-copy">{vi ? 'Đã đủ 2 duyệt, đang đếm lùi' : 'Approved, awaiting delay'}</span>
          </div>
        </article>

        <article className="ov-kpi-card">
          <div className="ov-kpi-top">
            <span className="ov-kpi-icon-box">
              <IconCheck size={16} />
            </span>
            <span className="badge badge--success">{vi ? 'Sẵn sàng' : 'Ready'}</span>
          </div>
          <div className="ov-kpi-body">
            <span className="ov-kpi-label">{vi ? 'Có thể hoàn tất ngay' : 'Ready to execute'}</span>
            <span className="ov-kpi-value">{loading ? '—' : summary.ready}</span>
          </div>
          <div className="ov-kpi-foot">
            <span className="ov-kpi-foot-copy">{vi ? 'Đã qua 24 giờ chờ an toàn' : 'Passed 24-hour safety delay'}</span>
          </div>
        </article>

        <article className="ov-kpi-card">
          <div className="ov-kpi-top">
            <span className="ov-kpi-icon-box">
              <IconShieldCheck size={16} />
            </span>
            <span className="badge">{vi ? 'Lịch sử' : 'History'}</span>
          </div>
          <div className="ov-kpi-body">
            <span className="ov-kpi-label">{vi ? 'Đã đóng / Hết hạn' : 'Closed / Expired'}</span>
            <span className="ov-kpi-value">{loading ? '—' : summary.finished}</span>
          </div>
          <div className="ov-kpi-foot">
            <span className="ov-kpi-foot-copy">{vi ? 'Hoàn tất, đã hủy hoặc hết hạn' : 'Completed, cancelled, or expired'}</span>
          </div>
        </article>
      </section>

      <section className="panel ov-card ov-card--full">
        <div className="ap-toolbar">
          <div className="hint">
            {vi
              ? 'Mỗi yêu cầu được khóa theo phiên bản mật khẩu & phiên hiện tại của tài khoản mục tiêu.'
              : "Every request is pinned to the target account's credential and session versions."}
          </div>
          <div className="ap-toolbar-right">
            <div className="ap-segment" role="group" aria-label={vi ? 'Lọc yêu cầu khôi phục' : 'Filter recoveries'}>
              {(['all', 'active', 'completed', 'cancelled'] as const).map((f) => (
                <button
                  key={f}
                  type="button"
                  className={filter === f ? 'ap-seg-btn ap-seg-btn--active' : 'ap-seg-btn'}
                  onClick={() => setFilter(f)}
                >
                  {f === 'all'
                    ? vi
                      ? 'Tất cả'
                      : 'All'
                    : f === 'active'
                      ? vi
                        ? 'Đang xử lý'
                        : 'Active'
                      : f === 'completed'
                        ? vi
                          ? 'Hoàn tất'
                          : 'Completed'
                        : vi
                          ? 'Đã hủy'
                          : 'Cancelled'}
                </button>
              ))}
            </div>
          </div>
        </div>

        {loading ? (
          <div className="loading-screen">
            {vi ? 'Đang tải các yêu cầu khôi phục...' : 'Loading recovery requests...'}
          </div>
        ) : filteredItems.length === 0 ? (
          <div className="ov-empty">
            <span className="ov-empty-emblem" aria-hidden="true">
              <IconKeyRound size={22} />
            </span>
            <h3 className="ov-empty-title">
              {vi ? 'Không có yêu cầu khôi phục nào' : 'No recovery requests found'}
            </h3>
            <p className="ov-empty-desc">
              {vi
                ? 'Bạn có thể mở yêu cầu khôi phục 2FA từ danh bạ Thành viên hoặc Hồ sơ 360° khi thành viên mất toàn bộ thiết bị xác thực.'
                : 'Open a manual 2FA recovery request from the People directory or Identity 360° when a member loses all authenticators.'}
            </p>
          </div>
        ) : (
          <ul className="ses-list">
            {filteredItems.map((item) => {
              const isExpired =
                (item.status === 'pending' || item.status === 'approved') &&
                Date.parse(item.expiresAt) <= now
              const holdFinished = Date.parse(item.notBefore) <= now
              const alreadyInvolved =
                currentUserId !== '' &&
                [item.userId, item.requestedBy, ...item.approvals].includes(currentUserId)
              const isSelfTarget = currentUserId !== '' && item.userId === currentUserId

              const canApprove =
                hasPermission('recovery:approve') && item.status === 'pending' && !isExpired
              const canComplete =
                hasPermission('recovery:approve') &&
                item.status === 'approved' &&
                holdFinished &&
                !isExpired
              const canCancel =
                hasPermission('recovery:request') &&
                (item.status === 'pending' || item.status === 'approved')

              const step1Done = true
              const step2Done = item.approvals.length >= 1 || item.status === 'completed'
              const step3Done = (item.approvals.length >= 2 && holdFinished) || item.status === 'completed'
              const step4Done = item.status === 'completed'

              return (
                <li key={item._id} className="ses-row">
                  <div className="ses-row-main">
                    <div className="ses-row-left">
                      <span className="sec-factor-icon" aria-hidden="true">
                        <IconKeyRound size={17} />
                      </span>
                      <div>
                        <div className="row-title">
                          <Link className="adm-user-link" to={internalUserDetailPath(item.userId)}>
                            {item.userName || item.userEmail || item.userId}
                          </Link>
                          {item.userEmail && item.userName && (
                            <span className="hint">{item.userEmail}</span>
                          )}
                          {isExpired && (
                            <span className="badge badge--danger">{vi ? 'Hết hạn' : 'Expired'}</span>
                          )}
                          {!isExpired && item.status === 'pending' && (
                            <span className="badge badge--warning">
                              {vi
                                ? `Chờ duyệt (${item.approvals.length}/2)`
                                : `Pending (${item.approvals.length}/2)`}
                            </span>
                          )}
                          {!isExpired && item.status === 'approved' && holdFinished && (
                            <span className="badge badge--success">
                              {vi ? 'Sẵn sàng hoàn tất' : 'Ready to complete'}
                            </span>
                          )}
                          {!isExpired && item.status === 'approved' && !holdFinished && (
                            <span className="badge badge--warning">
                              {vi
                                ? `Chờ an toàn (${formatTimeRemaining(item.notBefore, locale)})`
                                : `Hold (${formatTimeRemaining(item.notBefore, locale)})`}
                            </span>
                          )}
                          {item.status === 'completed' && (
                            <span className="badge badge--success">{vi ? 'Đã hoàn tất' : 'Completed'}</span>
                          )}
                          {item.status === 'cancelled' && (
                            <span className="badge">{vi ? 'Đã hủy' : 'Cancelled'}</span>
                          )}
                        </div>

                        <div className="ses-row-pills">
                          <span className="ses-row-pill">
                            <span>{vi ? 'Hồ sơ:' : 'Ref:'}</span>
                            <code className="mono">{item.evidence}</code>
                          </span>
                          <span className="ses-row-pill">
                            <span>
                              {vi ? 'Người mở:' : 'By:'} {item.requestedByEmail ?? item.requestedBy}
                            </span>
                          </span>
                          <span className="ses-row-pill">
                            <IconClock size={12} />
                            <span>
                              {vi ? 'Tạo ' : 'Opened '}
                              {formatDateTime(item.createdAt, locale)}
                            </span>
                          </span>
                        </div>
                      </div>
                    </div>

                    <div className="btn-group">
                      {canApprove && (
                        <button
                          type="button"
                          className="btn btn--primary btn--sm"
                          disabled={flight.pending || alreadyInvolved}
                          title={
                            alreadyInvolved
                              ? vi
                                ? 'Cần một quản trị viên bảo mật khác độc lập phê duyệt.'
                                : 'A different security administrator must approve.'
                              : undefined
                          }
                          onClick={() => void handleApprove(item)}
                        >
                          <IconCheck size={13} />
                          <span>{vi ? 'Phê duyệt' : 'Approve'}</span>
                        </button>
                      )}
                      {canComplete && (
                        <button
                          type="button"
                          className="btn btn--primary btn--sm"
                          disabled={flight.pending || isSelfTarget}
                          onClick={() => setCompleteTarget(item)}
                        >
                          <IconShieldCheck size={13} />
                          <span>{vi ? 'Hoàn tất khôi phục' : 'Complete'}</span>
                        </button>
                      )}
                      {hasPermission('system:super_admin') &&
                        !isExpired &&
                        (item.status === 'pending' || (item.status === 'approved' && !holdFinished)) &&
                        !isSelfTarget && (
                          <button
                            type="button"
                            className="btn btn--secondary btn--sm"
                            disabled={flight.pending}
                            onClick={() => setEmergencyTarget(item)}
                          >
                            <IconAlertTriangle size={13} />
                            <span>{vi ? 'Duyệt khẩn cấp (Super Admin)' : 'Emergency override'}</span>
                          </button>
                        )}
                      {canCancel && (
                        <button
                          type="button"
                          className="btn btn--danger btn--sm"
                          disabled={flight.pending}
                          onClick={() => void handleCancel(item)}
                        >
                          <IconX size={13} />
                          <span>{t('cancel')}</span>
                        </button>
                      )}
                    </div>
                  </div>

                  {/* 4-Step Governance Pipeline Bar */}
                  {item.status !== 'cancelled' && (
                    <div className="adm-recovery-steps" aria-label={vi ? 'Tiến trình phê duyệt' : 'Approval workflow'}>
                      <div className={step1Done ? 'adm-rec-step adm-rec-step--done' : 'adm-rec-step'}>
                        <IconCheck size={12} />
                        <span>1. {vi ? 'Mở hồ sơ' : 'Opened'}</span>
                      </div>
                      <div className={step2Done ? 'adm-rec-step adm-rec-step--done' : 'adm-rec-step'}>
                        <IconCheck size={12} />
                        <span>2. {vi ? `Duyệt (${item.approvals.length}/2)` : `Quorum (${item.approvals.length}/2)`}</span>
                      </div>
                      <div className={step3Done ? 'adm-rec-step adm-rec-step--done' : 'adm-rec-step'}>
                        <IconClock size={12} />
                        <span>3. {vi ? 'Chờ an toàn 24h' : '24h hold'}</span>
                      </div>
                      <div className={step4Done ? 'adm-rec-step adm-rec-step--done' : 'adm-rec-step'}>
                        <IconShieldCheck size={12} />
                        <span>4. {vi ? 'Đặt lại 2FA' : 'Reset 2FA'}</span>
                      </div>
                    </div>
                  )}
                </li>
              )
            })}
          </ul>
        )}

        {nextCursor && (
          <div className="panel-footer">
            <span className="hint">{vi ? 'Vẫn còn yêu cầu khác' : 'More requests available'}</span>
            <button
              type="button"
              className="btn btn--secondary btn--sm"
              disabled={flight.pending}
              onClick={() => void loadRecoveries(nextCursor, true)}
            >
              {vi ? 'Tải thêm' : 'Load more'}
            </button>
          </div>
        )}
      </section>

      <ModalDialog
        open={Boolean(completeTarget)}
        title={vi ? 'Hoàn tất khôi phục tài khoản' : 'Complete account recovery'}
        onClose={() => setCompleteTarget(null)}
        footer={
          <>
            <button
              type="button"
              className="btn btn--secondary btn--sm"
              onClick={() => setCompleteTarget(null)}
            >
              {t('cancel')}
            </button>
            <button
              type="button"
              className="btn btn--danger-solid btn--sm"
              disabled={flight.pending}
              onClick={() => void handleComplete()}
            >
              <IconShieldCheck size={13} />
              <span>{vi ? 'Hoàn tất khôi phục' : 'Complete recovery'}</span>
            </button>
          </>
        }
      >
        <div className="ses-modal-warn">
          <IconAlertTriangle size={16} />
          <span>
            {vi
              ? 'Thao tác này gỡ toàn bộ TOTP, Passkey và mã dự phòng cũ của thành viên, đăng xuất mọi phiên hiện tại và gửi liên kết đặt lại mật khẩu mới.'
              : "This strips the member's TOTP, passkeys, and recovery codes, signs out all devices, and queues a password reset link."}
          </span>
        </div>
        <p className="page-desc">
          {vi
            ? 'Thành viên sẽ bắt buộc thiết lập lại ứng dụng xác thực hai lớp ở lần đăng nhập kế tiếp.'
            : 'The member will be forced to enroll a fresh authenticator app upon their next sign-in.'}
        </p>
      </ModalDialog>

      <ModalDialog
        open={Boolean(emergencyTarget)}
        title={vi ? 'Phê duyệt khẩn cấp khôi phục 2FA (Super Admin)' : 'Emergency 2FA recovery override'}
        onClose={() => setEmergencyTarget(null)}
        footer={
          <>
            <button
              type="button"
              className="btn btn--secondary btn--sm"
              onClick={() => setEmergencyTarget(null)}
            >
              {t('cancel')}
            </button>
            <button
              type="button"
              className="btn btn--danger-solid btn--sm"
              disabled={flight.pending}
              onClick={() => void handleEmergencyComplete()}
            >
              <IconShieldCheck size={13} />
              <span>{vi ? 'Thực thi khẩn cấp ngay' : 'Execute emergency recovery'}</span>
            </button>
          </>
        }
      >
        <div className="ses-modal-warn">
          <IconAlertTriangle size={16} />
          <span>
            {vi
              ? `Bỏ qua thời gian chờ 24h và hoàn tất khôi phục ngay cho "${emergencyTarget?.userEmail ?? emergencyTarget?.userId ?? ''}". Toàn bộ 2FA và phiên cũ sẽ bị ngắt ngay lập tức và ghi vào Audit Log.`
              : `Bypass the 24h hold and complete recovery immediately for "${emergencyTarget?.userEmail ?? emergencyTarget?.userId ?? ''}". All existing factors and sessions will be revoked and audit-logged.`}
          </span>
        </div>
      </ModalDialog>
    </>
  )
}
