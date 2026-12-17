import { useCallback, useEffect, useState } from 'react'
import { AuthLayout } from '@/app/layouts/AuthLayout.tsx'
import { ROUTES } from '@/app/routes.ts'
import { errorSummary, isApiError, isExpiredActionError } from '@/platform/http/api-error.ts'
import { useI18n } from '@/platform/i18n/i18n-context.ts'
import { useRouter } from '@/platform/router/router-context.ts'
import {
  navigateGoogleAuthorization,
  navigateProviderResume,
} from '@/platform/security/safe-navigation.ts'
import { useTotpEnrollment } from '@/shared/hooks/useTotpEnrollment.ts'
import { useSingleFlight } from '@/platform/security/single-flight.ts'
import { assertPasskeyCredential } from '@/platform/security/webauthn.ts'
import { useSession } from '@/platform/session/session-context.ts'
import { Alert } from '@/shared/ui/Alert.tsx'
import { RecoveryCodesView } from '@/shared/ui/RecoveryCodesView.tsx'
import {
  abortInteraction,
  confirmTotpEnrollment,
  getInteractionContext,
  requestWebAuthnOptions,
  startGoogleInteraction,
  startEnterpriseInteraction,
  type EnterpriseSelector,
  startTotpEnrollment,
  submitConsent,
  submitPassword,
  submitRecoveryCode,
  verifyTotpCode,
  verifyWebAuthnAssertion,
  type InteractionContext,
  type InteractionNextResult,
} from '../api/interactions.api.ts'
import { PasswordStep } from '../components/PasswordStep.tsx'
import { MfaStep } from '../components/MfaStep.tsx'
import { TotpEnrollStep } from '../components/TotpEnrollStep.tsx'
import { ConsentStep } from '../components/ConsentStep.tsx'

interface InteractionPageProps {
  uid: string
}

export function InteractionPage({ uid }: InteractionPageProps) {
  const { navigate } = useRouter()
  const { locale, t } = useI18n()
  const vi = locale === 'vi'
  const { refresh } = useSession()
  const { pending, run } = useSingleFlight()
  const [context, setContext] = useState<InteractionContext | null>(null)
  const [loading, setLoading] = useState(true)
  const [expired, setExpired] = useState(false)
  const [error, setError] = useState<{ message: string; requestId?: string } | null>(null)
  const [recoveryCodes, setRecoveryCodes] = useState<string[] | null>(null)

  const loadContext = useCallback(
    async (signal?: AbortSignal) => {
      setLoading(true)
      setError(null)
      try {
        const next = await getInteractionContext(uid, signal)
        setContext(next)
        setExpired(false)
      } catch (err) {
        if (signal?.aborted) return
        if (isExpiredActionError(err)) {
          setExpired(true)
        }
        setError(errorSummary(err, locale))
      } finally {
        if (!signal?.aborted) setLoading(false)
      }
    },
    [locale, uid],
  )

  useEffect(() => {
    const controller = new AbortController()
    void loadContext(controller.signal)
    return () => controller.abort()
  }, [loadContext])

  const csrf = context?.csrfToken ?? ''
  const issueEnrollment = useCallback(() => startTotpEnrollment(uid, csrf), [uid, csrf])
  const setup = useTotpEnrollment(context?.stage === 'enroll' ? issueEnrollment : null)
  const notice = error ?? (setup.error ? errorSummary(setup.error, locale) : null)

  const handleTransitionError = async (err: unknown) => {
    if (isExpiredActionError(err)) {
      setExpired(true)
      setError(errorSummary(err, locale))
      return
    }
    if (isApiError(err) && err.status === 409) {
      await loadContext()
    }
    setError(errorSummary(err, locale))
  }

  const applyResult = async (result: InteractionNextResult) => {
    if (result.recoveryCodes?.length) {
      setRecoveryCodes(result.recoveryCodes)
      setContext((prev) => (prev ? { ...prev, stage: 'consent' } : prev))
      return
    }
    if (result.redirectTo) {
      if (result.stage === 'recovery') {
        await refresh()
        navigate(ROUTES.accountRecovery, { replace: true })
        return
      }
      if (!navigateProviderResume(result.redirectTo, uid)) {
        setError({
          message: vi
            ? 'Không thể tiếp tục đăng nhập an toàn. Vui lòng thử lại từ đầu.'
            : 'Sign-in could not continue safely. Please start again.',
        })
      }
      return
    }
    if (result.stage && result.stage !== 'recovery') {
      const nextStage = result.stage
      setContext((prev) => (prev ? { ...prev, stage: nextStage } : prev))
    } else {
      await loadContext()
    }
  }

  const handlePassword = async (email: string, password: string) => {
    if (!context) return
    setError(null)
    await run(async () => {
      try {
        const result = await submitPassword(uid, context.csrfToken, email, password)
        await applyResult(result)
      } catch (err) {
        await handleTransitionError(err)
      }
    })
  }

  const handleGoogle = async () => {
    if (!context) return
    setError(null)
    await run(async () => {
      try {
        const { redirectTo } = await startGoogleInteraction(uid, context.csrfToken)
        if (!navigateGoogleAuthorization(redirectTo)) {
          setError({
            message: vi
              ? 'Không thể mở đăng nhập Google lúc này. Vui lòng thử lại.'
              : 'Could not start Google sign-in. Please try again.',
          })
        }
      } catch (err) {
        await handleTransitionError(err)
      }
    })
  }

  const handleTotpVerify = async (code: string) => {
    if (!context) return
    setError(null)
    await run(async () => {
      try {
        const result = await verifyTotpCode(uid, context.csrfToken, code)
        await applyResult(result)
      } catch (err) {
        await handleTransitionError(err)
      }
    })
  }

  const handleEnterprise = async (selector: EnterpriseSelector) => {
    if (!context) return
    setError(null)
    await run(async () => {
      try {
        const result = await startEnterpriseInteraction(uid, context.csrfToken, selector)
        const url = new URL(result.redirectTo)
        if (url.protocol !== 'https:' || url.username || url.password) {
          setError({ message: vi ? 'Địa chỉ đăng nhập tổ chức không hợp lệ.' : 'Invalid organization sign-in address.' })
          return
        }
        window.location.assign(url.href)
      } catch (error) {
        await handleTransitionError(error)
      }
    })
  }

  const handleTotpConfirm = async (factorId: string, code: string) => {
    if (!context) return
    setError(null)
    await run(async () => {
      try {
        const result = await confirmTotpEnrollment(uid, context.csrfToken, factorId, code)
        await applyResult(result)
      } catch (err) {
        if (isApiError(err) && err.code === 'invalid_enrollment') {
          setup.discard(err)
          return
        }
        await handleTransitionError(err)
      }
    })
  }

  const handleWebAuthn = async () => {
    if (!context) return
    setError(null)
    await run(async () => {
      try {
        const { challengeToken, options } = await requestWebAuthnOptions(uid, context.csrfToken)
        const assertion = await assertPasskeyCredential(options, locale)
        const result = await verifyWebAuthnAssertion(uid, context.csrfToken, challengeToken, assertion)
        await applyResult(result)
      } catch (err) {
        if (err instanceof Error && !isApiError(err)) {
          setError({ message: err.message })
          return
        }
        await handleTransitionError(err)
      }
    })
  }

  const handleRecovery = async (code: string) => {
    if (!context) return
    setError(null)
    await run(async () => {
      try {
        const result = await submitRecoveryCode(uid, context.csrfToken, code)
        await applyResult(result)
      } catch (err) {
        await handleTransitionError(err)
      }
    })
  }

  const handleConsent = async (approve: boolean) => {
    if (!context) return
    setError(null)
    await run(async () => {
      try {
        const result = await submitConsent(uid, context.csrfToken, approve)
        await applyResult(result)
      } catch (err) {
        await handleTransitionError(err)
      }
    })
  }

  const handleAbort = async () => {
    if (!context) return
    setError(null)
    await run(async () => {
      try {
        const { redirectTo } = await abortInteraction(uid, context.csrfToken)
        if (!navigateProviderResume(redirectTo, uid)) {
          navigate(ROUTES.login, { replace: true })
        }
      } catch (err) {
        await handleTransitionError(err)
      }
    })
  }

  if (loading) {
    return (
      <AuthLayout>
        <div className="loading-screen">{t('loadingSignIn')}</div>
      </AuthLayout>
    )
  }

  if (expired || (isApiError(setup.error) && setup.error.status === 410 && setup.error.code !== 'invalid_enrollment')) {
    return (
      <AuthLayout>
        <h1 className="auth-title">
          {vi ? 'Phiên đăng nhập này đã hết hạn' : 'This sign-in link has expired'}
        </h1>
        <p className="auth-subtitle">
          {vi
            ? 'Để bảo vệ tài khoản, yêu cầu đăng nhập chỉ có hiệu lực trong vài phút hoặc trên đúng trình duyệt vừa mở. Hãy quay lại và bắt đầu lại.'
            : 'For your security, sign-in requests expire after a few minutes or if opened in a different browser. Return to your application and try again.'}
        </p>
        {notice && <Alert tone="danger" {...notice} />}
        <button
          type="button"
          className="btn btn--primary btn--full"
          onClick={() => navigate(ROUTES.login, { replace: true })}
        >
          {vi ? 'Bắt đầu đăng nhập lại' : 'Start sign-in again'}
        </button>
      </AuthLayout>
    )
  }

  if (!context) {
    return (
      <AuthLayout>
        <h1 className="auth-title">{vi ? 'Chưa tải được yêu cầu đăng nhập' : 'Could not load sign-in'}</h1>
        {error && <Alert tone="danger" {...error} />}
        <button type="button" className="btn btn--primary btn--full" onClick={() => void loadContext()}>
          {vi ? 'Thử tải lại' : 'Try again'}
        </button>
      </AuthLayout>
    )
  }

  if (recoveryCodes) {
    return (
      <AuthLayout wide>
        <div className="step-dots" aria-hidden="true">
          <span className="step-dot step-dot--done" />
          <span className="step-dot step-dot--done" />
        </div>
        <h1 className="auth-title">
          {vi ? 'Lưu lại bộ mã dự phòng của bạn' : 'Save your recovery codes'}
        </h1>
        <p className="auth-subtitle">
          {vi
            ? 'Hãy cất các mã này ở nơi an toàn như trình quản lý mật khẩu. Mỗi mã dùng được một lần nếu bạn mất hoặc đổi điện thoại.'
            : 'Keep these codes somewhere safe, like a password manager. Each code can be used once if you lose access to your authenticator app.'}
        </p>
        <RecoveryCodesView
          codes={recoveryCodes}
          continueLabel={vi ? `Tiếp tục tới ${context.client.name}` : `Continue to ${context.client.name}`}
          onContinue={() => setRecoveryCodes(null)}
        />
      </AuthLayout>
    )
  }

  const isWide = context.stage === 'enroll' || context.stage === 'consent'

  return (
    <AuthLayout
      wide={isWide}
      footer={
        <button
          type="button"
          className="btn btn--link"
          disabled={pending}
          onClick={() => void handleAbort()}
        >
          {vi ? `Hủy và quay lại ${context.client.name}` : `Cancel and return to ${context.client.name}`}
        </button>
      }
    >
      {notice && <Alert tone="danger" {...notice} />}

      {context.stage === 'password' && (
        <PasswordStep
          clientName={context.client.name}
          googleEnabled={context.methods.google}
          googleSignupAllowed={context.googleSignupAllowed}
          pending={pending}
          onPasswordSubmit={handlePassword}
          onGoogleClick={handleGoogle}
          enterpriseConnections={context.enterpriseConnections}
          onEnterprise={handleEnterprise}
        />
      )}

      {context.stage === 'mfa' && (
        <MfaStep
          clientName={context.client.name}
          webauthnEnabled={context.webauthnEnabled}
          pending={pending}
          onTotpSubmit={handleTotpVerify}
          onWebAuthnVerify={handleWebAuthn}
          onRecoverySubmit={handleRecovery}
        />
      )}

      {context.stage === 'enroll' && (
        <TotpEnrollStep
          enrollment={setup.value}
          pending={pending}
          onConfirm={handleTotpConfirm}
          preparing={setup.loading}
          onRetryEnroll={() => { setError(null); setup.retry() }}
        />
      )}

      {context.stage === 'consent' && (
        <ConsentStep
          clientName={context.client.name}
          redirectOrigin={context.client.redirectOrigin}
          scopes={context.scopes}
          pending={pending}
          onDecision={handleConsent}
        />
      )}
    </AuthLayout>
  )
}
