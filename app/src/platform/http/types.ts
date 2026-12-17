export type Role =
  | 'user'
  | 'support'
  | 'client_admin'
  | 'security_admin'
  | 'super_admin'
  | 'finance_reviewer'
  | 'finance_approver'
  | 'finance_operator'
  | 'marketing_admin'
  | 'settings_admin'

export type Permission =
  | 'profile'
  | 'users:read'
  | 'users:invite'
  | 'users:suspend'
  | 'recovery:request'
  | 'recovery:approve'
  | 'clients:write'
  | 'roles:write'
  | 'audit:read'
  | 'system:super_admin'
  | 'general_settings:read'
  | 'general_settings:write'
  | 'general_settings:publish'
  | 'billing:read'
  | 'billing:catalog'
  | 'billing:banners'
  | 'billing:review'
  | 'billing:approve_refund'
  | 'billing:reconcile'
  | 'withdrawals:review'
  | 'withdrawals:approve'
  | 'withdrawals:pay'
  | 'withdrawals:reconcile'

export type UserStatus = 'invited' | 'active' | 'suspended' | 'deleted'

export interface Assurance {
  amr: string[]
  acr: string
  authTime: number
}

export interface PublicProfile {
  id: string
  subject: string
  email: string
  emailVerified: boolean
  name: string
  status: UserStatus
  createdAt: string
}

export interface CursorPage<T> {
  items: T[]
  nextCursor: string | null
}

export interface ApiErrorEnvelope {
  error?: {
    code?: string
    message?: string
    requestId?: string
    offers?: unknown
  }
}
