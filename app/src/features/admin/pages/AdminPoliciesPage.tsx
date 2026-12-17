import { useCallback, useEffect, useState } from 'react'
import { errorSummary, isPasswordStepUpError, isStepUpError } from '@/platform/http/api-error.ts'
import type { Role } from '@/platform/http/types.ts'
import { useI18n } from '@/platform/i18n/i18n-context.ts'
import { Alert } from '@/shared/ui/Alert.tsx'
import {
  IconCheck,
  IconClock,
  IconCopy,
  IconGlobe,
  IconKeyRound,
  IconLock,
  IconRefreshCw,
  IconShieldCheck,
  IconSliders,
  IconUsers,
} from '@/shared/ui/Icons.tsx'
import { StepUpNotice } from '@/shared/ui/StepUpNotice.tsx'
import { formatDurationSeconds, formatRole } from '@/shared/utils/format.ts'
import { getAdminPolicies, type AdminPoliciesData } from '../api/admin.api.ts'

function describeRole(role: Role, vi: boolean): string {
  if (role === 'finance_reviewer') return vi ? 'Xem hồ sơ thanh toán và rà soát yêu cầu rút tiền.' : 'Review payment cases and withdrawal requests.'
  if (role === 'finance_approver') return vi ? 'Rà soát hồ sơ và duyệt yêu cầu hoàn tiền hoặc rút tiền.' : 'Review cases and approve refunds and withdrawals.'
  if (role === 'finance_operator') return vi ? 'Thực hiện lệnh chi và đối soát giao dịch ngân hàng.' : 'Process payouts and reconcile bank movements.'
  if (role === 'marketing_admin') return vi ? 'Quản lý danh mục, mã giảm giá và banner.' : 'Manage the catalog, coupons and banners.'
  if (role === 'settings_admin') return vi ? 'Sửa, xác minh và công bố cấu hình chung.' : 'Edit, verify and publish general settings.'
  if (role === 'super_admin') {
    return vi
      ? 'Toàn quyền tối cao tuyệt đối: quản trị mọi vai trò (kể cả super_admin), điều khiển Telegram Super Admin Bot, phê duyệt khẩn cấp 2FA và toàn quyền IAM/OIDC/MCP.'
      : 'Unrestricted top-level governance: manage all roles (including super_admin), operate the Telegram Super Admin Bot, emergency 2FA recovery override, and full IAM/OIDC/MCP control.'
  }
  if (role === 'security_admin') {
    return vi
      ? 'Toàn quyền quản trị danh bạ, lời mời, vai trò, ứng dụng OIDC, phê duyệt khôi phục 2FA và nhật ký kiểm toán.'
      : 'Full administrative control over directory users, invitations, roles, OIDC clients, 2FA recovery approvals, and audit logs.'
  }
  if (role === 'client_admin') {
    return vi
      ? 'Đăng ký, cấu hình và xoay khóa bí mật cho các ứng dụng OIDC nội bộ trong tổ chức.'
      : 'Register, configure, and rotate credentials for organization OIDC client applications.'
  }
  if (role === 'support') {
    return vi
      ? 'Tra cứu danh bạ thành viên, kiểm tra phiên và khởi tạo yêu cầu khôi phục 2FA cho nhân sự.'
      : 'Inspect user directory, active sessions, and open manual 2FA recovery requests.'
  }
  return vi
    ? 'Quyền mặc định cho mọi tài khoản: quản lý hồ sơ, ứng dụng cá nhân, mật khẩu, 2FA và phiên của riêng mình.'
    : 'Default base role for all members: manage own profile, personal applications, password, 2FA, and sessions.'
}

export function AdminPoliciesPage() {
  const { locale, t } = useI18n()
  const vi = locale === 'vi'

  const [data, setData] = useState<AdminPoliciesData | null>(null)
  const [loading, setLoading] = useState(true)
  const [copiedKey, setCopiedKey] = useState<string | null>(null)
  const [stepUpState, setStepUpState] = useState<{ requirePassword: boolean } | null>(null)
  const [error, setError] = useState<{ message: string; requestId?: string } | null>(null)

  const loadPolicies = useCallback(
    async (signal?: AbortSignal) => {
      setLoading(true)
      setError(null)
      setStepUpState(null)
      try {
        setData(await getAdminPolicies(signal))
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
    void loadPolicies(controller.signal)
    return () => controller.abort()
  }, [loadPolicies])

  const handleCopy = async (key: string, value: string) => {
    try {
      await navigator.clipboard.writeText(value)
      setCopiedKey(key)
      window.setTimeout(() => {
        setCopiedKey((prev) => (prev === key ? null : prev))
      }, 2000)
    } catch {
      setCopiedKey(null)
    }
  }

  return (
    <>
      <section className="ov-hero" aria-label={vi ? 'Chính sách bảo mật & hệ thống OIDC' : 'Security policies & OIDC'}>
        <div className="ov-hero-identity">
          <div className="ov-hero-avatar-wrap">
            <span className="ov-hero-avatar" aria-hidden="true">
              <IconSliders size={24} />
            </span>
          </div>
          <div className="ov-hero-copy">
            <span className="ov-hero-eyebrow">
              {vi ? 'Cấu hình thực thi & Ma trận phân quyền' : 'Runtime governance & RBAC matrix'}
            </span>
            <h1 className="ov-hero-title">
              {vi ? 'Chính sách bảo mật & Hệ thống OIDC' : 'Security policies & OIDC protocol'}
            </h1>
            <div className="ov-hero-meta">
              <span className="badge badge--success">
                <IconShieldCheck size={12} />
                <span>{vi ? 'Áp dụng chặt ở tầng máy chủ' : 'Server-enforced policy'}</span>
              </span>
              {data && (
                <span className="ov-meta-pill mono">
                  <IconKeyRound size={12} />
                  <span>KID: {data.signing.activeSigningKid}</span>
                </span>
              )}
            </div>
          </div>
        </div>

        <div className="ov-hero-actions">
          <button
            type="button"
            className="btn btn--secondary btn--sm"
            disabled={loading}
            onClick={() => void loadPolicies()}
          >
            <IconRefreshCw size={14} />
            <span>{vi ? 'Làm mới' : 'Refresh'}</span>
          </button>
        </div>
      </section>

      {stepUpState && (
        <StepUpNotice destination="internal" requirePassword={stepUpState.requirePassword} />
      )}
      {error && <Alert tone="danger" message={error.message} requestId={error.requestId} />}

      {loading ? (
        <div className="panel">
          <div className="loading-screen">
            {vi ? 'Đang tải cấu hình chính sách hệ thống...' : 'Loading system policies...'}
          </div>
        </div>
      ) : (
        data && (
          <>
            {/* 1. Authentication & Security Policies */}
            <section className="panel ov-card ov-card--full mb-20">
              <div className="panel-header">
                <div className="ov-card-head">
                  <span className="ov-card-icon">
                    <IconLock size={16} />
                  </span>
                  <div>
                    <h2 className="panel-title">
                      {vi ? 'Chính sách xác thực & mật khẩu' : 'Authentication & credential policies'}
                    </h2>
                    <p className="panel-subtitle">
                      {vi
                        ? 'Các quy tắc bảo mật đang thực thi trực tiếp cho mọi lượt đăng nhập và thao tác nhạy cảm.'
                        : 'Active enforcement rules applied to sign-in, credentials, MFA, and recovery workflows.'}
                    </p>
                  </div>
                </div>
              </div>
              <div className="panel-body">
                <div className="adm-policy-grid">
                  <div className="adm-policy-tile">
                    <span className="adm-policy-key">{vi ? 'Chế độ đăng ký' : 'Registration mode'}</span>
                    <span className="adm-policy-val">
                      {data.authentication.registrationMode === 'invite_only'
                        ? vi
                          ? 'Chỉ qua lời mời'
                          : 'Invite only'
                        : data.authentication.registrationMode}
                    </span>
                    <span className="adm-policy-note">
                      {vi ? 'Ngăn tự đăng ký ngoài tổ chức' : 'Prevents unauthorized public sign-ups'}
                    </span>
                  </div>

                  <div className="adm-policy-tile">
                    <span className="adm-policy-key">{vi ? 'Độ dài mật khẩu (Argon2id)' : 'Password policy (Argon2id)'}</span>
                    <span className="adm-policy-val">
                      {data.authentication.passwordMinLength}–{data.authentication.passwordMaxLength}{' '}
                      {vi ? 'ký tự' : 'chars'}
                    </span>
                    <span className="adm-policy-note">
                      {vi ? 'Kiểm tra danh sách mật khẩu lộ lọt' : 'Checked against compromised blocklist'}
                    </span>
                  </div>

                  <div className="adm-policy-tile">
                    <span className="adm-policy-key">{vi ? 'Liên kết Google (Federation)' : 'Google federation'}</span>
                    <span className="adm-policy-val">
                      {data.authentication.googleEnabled
                        ? vi
                          ? 'Đang bật'
                          : 'Enabled'
                        : vi
                          ? 'Đang tắt'
                          : 'Disabled'}
                    </span>
                    <span className="adm-policy-note">
                      {data.authentication.googleAllowSignup
                        ? vi
                          ? 'Cho phép tạo mới qua Google'
                          : 'Google auto-registration enabled'
                        : vi
                          ? 'Chỉ đăng nhập tài khoản đã liên kết'
                          : 'Requires explicit account link'}
                    </span>
                  </div>

                  <div className="adm-policy-tile">
                    <span className="adm-policy-key">{vi ? 'Passkeys & Khóa WebAuthn' : 'Passkeys & WebAuthn'}</span>
                    <span className="adm-policy-val">
                      {data.authentication.webauthnEnabled
                        ? vi
                          ? 'Đang bật'
                          : 'Enabled'
                        : vi
                          ? 'Đang tắt'
                          : 'Disabled'}
                    </span>
                    <span className="adm-policy-note">
                      {vi ? 'Tối đa 10 khóa bảo mật mỗi tài khoản' : 'Up to 10 hardware/platform keys per user'}
                    </span>
                  </div>

                  <div className="adm-policy-tile">
                    <span className="adm-policy-key">{vi ? 'Cửa sổ xác minh lại (Step-up)' : 'Fresh step-up window'}</span>
                    <span className="adm-policy-val">
                      {formatDurationSeconds(data.authentication.stepUpMaxAgeSeconds, locale)}
                    </span>
                    <span className="adm-policy-note">
                      {vi ? 'Áp dụng cho đổi quyền, mật khẩu & khóa' : 'Enforced for sensitive admin & credential writes'}
                    </span>
                  </div>

                  <div className="adm-policy-tile">
                    <span className="adm-policy-key">{vi ? 'Quy trình khôi phục 2FA' : '2FA recovery governance'}</span>
                    <span className="adm-policy-val">
                      {vi
                        ? `${data.authentication.recoveryApprovalsRequired} quản trị · ${data.authentication.recoveryHoldHours}h chờ`
                        : `${data.authentication.recoveryApprovalsRequired} admins · ${data.authentication.recoveryHoldHours}h hold`}
                    </span>
                    <span className="adm-policy-note">
                      {vi ? 'Phê duyệt độc lập + độ trễ an toàn' : 'Dual independent review + mandatory delay'}
                    </span>
                  </div>
                </div>
              </div>
            </section>

            {/* 2. Token & Session Lifetimes */}
            <section className="panel ov-card ov-card--full mb-20">
              <div className="panel-header">
                <div className="ov-card-head">
                  <span className="ov-card-icon">
                    <IconClock size={16} />
                  </span>
                  <div>
                    <h2 className="panel-title">
                      {vi ? 'Vòng đời Token, Phiên & Lưu trữ' : 'Token, session & retention lifetimes'}
                    </h2>
                    <p className="panel-subtitle">
                      {vi
                        ? 'Thông số TTL trực tiếp của OIDC Provider, phiên quản trị và chu kỳ lưu trữ nhật ký.'
                        : 'Live server TTL configuration for OIDC tokens, portal sessions, and compliance retention.'}
                    </p>
                  </div>
                </div>
              </div>
              <div className="panel-body">
                <div className="adm-policy-grid">
                  <div className="adm-policy-tile">
                    <span className="adm-policy-key">Access Token / ID Token</span>
                    <span className="adm-policy-val">
                      {formatDurationSeconds(data.lifetimes.accessTokenTtlSeconds, locale)} /{' '}
                      {formatDurationSeconds(data.lifetimes.idTokenTtlSeconds, locale)}
                    </span>
                    <span className="adm-policy-note">
                      Auth code: {formatDurationSeconds(data.lifetimes.codeTtlSeconds, locale)}
                    </span>
                  </div>

                  <div className="adm-policy-tile">
                    <span className="adm-policy-key">Refresh Token (Idle / Max)</span>
                    <span className="adm-policy-val">
                      {formatDurationSeconds(data.lifetimes.refreshIdleSeconds, locale)} /{' '}
                      {formatDurationSeconds(data.lifetimes.refreshAbsoluteSeconds, locale)}
                    </span>
                    <span className="adm-policy-note">
                      {vi ? 'Tự động xoay vòng & phát hiện dùng lại' : 'Rotating with replay detection'}
                    </span>
                  </div>

                  <div className="adm-policy-tile">
                    <span className="adm-policy-key">{vi ? 'Phiên thành viên (Nhàn / Tối đa)' : 'User session (Idle / Max)'}</span>
                    <span className="adm-policy-val">
                      {formatDurationSeconds(data.lifetimes.sessionIdleSeconds, locale)} /{' '}
                      {formatDurationSeconds(data.lifetimes.sessionAbsoluteSeconds, locale)}
                    </span>
                    <span className="adm-policy-note">
                      {vi ? 'Gắn khóa phiên trình duyệt' : 'Bound to browser cookie binding'}
                    </span>
                  </div>

                  <div className="adm-policy-tile">
                    <span className="adm-policy-key">{vi ? 'Phiên quản trị (Nhàn / Tối đa)' : 'Admin session (Idle / Max)'}</span>
                    <span className="adm-policy-val">
                      {formatDurationSeconds(data.lifetimes.adminIdleSeconds, locale)} /{' '}
                      {formatDurationSeconds(data.lifetimes.adminAbsoluteSeconds, locale)}
                    </span>
                    <span className="adm-policy-note">
                      {vi ? 'Thắt chặt thời hạn cho vai trò đặc quyền' : 'Tighter expiry window for privileged roles'}
                    </span>
                  </div>

                  <div className="adm-policy-tile">
                    <span className="adm-policy-key">{vi ? 'Lưu trữ nhật ký kiểm toán' : 'Audit log retention'}</span>
                    <span className="adm-policy-val">
                      {data.lifetimes.auditRetentionDays} {vi ? 'ngày' : 'days'}
                    </span>
                    <span className="adm-policy-note">
                      {vi ? 'Hàng đợi thư lưu ' : 'Mail outbox kept '}
                      {data.lifetimes.mailRetentionDays} {vi ? 'ngày' : 'days'}
                    </span>
                  </div>

                  <div className="adm-policy-tile">
                    <span className="adm-policy-key">{vi ? 'Phiên tương tác đăng nhập' : 'Login interaction TTL'}</span>
                    <span className="adm-policy-val">
                      {formatDurationSeconds(data.lifetimes.interactionTtlSeconds, locale)}
                    </span>
                    <span className="adm-policy-note">
                      {vi ? 'Thời gian tối đa hoàn tất luồng OIDC' : 'Max time to complete an OIDC flow'}
                    </span>
                  </div>
                </div>
              </div>
            </section>

            {/* 3. RBAC Role-Permission Matrix */}
            <section className="panel ov-card ov-card--full mb-20">
              <div className="panel-header">
                <div className="ov-card-head">
                  <span className="ov-card-icon">
                    <IconUsers size={16} />
                  </span>
                  <div>
                    <h2 className="panel-title">
                      {vi ? 'Ma trận phân quyền RBAC' : 'Role-based access control (RBAC) matrix'}
                    </h2>
                    <p className="panel-subtitle">
                      {vi
                        ? 'Quyền được cấp cho từng vai trò toàn cục.'
                        : 'Permissions granted to each global role.'}
                    </p>
                  </div>
                </div>
              </div>
              <div className="panel-body">
                <div className="adm-role-grid">
                  {data.roles.map((entry) => (
                    <article key={entry.role} className="adm-role-card">
                      <div className="adm-role-head">
                        <div>
                          <div className="row-title">
                            <span>{formatRole(entry.role, locale)}</span>
                            <span className="badge mono">{entry.role}</span>
                          </div>
                          <p className="row-meta">{describeRole(entry.role, vi)}</p>
                        </div>
                        {entry.memberCount !== null && (
                          <span className="badge badge--success mono">
                            {entry.memberCount} {vi ? 'thành viên' : 'users'}
                          </span>
                        )}
                      </div>
                      <div className="adm-perm-chips">
                        {entry.permissions.map((perm) => (
                          <span key={perm} className="adm-perm-chip">
                            {perm}
                          </span>
                        ))}
                      </div>
                    </article>
                  ))}
                </div>
              </div>
            </section>

            {/* 4. OIDC Protocol Endpoints & JWKS Keyring */}
            <div className="db-grid-2">
              <section className="panel ov-card">
                <div className="panel-header">
                  <div className="ov-card-head">
                    <span className="ov-card-icon">
                      <IconGlobe size={16} />
                    </span>
                    <div>
                      <h2 className="panel-title">
                        {vi ? 'Điểm cuối OIDC Discovery' : 'OIDC discovery & endpoints'}
                      </h2>
                      <p className="panel-subtitle">
                        {vi
                          ? 'Sao chép nhanh URL chuẩn OpenID Connect 1.0 để tích hợp ứng dụng.'
                          : 'Standard OpenID Connect 1.0 endpoints published by this issuer.'}
                      </p>
                    </div>
                  </div>
                </div>
                <div className="panel-body">
                  <div className="adm-kv-list">
                    {[
                      { key: 'issuer', label: 'Issuer', val: data.oidc.issuer },
                      { key: 'discovery', label: 'Discovery', val: data.oidc.discoveryUrl },
                      { key: 'jwks', label: 'JWKS URI', val: data.oidc.jwksUrl },
                      { key: 'auth', label: 'Authorization', val: data.oidc.authorizationEndpoint },
                      { key: 'token', label: 'Token', val: data.oidc.tokenEndpoint },
                      { key: 'userinfo', label: 'UserInfo', val: data.oidc.userinfoEndpoint },
                      { key: 'revocation', label: 'Revocation', val: data.oidc.revocationEndpoint },
                      { key: 'logout', label: 'End Session', val: data.oidc.endSessionEndpoint },
                    ].map((row) => (
                      <div key={row.key} className="adm-kv-row">
                        <span className="adm-kv-label">{row.label}</span>
                        <div className="adm-kv-right">
                          <code className="adm-kv-code">{row.val}</code>
                          <button
                            type="button"
                            className="ov-copy-mini"
                            onClick={() => void handleCopy(row.key, row.val)}
                          >
                            {copiedKey === row.key ? <IconCheck size={11} /> : <IconCopy size={11} />}
                            <span>{copiedKey === row.key ? t('copied') : t('copy')}</span>
                          </button>
                        </div>
                      </div>
                    ))}
                  </div>
                </div>
              </section>

              <section className="panel ov-card">
                <div className="panel-header">
                  <div className="ov-card-head">
                    <span className="ov-card-icon">
                      <IconKeyRound size={16} />
                    </span>
                    <div>
                      <h2 className="panel-title">
                        {vi ? 'Khóa ký JWT & Xoay vòng JWKS' : 'JWT signing keyring & JWKS'}
                      </h2>
                      <p className="panel-subtitle">
                        {vi
                          ? 'Các khóa công khai đang công bố để ứng dụng xác thực chữ ký ID/Access Token.'
                          : 'Published public signing keys used by clients to verify token signatures.'}
                      </p>
                    </div>
                  </div>
                </div>
                <div className="panel-body">
                  <div className="adm-kv-list">
                    <div className="adm-kv-row">
                      <span className="adm-kv-label">{vi ? 'Khóa ký chính (Active KID)' : 'Active signing KID'}</span>
                      <div className="adm-kv-right">
                        <code className="adm-kv-code">{data.signing.activeSigningKid}</code>
                        <button
                          type="button"
                          className="ov-copy-mini"
                          onClick={() => void handleCopy('activeKid', data.signing.activeSigningKid)}
                        >
                          {copiedKey === 'activeKid' ? <IconCheck size={11} /> : <IconCopy size={11} />}
                          <span>{copiedKey === 'activeKid' ? t('copied') : t('copy')}</span>
                        </button>
                      </div>
                    </div>

                    <div className="adm-kv-row">
                      <span className="adm-kv-label">{vi ? 'Số khóa đang công bố' : 'Published JWKS keys'}</span>
                      <span className="badge badge--success mono">
                        {data.signing.signingKeyIds.length}
                      </span>
                    </div>

                    {data.signing.signingKeyIds.map((kid) => (
                      <div key={kid} className="adm-kv-row">
                        <span className="adm-kv-code">{kid}</span>
                        <span
                          className={
                            kid === data.signing.activeSigningKid
                              ? 'badge badge--success'
                              : 'badge'
                          }
                        >
                          {kid === data.signing.activeSigningKid
                            ? vi
                              ? 'Đang ký'
                              : 'Signing'
                            : vi
                              ? 'Xác thực cũ'
                              : 'Verify-only'}
                        </span>
                      </div>
                    ))}
                  </div>
                </div>
              </section>
            </div>
          </>
        )
      )}
    </>
  )
}
