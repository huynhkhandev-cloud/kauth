import type { Locale } from '@/platform/i18n/messages.ts'

/**
 * Zero-dependency browser WebAuthn ceremony adapter aligned strictly with
 * api/src/mfa/webauthn.schemas.ts and @simplewebauthn/server v13 JSON payloads.
 */

type Transport = 'usb' | 'nfc' | 'ble' | 'cable' | 'internal' | 'hybrid' | 'smart-card'

const ALLOWED_TRANSPORTS = new Set<string>([
  'usb',
  'nfc',
  'ble',
  'cable',
  'internal',
  'hybrid',
  'smart-card',
])

export interface RegistrationPayload {
  id: string
  rawId: string
  type: 'public-key'
  authenticatorAttachment?: 'platform' | 'cross-platform'
  clientExtensionResults: Record<string, unknown>
  response: {
    clientDataJSON: string
    attestationObject: string
    transports?: Transport[]
    publicKeyAlgorithm?: number
    publicKey?: string
    authenticatorData?: string
  }
}

export interface AuthenticationPayload {
  id: string
  rawId: string
  type: 'public-key'
  authenticatorAttachment?: 'platform' | 'cross-platform'
  clientExtensionResults: Record<string, unknown>
  response: {
    clientDataJSON: string
    authenticatorData: string
    signature: string
    userHandle?: string
  }
}

function toBase64Url(buffer: ArrayBuffer): string {
  const bytes = new Uint8Array(buffer)
  let binary = ''
  for (let i = 0; i < bytes.length; i++) binary += String.fromCharCode(bytes[i])
  return btoa(binary).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/g, '')
}

function fromBase64Url(value: string): ArrayBuffer {
  const padded = value.replace(/-/g, '+').replace(/_/g, '/').padEnd(Math.ceil(value.length / 4) * 4, '=')
  const binary = atob(padded)
  const bytes = new Uint8Array(binary.length)
  for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i)
  return bytes.buffer
}

export function isWebAuthnSupported(): boolean {
  return (
    typeof window !== 'undefined' &&
    typeof window.PublicKeyCredential !== 'undefined' &&
    typeof navigator.credentials !== 'undefined'
  )
}

function parseAttachment(value: string | null | undefined): 'platform' | 'cross-platform' | undefined {
  return value === 'platform' || value === 'cross-platform' ? value : undefined
}

export async function createPasskeyCredential(
  serverOptions: Record<string, unknown>,
  locale: Locale = 'vi',
): Promise<RegistrationPayload> {
  if (!isWebAuthnSupported()) {
    throw new Error(
      locale === 'vi'
        ? 'Trình duyệt này chưa hỗ trợ khóa bảo mật hoặc sinh trắc học.'
        : 'This browser does not support security keys or passkeys.',
    )
  }

  const user = serverOptions.user as Record<string, unknown>
  const exclude = (serverOptions.excludeCredentials as Array<Record<string, unknown>> | undefined) ?? []

  const publicKey: PublicKeyCredentialCreationOptions = {
    challenge: fromBase64Url(String(serverOptions.challenge)),
    rp: serverOptions.rp as PublicKeyCredentialRpEntity,
    user: {
      id: fromBase64Url(String(user.id)),
      name: String(user.name),
      displayName: String(user.displayName),
    },
    pubKeyCredParams: serverOptions.pubKeyCredParams as PublicKeyCredentialParameters[],
    timeout: typeof serverOptions.timeout === 'number' ? serverOptions.timeout : 60000,
    attestation: (serverOptions.attestation as AttestationConveyancePreference | undefined) ?? 'none',
    authenticatorSelection: serverOptions.authenticatorSelection as AuthenticatorSelectionCriteria | undefined,
    excludeCredentials: exclude.map((item) => ({
      type: 'public-key' as const,
      id: fromBase64Url(String(item.id)),
      transports: Array.isArray(item.transports)
        ? (item.transports.filter((t): t is AuthenticatorTransport => typeof t === 'string'))
        : undefined,
    })),
  }

  const credential = (await navigator.credentials.create({ publicKey })) as PublicKeyCredential | null
  if (!credential) {
    throw new Error(
      locale === 'vi'
        ? 'Bạn đã hủy thao tác thêm khóa bảo mật.'
        : 'Security key registration was cancelled.',
    )
  }

  const response = credential.response as AuthenticatorAttestationResponse
  const rawTransports = typeof response.getTransports === 'function' ? response.getTransports() : []
  const transports = rawTransports.filter((t): t is Transport => ALLOWED_TRANSPORTS.has(t))
  const pubKeyBuf = typeof response.getPublicKey === 'function' ? response.getPublicKey() : null
  const authDataBuf =
    typeof response.getAuthenticatorData === 'function' ? response.getAuthenticatorData() : null
  const alg =
    typeof response.getPublicKeyAlgorithm === 'function' ? response.getPublicKeyAlgorithm() : undefined
  const attachment = parseAttachment(credential.authenticatorAttachment)

  return {
    id: credential.id,
    rawId: toBase64Url(credential.rawId),
    type: 'public-key',
    ...(attachment ? { authenticatorAttachment: attachment } : {}),
    clientExtensionResults: credential.getClientExtensionResults() as Record<string, unknown>,
    response: {
      clientDataJSON: toBase64Url(response.clientDataJSON),
      attestationObject: toBase64Url(response.attestationObject),
      ...(transports.length ? { transports } : {}),
      ...(typeof alg === 'number' ? { publicKeyAlgorithm: alg } : {}),
      ...(pubKeyBuf ? { publicKey: toBase64Url(pubKeyBuf) } : {}),
      ...(authDataBuf ? { authenticatorData: toBase64Url(authDataBuf) } : {}),
    },
  }
}

export async function assertPasskeyCredential(
  serverOptions: Record<string, unknown>,
  locale: Locale = 'vi',
): Promise<AuthenticationPayload> {
  if (!isWebAuthnSupported()) {
    throw new Error(
      locale === 'vi'
        ? 'Trình duyệt này chưa hỗ trợ khóa bảo mật hoặc sinh trắc học.'
        : 'This browser does not support security keys or passkeys.',
    )
  }

  const allow = (serverOptions.allowCredentials as Array<Record<string, unknown>> | undefined) ?? []
  const publicKey: PublicKeyCredentialRequestOptions = {
    challenge: fromBase64Url(String(serverOptions.challenge)),
    rpId: typeof serverOptions.rpId === 'string' ? serverOptions.rpId : undefined,
    timeout: typeof serverOptions.timeout === 'number' ? serverOptions.timeout : 60000,
    userVerification: (serverOptions.userVerification as UserVerificationRequirement | undefined) ?? 'required',
    allowCredentials: allow.map((item) => ({
      type: 'public-key' as const,
      id: fromBase64Url(String(item.id)),
      transports: Array.isArray(item.transports)
        ? (item.transports.filter((t): t is AuthenticatorTransport => typeof t === 'string'))
        : undefined,
    })),
  }

  const credential = (await navigator.credentials.get({ publicKey })) as PublicKeyCredential | null
  if (!credential) {
    throw new Error(
      locale === 'vi'
        ? 'Bạn đã hủy bước xác nhận bằng khóa bảo mật.'
        : 'Security key verification was cancelled.',
    )
  }

  const response = credential.response as AuthenticatorAssertionResponse
  const attachment = parseAttachment(credential.authenticatorAttachment)

  return {
    id: credential.id,
    rawId: toBase64Url(credential.rawId),
    type: 'public-key',
    ...(attachment ? { authenticatorAttachment: attachment } : {}),
    clientExtensionResults: credential.getClientExtensionResults() as Record<string, unknown>,
    response: {
      clientDataJSON: toBase64Url(response.clientDataJSON),
      authenticatorData: toBase64Url(response.authenticatorData),
      signature: toBase64Url(response.signature),
      ...(response.userHandle ? { userHandle: toBase64Url(response.userHandle) } : {}),
    },
  }
}
