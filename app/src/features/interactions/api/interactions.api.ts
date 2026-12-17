import { apiRequest } from '@/platform/http/api-client.ts'
import { setCsrfToken } from '@/platform/http/csrf.ts'
import type { AuthenticationPayload } from '@/platform/security/webauthn.ts'

export type InteractionStage = 'password' | 'mfa' | 'enroll' | 'consent'

export interface InteractionContext {
  client: { name: string; redirectOrigin?: string }
  stage: InteractionStage
  prompt: string
  scopes: string[]
  csrfToken: string
  expiresAt: string
  webauthnEnabled: boolean
  methods: { password: boolean; google: boolean }
  googleSignupAllowed: boolean
  enterpriseConnections?: { id: string; name: string; protocol: string }[]
}

export interface InteractionNextResult {
  stage?: InteractionStage | 'recovery'
  redirectTo?: string
  recoveryCodes?: string[]
}

export interface TotpEnrollmentPayload {
  factorId: string
  secret: string
  uri: string
}

export interface WebAuthnAuthOptions {
  challengeToken: string
  options: Record<string, unknown>
}

function base(uid: string): string {
  return `/interaction/${encodeURIComponent(uid)}`
}

export async function getInteractionContext(uid: string, signal?: AbortSignal): Promise<InteractionContext> {
  const ctx = await apiRequest<InteractionContext>(`${base(uid)}/context`, { rawPath: true, signal })
  setCsrfToken(ctx.csrfToken)
  return ctx
}

export function submitPassword(uid: string, csrfToken: string, email: string, password: string) {
  return apiRequest<InteractionNextResult>(`${base(uid)}/password`, {
    method: 'POST',
    rawPath: true,
    csrfToken,
    body: { email, password },
  })
}

export function startGoogleInteraction(uid: string, csrfToken: string) {
  return apiRequest<{ redirectTo: string }>(`${base(uid)}/google/start`, {
    method: 'POST',
    rawPath: true,
    csrfToken,
    body: {},
  })
}

export type EnterpriseSelector = { connectionId: string } | { email: string }

export function startEnterpriseInteraction(uid: string, csrfToken: string, selector: EnterpriseSelector) {
  return apiRequest<{ redirectTo: string }>(`${base(uid)}/enterprise/start`, {
    method: 'POST', rawPath: true, csrfToken, body: selector,
  })
}

export function startTotpEnrollment(uid: string, csrfToken: string) {
  return apiRequest<TotpEnrollmentPayload>(`${base(uid)}/totp/enroll`, {
    method: 'POST',
    rawPath: true,
    csrfToken,
    body: {},
  })
}

export function confirmTotpEnrollment(uid: string, csrfToken: string, factorId: string, code: string) {
  return apiRequest<InteractionNextResult>(`${base(uid)}/totp/confirm`, {
    method: 'POST',
    rawPath: true,
    csrfToken,
    body: { factorId, code },
  })
}

export function verifyTotpCode(uid: string, csrfToken: string, code: string) {
  return apiRequest<InteractionNextResult>(`${base(uid)}/totp/verify`, {
    method: 'POST',
    rawPath: true,
    csrfToken,
    body: { code },
  })
}

export function requestWebAuthnOptions(uid: string, csrfToken: string) {
  return apiRequest<WebAuthnAuthOptions>(`${base(uid)}/webauthn/options`, {
    method: 'POST',
    rawPath: true,
    csrfToken,
    body: {},
  })
}

export function verifyWebAuthnAssertion(
  uid: string,
  csrfToken: string,
  challengeToken: string,
  response: AuthenticationPayload,
) {
  return apiRequest<InteractionNextResult>(`${base(uid)}/webauthn/verify`, {
    method: 'POST',
    rawPath: true,
    csrfToken,
    body: { challengeToken, response },
  })
}

export function submitRecoveryCode(uid: string, csrfToken: string, code: string) {
  return apiRequest<InteractionNextResult>(`${base(uid)}/recovery`, {
    method: 'POST',
    rawPath: true,
    csrfToken,
    body: { code },
  })
}

export function submitConsent(uid: string, csrfToken: string, approve: boolean) {
  return apiRequest<{ redirectTo: string }>(`${base(uid)}/consent`, {
    method: 'POST',
    rawPath: true,
    csrfToken,
    body: { approve },
  })
}

export function abortInteraction(uid: string, csrfToken: string) {
  return apiRequest<{ redirectTo: string }>(`${base(uid)}/abort`, {
    method: 'POST',
    rawPath: true,
    csrfToken,
    body: {},
  })
}
