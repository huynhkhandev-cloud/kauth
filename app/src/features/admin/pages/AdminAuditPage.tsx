import { useCallback, useEffect, useState, type FormEvent } from 'react'
import { errorSummary, isPasswordStepUpError, isStepUpError } from '@/platform/http/api-error.ts'
import { useI18n } from '@/platform/i18n/i18n-context.ts'
import { Alert } from '@/shared/ui/Alert.tsx'
import {
  IconActivity,
  IconClock,
  IconDownload,
  IconKeyRound,
  IconMail,
  IconRefreshCw,
  IconSearch,
  IconShieldCheck,
  IconUser,
  IconX,
} from '@/shared/ui/Icons.tsx'
import { StepUpNotice } from '@/shared/ui/StepUpNotice.tsx'
import {
  formatAuditAction,
  formatAuditMetadata,
  formatDurationSeconds,
  formatUtcTimestamp,
} from '@/shared/utils/format.ts'
import { validateAuditFilters } from '@/shared/utils/validation.ts'
import {
  auditExportDownloadUrl,
  getSystemHealth,
  listAuditEvents,
  type AuditEventItem,
  type AuditFilter,
  type SystemHealthDiagnostics,
} from '../api/admin.api.ts'

export function AdminAuditPage() {
  const { locale } = useI18n()
  const vi = locale === 'vi'
  const [items, setItems] = useState<AuditEventItem[]>([])
  const [nextCursor, setNextCursor] = useState<string | null>(null)
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState<{ message: string; requestId?: string } | null>(null)
  const [stepUpState, setStepUpState] = useState<{ requirePassword: boolean } | null>(null)

  const [health, setHealth] = useState<SystemHealthDiagnostics | null>(null)
  const [healthLoading, setHealthLoading] = useState(true)
  const [healthError, setHealthError] = useState<string | null>(null)

  const [actionFilter, setActionFilter] = useState('')
  const [actorFilter, setActorFilter] = useState('')
  const [fromFilter, setFromFilter] = useState('')
  const [toFilter, setToFilter] = useState('')
  const [applied, setApplied] = useState<AuditFilter>({ limit: 25 })

  const loadHealth = useCallback(
    async (signal?: AbortSignal) => {
      setHealthLoading(true)
      setHealthError(null)
      try {
        setHealth(await getSystemHealth(signal))
      } catch (err) {
        if (!signal?.aborted) {
          if (isStepUpError(err)) {
            setStepUpState({ requirePassword: isPasswordStepUpError(err) })
          } else {
            setHealthError(errorSummary(err, locale).message)
          }
        }
      } finally {
        if (!signal?.aborted) setHealthLoading(false)
      }
    },
    [locale],
  )

  const loadAudit = useCallback(
    async (filter: AuditFilter, append = false, signal?: AbortSignal) => {
      if (!append) setLoading(true)
      setError(null)
      try {
        const page = await listAuditEvents(filter, signal)
        setItems((prev) => (append ? [...prev, ...page.items] : page.items))
        setNextCursor(page.nextCursor)
      } catch (err) {
        if (!signal?.aborted) {
          if (isStepUpError(err)) {
            setStepUpState({ requirePassword: isPasswordStepUpError(err) })
          } else {
            setError(errorSummary(err, locale))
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
    void loadHealth(controller.signal)
    return () => controller.abort()
  }, [loadHealth])

  useEffect(() => {
    const controller = new AbortController()
    void loadAudit(applied, false, controller.signal)
    return () => controller.abort()
  }, [applied, loadAudit])

  const handleApplyFilters = (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault()
    const next: AuditFilter = {
      limit: 25,
      action: actionFilter.trim() || undefined,
      actor: actorFilter.trim() || undefined,
      from: fromFilter.trim() || undefined,
      to: toFilter.trim() || undefined,
    }
    const validation = validateAuditFilters(next, locale)
    if (validation) {
      setError({ message: validation })
      return
    }
    setError(null)
    setApplied(next)
  }

  const handleResetFilters = () => {
    setActionFilter('')
    setActorFilter('')
    setFromFilter('')
    setToFilter('')
    setError(null)
    setApplied({ limit: 25 })
  }

  const hasFilters = Boolean(applied.action || applied.actor || applied.from || applied.to)
  const isHealthy = Boolean(health?.databaseConnected && health?.providerInitialized)

  return (
    <>
      <section className="ov-hero" aria-label={vi ? 'Nhật ký kiểm toán & vận hành' : 'Audit log & diagnostics'}>
        <div className="ov-hero-identity">
          <div className="ov-hero-avatar-wrap">
            <span className="ov-hero-avatar" aria-hidden="true">
              <IconActivity size={24} />
            </span>
            {isHealthy && <span className="ov-hero-presence" aria-hidden="true" />}
          </div>
          <div className="ov-hero-copy">
            <span className="ov-hero-eyebrow">
              {vi ? 'Giám sát tuân thủ & Chẩn đoán vận hành' : 'Compliance trail & live diagnostics'}
            </span>
            <h1 className="ov-hero-title">{vi ? 'Nhật ký kiểm toán' : 'Audit log & system health'}</h1>
            <div className="ov-hero-meta">
              <span className={isHealthy ? 'badge badge--success' : 'badge badge--warning'}>
                <IconShieldCheck size={12} />
                <span>
                  {healthLoading
                    ? vi
                      ? 'Đang kiểm tra...'
                      : 'Checking...'
                    : isHealthy
                      ? vi
                        ? 'Hệ thống ổn định'
                        : 'Service healthy'
                      : vi
                        ? 'Cần kiểm tra'
                        : 'Attention needed'}
                </span>
              </span>
              {health && (
                <span className="ov-meta-pill mono">
                  <IconKeyRound size={12} />
                  <span>KID: {health.activeSigningKid}</span>
                </span>
              )}
            </div>
          </div>
        </div>

        <div className="ov-hero-actions">
          <button
            type="button"
            className="btn btn--secondary btn--sm"
            disabled={healthLoading || loading}
            onClick={() => {
              void loadHealth()
              void loadAudit(applied, false)
            }}
          >
            <IconRefreshCw size={14} />
            <span>{vi ? 'Làm mới' : 'Refresh'}</span>
          </button>
          <a className="btn btn--primary btn--sm" href={auditExportDownloadUrl(applied)}>
            <IconDownload size={14} />
            <span>{vi ? 'Xuất JSON' : 'Export JSON'}</span>
          </a>
        </div>
      </section>

      {stepUpState && (
        <StepUpNotice destination="internal" requirePassword={stepUpState.requirePassword} />
      )}
      {healthError && <Alert tone="warning" message={healthError} />}

      {/* 4 Live System Health KPI Cards */}
      <section className="ov-kpi-grid" aria-label={vi ? 'Tình trạng hạ tầng' : 'System diagnostics'}>
        <article className="ov-kpi-card">
          <div className="ov-kpi-top">
            <span className="ov-kpi-icon-box">
              <IconShieldCheck size={17} />
            </span>
            <span className={isHealthy ? 'badge badge--success' : 'badge badge--danger'}>
              {healthLoading ? '—' : isHealthy ? (vi ? 'Ổn định' : 'Healthy') : vi ? 'Cảnh báo' : 'Degraded'}
            </span>
          </div>
          <div className="ov-kpi-body">
            <span className="ov-kpi-label">{vi ? 'Dịch vụ OIDC & DB' : 'OIDC & Database'}</span>
            <span className="ov-kpi-value ov-kpi-value--text">
              {healthLoading
                ? '—'
                : isHealthy
                  ? vi
                    ? 'Đang hoạt động'
                    : 'Operational'
                  : vi
                    ? 'Cần kiểm tra'
                    : 'Attention'}
            </span>
          </div>
          <div className="ov-kpi-foot">
            <span className="ov-kpi-foot-copy">
              {health
                ? `DB: ${health.databaseConnected ? 'OK' : 'ERR'} · OIDC: ${health.providerInitialized ? 'OK' : 'ERR'}`
                : '—'}
            </span>
          </div>
        </article>

        <article className="ov-kpi-card">
          <div className="ov-kpi-top">
            <span className="ov-kpi-icon-box">
              <IconMail size={17} />
            </span>
            <span className={health && health.mail.dead > 0 ? 'badge badge--danger' : 'badge'}>
              {health ? `${health.mail.dead} ${vi ? 'lỗi' : 'dead'}` : '—'}
            </span>
          </div>
          <div className="ov-kpi-body">
            <span className="ov-kpi-label">{vi ? 'Hàng đợi gửi thư' : 'Mail outbox'}</span>
            <span className="ov-kpi-value">{health ? health.mail.pending : '—'}</span>
          </div>
          <div className="ov-kpi-foot">
            <span className="ov-kpi-foot-copy">
              {health
                ? vi
                  ? `${health.mail.awaitingRetry} chờ thử lại · ${health.mail.expiredLeases} hết lease`
                  : `${health.mail.awaitingRetry} retrying · ${health.mail.expiredLeases} stale leases`
                : '—'}
            </span>
          </div>
        </article>

        <article className="ov-kpi-card">
          <div className="ov-kpi-top">
            <span className="ov-kpi-icon-box">
              <IconClock size={17} />
            </span>
            <span
              className={
                health && health.grantRevocationAudit.pending === 0
                  ? 'badge badge--success'
                  : 'badge badge--warning'
              }
            >
              {health
                ? health.grantRevocationAudit.pending === 0
                  ? vi
                    ? 'Đồng bộ'
                    : 'Synced'
                  : vi
                    ? 'Đang chờ'
                    : 'Queued'
                : '—'}
            </span>
          </div>
          <div className="ov-kpi-body">
            <span className="ov-kpi-label">{vi ? 'Nhật ký thu hồi Grant' : 'Revocation outbox'}</span>
            <span className="ov-kpi-value">
              {health ? health.grantRevocationAudit.pending : '—'}
            </span>
          </div>
          <div className="ov-kpi-foot">
            <span className="ov-kpi-foot-copy">
              {health
                ? health.grantRevocationAudit.pending === 0
                  ? vi
                    ? 'Không có sự kiện tồn đọng'
                    : 'No backlog pending'
                  : formatDurationSeconds(health.grantRevocationAudit.oldestAgeSeconds, locale)
                : '—'}
            </span>
          </div>
        </article>

        <article className="ov-kpi-card">
          <div className="ov-kpi-top">
            <span className="ov-kpi-icon-box">
              <IconKeyRound size={17} />
            </span>
            <span className="badge mono">
              {health ? `${health.signingKeyIds.length} JWKS` : '—'}
            </span>
          </div>
          <div className="ov-kpi-body">
            <span className="ov-kpi-label">{vi ? 'Khóa ký JWT chính' : 'Active signing key'}</span>
            <span className="ov-kpi-value ov-kpi-value--text mono">
              {health ? health.activeSigningKid : '—'}
            </span>
          </div>
          <div className="ov-kpi-foot">
            <span className="ov-kpi-foot-copy">
              {health
                ? vi
                  ? `${health.signingKeyIds.length} khóa công khai đang công bố`
                  : `${health.signingKeyIds.length} published public key(s)`
                : '—'}
            </span>
          </div>
        </article>
      </section>

      {error && <Alert tone="danger" message={error.message} requestId={error.requestId} />}

      <section className="panel ov-card ov-card--full">
        <form className="adm-audit-filters" onSubmit={handleApplyFilters}>
          <div className="field-box ap-search-box">
            <span className="field-box-icon">
              <IconSearch size={14} />
            </span>
            <input
              className="field-box-input"
              type="text"
              placeholder={vi ? 'Mã sự kiện (VD: client.user_revoked)' : 'Action (e.g. client.user_revoked)'}
              aria-label={vi ? 'Lọc theo sự kiện' : 'Filter by event'}
              value={actionFilter}
              onChange={(event) => setActionFilter(event.target.value)}
            />
          </div>

          <div className="field-box ap-search-box">
            <span className="field-box-icon">
              <IconUser size={14} />
            </span>
            <input
              className="field-box-input mono"
              type="text"
              placeholder={vi ? 'Actor ID (UUID)' : 'Actor ID (UUID)'}
              aria-label={vi ? 'Lọc theo người thực hiện' : 'Filter by actor'}
              value={actorFilter}
              onChange={(event) => setActorFilter(event.target.value)}
            />
          </div>

          <div className="field-box ap-search-box">
            <span className="field-box-icon">
              <IconClock size={14} />
            </span>
            <input
              className="field-box-input mono"
              type="text"
              placeholder={vi ? 'Từ UTC (2026-11-23T00:00:00Z)' : 'From UTC (2026-11-23T00:00:00Z)'}
              aria-label={vi ? 'Từ thời điểm UTC' : 'From UTC timestamp'}
              value={fromFilter}
              onChange={(event) => setFromFilter(event.target.value)}
            />
          </div>

          <div className="field-box ap-search-box">
            <span className="field-box-icon">
              <IconClock size={14} />
            </span>
            <input
              className="field-box-input mono"
              type="text"
              placeholder={vi ? 'Đến UTC (2026-11-23T23:59:59Z)' : 'To UTC (2026-11-23T23:59:59Z)'}
              aria-label={vi ? 'Đến thời điểm UTC' : 'To UTC timestamp'}
              value={toFilter}
              onChange={(event) => setToFilter(event.target.value)}
            />
          </div>

          <div className="btn-group">
            <button type="submit" className="btn btn--primary btn--sm" disabled={loading}>
              {vi ? 'Lọc' : 'Filter'}
            </button>
            {hasFilters && (
              <button
                type="button"
                className="btn btn--secondary btn--sm"
                disabled={loading}
                onClick={handleResetFilters}
              >
                <IconX size={13} />
                <span>{vi ? 'Xóa lọc' : 'Reset'}</span>
              </button>
            )}
          </div>
        </form>

        {loading ? (
          <div className="loading-screen">
            {vi ? 'Đang tải nhật ký kiểm toán...' : 'Loading audit events...'}
          </div>
        ) : items.length === 0 ? (
          <div className="ov-empty">
            <span className="ov-empty-emblem" aria-hidden="true">
              <IconActivity size={22} />
            </span>
            <h3 className="ov-empty-title">
              {vi ? 'Không có sự kiện nào khớp bộ lọc' : 'No audit events found'}
            </h3>
            <p className="ov-empty-desc">
              {vi
                ? 'Thử mở rộng khoảng thời gian UTC hoặc xóa điều kiện lọc hiện tại.'
                : 'Try broadening the UTC time range or clearing active filters.'}
            </p>
          </div>
        ) : (
          <div className="table-wrap">
            <table className="table">
              <thead>
                <tr>
                  <th>{vi ? 'Thời gian (UTC)' : 'Time (UTC)'}</th>
                  <th>{vi ? 'Sự kiện' : 'Event'}</th>
                  <th>{vi ? 'Kết quả' : 'Outcome'}</th>
                  <th>{vi ? 'Người thực hiện' : 'Actor'}</th>
                  <th>{vi ? 'Đối tượng' : 'Target'}</th>
                </tr>
              </thead>
              <tbody>
                {items.map((item) => {
                  const metaChips = formatAuditMetadata(item.metadata, locale)
                  const utc = formatUtcTimestamp(item.at)
                  const [utcDate, utcTime] = utc.split(' ')
                  return (
                    <tr key={item.eventId}>
                      <td className="dt-num">
                        <div className="dt-time">
                          <span className="dt-time-main mono">{utcDate}</span>
                          <span className="dt-time-sub mono">{utcTime ? `${utcTime} UTC` : ''}</span>
                        </div>
                      </td>
                      <td>
                        <div className="dt-entity-copy">
                          <span className="dt-entity-name">{formatAuditAction(item.action, locale)}</span>
                          <span className="dt-entity-sub mono">{item.action}</span>
                          {metaChips.length > 0 && (
                            <div className="dt-chips mt-6" title={metaChips.join(' · ')}>
                              <span className="dt-pill dt-pill--muted">{metaChips[0]}</span>
                              {metaChips.length > 1 && (
                                <span className="dt-pill dt-pill--muted">+{metaChips.length - 1}</span>
                              )}
                            </div>
                          )}
                        </div>
                      </td>
                      <td className="dt-nowrap">
                        <span className="dt-status">
                          <span
                            className={
                              item.outcome === 'success'
                                ? 'dt-dot dt-dot--success'
                                : 'dt-dot dt-dot--danger'
                            }
                            aria-hidden="true"
                          />
                          <span>
                            {item.outcome === 'success'
                              ? vi
                                ? 'Thành công'
                                : 'Success'
                              : vi
                                ? 'Thất bại'
                                : 'Failure'}
                          </span>
                        </span>
                      </td>
                      <td>
                        <span className="dt-truncate dt-truncate--sm mono" title={item.actor}>
                          {item.actor}
                        </span>
                      </td>
                      <td>
                        <span className="dt-truncate dt-truncate--sm mono" title={item.target || ''}>
                          {item.target || '—'}
                        </span>
                      </td>
                    </tr>
                  )
                })}
              </tbody>
            </table>
          </div>
        )}

        {nextCursor && (
          <div className="panel-footer">
            <span className="hint">{vi ? 'Vẫn còn sự kiện cũ hơn' : 'Older events available'}</span>
            <button
              type="button"
              className="btn btn--secondary btn--sm"
              disabled={loading}
              onClick={() => void loadAudit({ ...applied, cursor: nextCursor }, true)}
            >
              {vi ? 'Tải thêm' : 'Load more'}
            </button>
          </div>
        )}
      </section>
    </>
  )
}
