import { apiRequest } from '@/platform/http/api-client.ts'

export function acceptInvitation(token: string, password: string) {
  return apiRequest<void>('/invitations/accept', {
    method: 'POST',
    body: { token, password },
  })
}

export function requestPasswordReset(email: string) {
  return apiRequest<{ message: string }>('/password/forgot', {
    method: 'POST',
    body: { email },
  })
}

export function completePasswordReset(token: string, password: string) {
  return apiRequest<void>('/password/reset', {
    method: 'POST',
    body: { token, password },
  })
}

export function confirmEmailAction(token: string, purpose: 'email_verify' | 'email_change') {
  return apiRequest<void>('/email/verify', {
    method: 'POST',
    body: { token, purpose },
  })
}
