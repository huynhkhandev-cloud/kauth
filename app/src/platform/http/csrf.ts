import { API_BASE_PATH } from '@/platform/config/env.ts'
import { AppApiError } from './api-error.ts'
import type { ApiErrorEnvelope } from './types.ts'

// Stored strictly in process memory — never persisted to localStorage or sessionStorage.
let currentCsrfToken = ''

export function getCsrfToken(): string {
  return currentCsrfToken
}

export function setCsrfToken(token: string): void {
  if (token) currentCsrfToken = token
}

export function clearCsrfToken(): void {
  currentCsrfToken = ''
}

export async function ensureCsrfToken(): Promise<string> {
  if (currentCsrfToken) return currentCsrfToken
  const response = await fetch(`${API_BASE_PATH}/security/csrf`, {
    method: 'GET',
    credentials: 'same-origin',
    cache: 'no-store',
    headers: { Accept: 'application/json' },
  })
  if (!response.ok) {
    let payload: ApiErrorEnvelope | undefined
    try {
      payload = (await response.json()) as ApiErrorEnvelope
    } catch {
      payload = undefined
    }
    throw new AppApiError(
      response.status,
      payload?.error?.code ?? 'csrf_unavailable',
      payload?.error?.message ?? 'Could not initialize a secure browser session. Please refresh.',
      payload?.error?.requestId,
    )
  }
  const data = (await response.json()) as { csrfToken?: string }
  if (!data.csrfToken) {
    throw new AppApiError(500, 'csrf_missing', 'Could not initialize a secure browser session.')
  }
  currentCsrfToken = data.csrfToken
  return currentCsrfToken
}
