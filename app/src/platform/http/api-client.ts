import { API_BASE_PATH } from '@/platform/config/env.ts'
import { AppApiError } from './api-error.ts'
import { clearCsrfToken, ensureCsrfToken, getCsrfToken } from './csrf.ts'
import type { ApiErrorEnvelope } from './types.ts'

export type HttpMethod = 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE'

export interface RequestOptions {
  method?: HttpMethod
  body?: unknown
  /** Override default /api/v1 prefix (used for /interaction/:uid/* subroutes). */
  rawPath?: boolean
  /** Explicitly supply a CSRF token bound to a specific interaction context. */
  csrfToken?: string
  expectedUserId?: string
  signal?: AbortSignal
}

function parseRetryAfter(header: string | null): number | undefined {
  if (!header) return undefined
  const parsed = Number.parseInt(header.trim(), 10)
  return Number.isFinite(parsed) && parsed > 0 ? parsed : undefined
}

export async function apiRequest<T>(path: string, options: RequestOptions = {}): Promise<T> {
  const method = options.method ?? 'GET'
  const isMutation = method !== 'GET'
  const url = options.rawPath ? path : `${API_BASE_PATH}${path}`

  const headers: Record<string, string> = {
    Accept: 'application/json',
  }

  let bodyText: string | undefined
  if (isMutation) {
    const csrf = options.csrfToken ?? (getCsrfToken() || (await ensureCsrfToken()))
    headers['Content-Type'] = 'application/json'
    headers['X-CSRF-Token'] = csrf
    if (options.expectedUserId) headers['X-KSSO-Expected-User'] = options.expectedUserId
    // Backend mutation endpoints strictly require JSON body (even {} on DELETE/empty POST).
    bodyText = JSON.stringify(options.body ?? {})
  }

  // Never automatically retry mutations or one-time credential/OTP/token consumptions.
  const response = await fetch(url, {
    method,
    credentials: 'same-origin',
    cache: 'no-store',
    headers,
    body: bodyText,
    signal: options.signal,
  })

  if (!response.ok) {
    let payload: ApiErrorEnvelope | undefined
    try {
      payload = (await response.json()) as ApiErrorEnvelope
    } catch {
      payload = undefined
    }
    const code = payload?.error?.code ?? 'request_failed'
    if (
      code === 'invalid_csrf' ||
      code === 'invalid_browser' ||
      (response.status === 401 && !options.rawPath)
    ) {
      clearCsrfToken()
    }
    const headerRequestId = response.headers.get('X-Request-Id') ?? undefined
    const retryAfterSeconds = parseRetryAfter(response.headers.get('Retry-After'))
    throw new AppApiError(
      response.status,
      code,
      payload?.error?.message ?? 'Your request could not be completed. Please try again.',
      payload?.error?.requestId ?? headerRequestId,
      retryAfterSeconds,
      payload?.error?.offers,
    )
  }

  if (response.status === 204) {
    return undefined as T
  }

  const contentType = response.headers.get('content-type') ?? ''
  if (!contentType.includes('application/json')) {
    return undefined as T
  }

  return (await response.json()) as T
}
