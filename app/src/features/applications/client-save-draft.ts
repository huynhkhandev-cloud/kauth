import type { ClientInputPayload } from './clients.api.ts'

export interface ClientSave {
  input: ClientInputPayload
  version?: number
  personalPolicy: boolean
  workspaceId?: string
}

export interface ClientSaveDraft extends ClientSave {
  id: string
  userId: string
  expiresAt: number
}

type DraftScope = boolean | { orgId: string }
const storageKey = (scope: DraftScope) => typeof scope === 'object' ? 'ksso.org-client-save.' + scope.orgId
  : scope ? 'ksso.personal-client-save' : 'ksso.internal-client-save'
const strings = (value: unknown): value is string[] => Array.isArray(value) && value.every((item) => typeof item === 'string')

// Only validated registration fields go into this tab's draft. API responses can contain a one-time secret.
export function storeClientSave(save: ClientSave, userId: string, personal: DraftScope): string {
  const id = crypto.randomUUID()
  const draft: ClientSaveDraft = { ...save, id, userId, expiresAt: Date.now() + 15 * 60_000 }
  sessionStorage.setItem(storageKey(personal), JSON.stringify(draft))
  return id
}

export function readClientSave(userId: string, personal: DraftScope): ClientSaveDraft | null {
  try {
    const key = storageKey(personal)
    const raw = sessionStorage.getItem(key)
    if (!raw) return null
    const draft: ClientSaveDraft = JSON.parse(raw)
    const input = draft?.input
    if (draft?.userId !== userId || !Number.isFinite(draft.expiresAt) || draft.expiresAt <= Date.now() || typeof draft.id !== 'string'
      || (draft.version !== undefined && !(Number.isInteger(draft.version) && draft.version > 0))
      || (draft.workspaceId !== undefined && typeof draft.workspaceId !== 'string')
      || typeof draft.personalPolicy !== 'boolean'
      || !input || typeof input.clientId !== 'string' || typeof input.name !== 'string'
      || !strings(input.redirectUris) || !strings(input.postLogoutRedirectUris) || !strings(input.scopes)
      || typeof input.requireMfa !== 'boolean' || !['explicit', 'trusted'].includes(input.consent)
      || !['client_secret_basic', 'client_secret_post'].includes(input.tokenEndpointAuthMethod)) {
      sessionStorage.removeItem(key)
      return null
    }
    return draft
  } catch {
    return null
  }
}

// Claim before sending a mutation. Revisiting the callback or replaying React effects must not resend it.
export function takeClientSave(draft: ClientSaveDraft, personal: DraftScope): boolean {
  try {
    if (readClientSave(draft.userId, personal)?.id !== draft.id) return false
    sessionStorage.removeItem(storageKey(personal))
    return true
  } catch {
    return false
  }
}
