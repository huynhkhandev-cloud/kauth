import type { Sealed } from '../security/keyring.service.js';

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
  | 'settings_admin';
export type OrgRole = 'owner' | 'member_admin' | 'app_admin' | 'billing_admin' | 'auditor' | 'member';
export type PlanCode = 'free' | 'pro' | 'business' | 'enterprise';
export type BillingCycle = 'none' | 'monthly' | 'yearly';
export type QuotaBucket =
  | 'oidc.clients'
  | 'personal.workspaces'
  | 'identity.mau'
  | 'org.members'
  | 'enterprise.sso_connections'
  | 'directory.scim_sources';
export type UserStatus = 'invited' | 'active' | 'suspended' | 'deleted';
export interface Entity { _id: string }
export interface User extends Entity {
  subject: string; email: string; emailNormalized: string; emailVerifiedAt?: Date;
  name: string; status: UserStatus; credentialVersion: number; sessionVersion: number;
  requireMfaEnrollment?: boolean;
  recoveryEnrollmentRequiresPassword?: boolean;
  actionTokenVersion?: number;
  /** Transaction write guard; does not invalidate credentials or sessions. */
  writeVersion?: number;
  createdAt: Date; updatedAt: Date;
}
export interface PasswordCredential extends Entity { userId: string; hash: string; changedAt: Date }
export interface RoleAssignment extends Entity { userId: string; role: Role; scope: 'global'; assignedBy: string; createdAt: Date }
export interface TotpFactor extends Entity {
  userId: string; type: 'totp'; status: 'pending' | 'active' | 'revoked'; secret?: Sealed;
  enrollmentBinding?: string; confirmationFailures?: number; lastAcceptedStep: number; createdAt: Date; updatedAt: Date; expiresAt?: Date;
}
export interface RecoveryCode extends Entity { userId: string; setId: string; digest: string; usedAt?: Date; createdAt: Date }
export interface ActionToken extends Entity {
  digest: string; purpose: 'password_reset' | 'email_verify' | 'email_change'; userId: string;
  credentialVersion: number; sessionVersion: number; payload?: Sealed;
  expiresAt: Date; purgeAt: Date; consumedAt?: Date; createdAt: Date;
}
export interface Invitation extends Entity {
  digest: string; email: string; emailNormalized: string; name: string; roles: Role[];
  invitedBy: string; status: 'pending' | 'accepted' | 'revoked'; expiresAt: Date; purgeAt: Date; createdAt: Date;
}
export interface Assurance { amr: string[]; acr: string; authTime: number }
export interface PortalSession extends Entity, Assurance {
  digest: string; userId: string; sid?: string; grantIds: string[]; browserDigest: string;
  csrfDigest: string; tokens?: Sealed; sessionVersion: number; credentialVersion: number;
  kind: 'full' | 'recovery'; createdAt: Date; lastSeenAt: Date; expiresAt: Date; purgeAt: Date;
  userAgent: string; revokedAt?: Date; writeVersion?: number;
}
export interface BrowserBinding extends Entity { digest: string; csrf: Sealed; createdAt: Date; expiresAt: Date; purgeAt: Date; writeVersion?: number }
export interface PortalLogin extends Entity {
  digest: string; browserDigest: string; data: Sealed; returnPath: string;
  expectedUserId?: string; stepUp: boolean; expiresAt: Date; purgeAt: Date; consumedAt?: Date; completedAt?: Date;
}
export interface GoogleLogin extends Entity {
  digest: string; browserDigest: string; data: Sealed;
  purpose: 'login' | 'link'; status: 'pending' | 'exchanging' | 'verified' | 'consumed';
  completionDigest?: string; userId?: string; credentialVersion?: number; sessionVersion?: number;
  expiresAt: Date; purgeAt: Date;
}
export interface AuthenticationTransaction extends Entity {
  uidDigest: string; browserDigest: string; clientId: string; contextHash: string; providerId?: string;
  userId?: string; credentialVersion?: number; sessionVersion?: number;
  stage: 'password' | 'mfa' | 'enroll' | 'consent' | 'complete' | 'recovery' | 'aborted';
  assurance?: Assurance; firstFactorAuthTime?: number; attempts: number; version: number; policyVersion: number; writeVersion?: number;
  createdAt: Date; expiresAt: Date; purgeAt: Date;
}
export interface ClientPolicy extends Entity {
  ownerId?: string; orgId?: string; workspaceId?: string; disabledByAdmin?: boolean;
  clientId: string; name: string; status: 'active' | 'disabled'; scopes: string[];
  requireMfa: boolean; consent: 'explicit' | 'trusted'; version: number;
  portalSecretRotationVersion?: number;
  writeVersion?: number;
  metadata: Sealed; createdAt: Date; updatedAt: Date;
}
export interface OidcObject extends Entity {
  kind: string; idDigest: string; payload: Sealed; grantIdDigest?: string; accountId?: string;
  clientId?: string; clientVersion?: number;
  uidDigest?: string; userCodeDigest?: string; consumedAt?: number; createdAt: Date;
  accountVersion?: number; accountSwitch?: boolean; expiresAt?: Date; purgeAt?: Date; destroyedAt?: Date;
  lastSeenAt?: Date; writeVersion?: number; interactionTransactionId?: string;
}
export interface RevokedGrant extends Entity { grantIdDigest: string; reason: string; createdAt: Date; purgeAt: Date; auditEventId?: string }
export interface AuditEvent extends Entity {
  eventId: string; at: Date; actor: string; actorType?: 'user' | 'service' | 'system';
  orgId?: string; orgSeq?: number;
  target: string; action: string;
  outcome: 'success' | 'failure'; requestId?: string; metadata: Record<string, string | number | boolean>; purgeAt: Date;
}
export interface MailJob extends Entity {
  eventId: string; type: string; payload: Sealed; status: 'pending' | 'processing' | 'sent' | 'dead';
  attempts: number; nextAttemptAt: Date; leaseOwner?: string; leaseUntil?: Date;
  createdAt: Date; sentAt?: Date; purgeAt: Date;
}
export interface RateBucket extends Entity { tracker: string; window: number; count: number; expiresAt: Date; purgeAt: Date }
export interface ExternalIdentity extends Entity { issuer: string; subject: string; userId: string; manifestId: string; createdAt: Date }
export interface WebauthnCredential extends Entity {
  userId: string; credentialId: string; publicKey: string; counter: number;
  transports: string[]; deviceType: string; backedUp: boolean; name: string; createdAt: Date; lastUsedAt?: Date;
  enrollment?: { origin: string; rpId: string; userVerified: boolean; attestationFormat: string };
}
export interface WebauthnChallenge extends Entity {
  digest: string; userId: string; binding: string; purpose: 'registration' | 'authentication';
  challenge: Sealed; attempts: number; consumedAt?: Date; completedAt?: Date; expiresAt: Date; purgeAt: Date;
}
export interface RecoveryRequest extends Entity {
  userId: string; requestedBy: string; approvedBy?: string; evidence: string;
  // Legacy requests without an account-version snapshot must be cancelled and restarted.
  credentialVersion?: number; sessionVersion?: number;
  approvals: string[];
  status: 'pending' | 'approved' | 'completed' | 'cancelled'; notBefore: Date; expiresAt: Date; createdAt: Date;
}
export interface SystemState extends Entity { version: number; updatedAt: Date }
export interface MigrationRecord extends Entity { appliedAt: Date; checksum: string }
export interface IdentityImportManifest extends Entity { checksum: string; oldIssuer: string; rowCount: number; appliedAt: Date; payload: Sealed }
export interface McpToken extends Entity {
  digest: string; prefix: string; name: string; description: string; ownerId: string;
  scopes: string[]; expiresAt: Date; lastUsedAt?: Date; usageCount: number;
  revokedAt?: Date; createdAt: Date;
}
export interface McpOAuthClient extends Entity {
  clientName: string; redirectUris: string[]; grantTypes: string[]; responseTypes: string[];
  tokenEndpointAuthMethod: 'none' | 'client_secret_post' | 'client_secret_basic';
  secretDigest?: string; createdAt: Date; expiresAt: Date;
}
export interface McpOAuthRequest extends Entity {
  clientId: string; clientName: string; redirectUri: string; state?: string;
  codeChallenge: string; codeChallengeMethod: 'S256'; requestedScopes: string[];
  resource?: string; createdAt: Date; expiresAt: Date; consumedAt?: Date;
}
export interface McpOAuthCode extends Entity {
  digest: string; clientId: string; clientName: string; userId: string;
  redirectUri: string; codeChallenge: string; scopes: string[]; resource?: string;
  createdAt: Date; expiresAt: Date; consumedAt?: Date;
}
export interface McpOAuthRefreshToken extends Entity {
  digest: string; clientId: string; clientName: string; userId: string;
  scopes: string[]; resource?: string; createdAt: Date; expiresAt: Date;
  rotatedAt?: Date; revokedAt?: Date;
}
export interface TelegramBotConfig extends Entity {
  enabled: boolean;
  mode: 'polling' | 'webhook';
  botTokenSealed?: Sealed;
  botTokenMask?: string;
  botId?: string;
  botUsername?: string;
  botName?: string;
  webhookSecretSealed?: Sealed;
  webhookSecretDigest?: string;
  superAdminUserId: string;
  allowedChatIds: string[];
  alerts: {
    enabled: boolean;
    authFailures: boolean;
    recoveryRequests: boolean;
    adminChanges: boolean;
    mcpEvents: boolean;
  };
  lastPollOffset?: number;
  lastConnectedAt?: Date;
  lastError?: string;
  commandsHandled: number;
  alertsSent: number;
  updatedAt: Date;
  updatedBy: string;
}
export interface AiAssistantQuotas {
  anonymousDailyTokens: number;
  anonymousDailyRequests: number;
  userDailyTokens: number;
  userDailyRequests: number;
  globalDailyTokens: number;
  adminExempt: boolean;
}
export interface AiAssistantConfig extends Entity {
  enabled: boolean;
  baseUrl: string;
  apiKeySealed?: Sealed;
  apiKeyMask?: string;
  model: string;
  temperature: number;
  maxTokens: number;
  timeoutMs: number;
  customInstructions: string;
  quotas: AiAssistantQuotas;
  lastTestedAt?: Date;
  lastTestOk?: boolean;
  lastError?: string;
  lastBudgetAlertDay?: string;
  updatedAt: Date;
  updatedBy: string;
}
export interface AiUsageEvent extends Entity {
  actorType: 'anonymous' | 'user';
  actorKey: string;
  userId?: string;
  userEmail?: string;
  userName?: string;
  visitorLabel?: string;
  routePath: string;
  locale: 'vi' | 'en';
  model: string;
  promptTokens: number;
  completionTokens: number;
  totalTokens: number;
  estimated: boolean;
  latencyMs: number;
  status: 'ok' | 'error' | 'quota_exceeded';
  errorCode?: string;
  questionPreview: string;
  dayKey: string;
  createdAt: Date;
}
export interface AiSubjectControl extends Entity {
  actorType: 'anonymous' | 'user';
  userId?: string;
  visitorLabel?: string;
  blocked: boolean;
  customDailyTokens?: number | null;
  quotaResetAt?: Date;
  note?: string;
  updatedAt: Date;
  updatedBy: string;
}

/* ============ DOCS 26: GENERAL SETTINGS ============ */
export interface GeneralSettingsContact {
  email: string;
  emailVerified: boolean;
  emailVerifiedAt?: Date;
  emailVerifiedBy?: string;
  phoneE164: string;
  phoneVerified: boolean;
  phoneVerifiedAt?: Date;
  phoneVerifiedBy?: string;
  hours: { vi: string; en: string };
  timeZone: string;
}
export interface GeneralSettingsBusiness {
  displayName: string;
  legalName: string;
  address: string;
  taxId: string;
}
export interface GeneralSettingsVersion extends Entity {
  version: number;
  revision: number;
  status: 'draft' | 'verifying' | 'published' | 'archived';
  support: GeneralSettingsContact;
  business: GeneralSettingsBusiness;
  effectiveAt?: Date;
  publishedAt?: Date;
  publishedBy?: string;
  createdAt: Date;
  createdBy: string;
  updatedAt: Date;
  updatedBy: string;
  note?: string;
  rollbackFromVersion?: number;
}
export interface GeneralSettingsState extends Entity {
  publishedVersion: number | null;
  draftVersion: number | null;
  latestVersion: number;
  updatedAt: Date;
  updatedBy: string;
}

/* ============ DOCS 18: ORGANIZATIONS, IDP, SCIM ============ */
export interface Organization extends Entity {
  slug: string;
  slugNormalized: string;
  name: string;
  status: 'active' | 'suspended';
  version: number;
  createdBy: string;
  createdAt: Date;
  updatedAt: Date;
}
export interface OrgMembership extends Entity {
  orgId: string;
  userId: string;
  role: OrgRole;
  status: 'active' | 'suspended' | 'removed';
  assignedClientIds: string[];
  version: number;
  invitedBy?: string;
  createdAt: Date;
  updatedAt: Date;
}
export interface OrgInvitation extends Entity {
  orgId: string;
  email: string;
  emailNormalized: string;
  role: OrgRole;
  assignedClientIds: string[];
  invitedBy: string;
  digest: string;
  status: 'pending' | 'accepted' | 'revoked' | 'expired';
  expiresAt: Date;
  purgeAt: Date;
  acceptedBy?: string;
  acceptedAt?: Date;
  createdAt: Date;
}
export interface OrgDomain extends Entity {
  orgId: string;
  domain: string;
  domainNormalized: string;
  verificationToken: string;
  status: 'pending' | 'verified' | 'revoked';
  challengeExpiresAt: Date;
  verifiedAt?: Date;
  verifiedBy?: string;
  verifiedTxtHost?: string;
  jitEnabled: boolean;
  defaultRole: OrgRole;
  createdBy: string;
  createdAt: Date;
  updatedAt: Date;
}
export interface OrgIdentityConnection extends Entity {
  orgId: string;
  name: string;
  protocol: 'oidc' | 'saml';
  issuer: string;
  status: 'draft' | 'verified' | 'active' | 'disabled';
  version: number;
  draftVersion: number;
  verifiedDraftVersion?: number;
  draftConfig: Sealed;
  activeConfig?: Sealed;
  activeConfigVersion?: number;
  verifiedAt?: Date;
  lastTestSubject?: string;
  activatedAt?: Date;
  createdBy: string;
  createdAt: Date;
  updatedAt: Date;
}
export interface EnterpriseIdpTransaction extends Entity {
  orgId: string;
  connectionId: string;
  connectionVersion: number;
  draftVersion: number;
  digest: string;
  completionDigest?: string;
  browserDigest: string;
  purpose: 'verify_draft' | 'login';
  status: 'pending' | 'exchanging' | 'verified' | 'consumed';
  data: Sealed;
  userId?: string;
  credentialVersion?: number;
  sessionVersion?: number;
  expiresAt: Date;
  purgeAt: Date;
  createdAt: Date;
}
export interface OrgGroup extends Entity {
  orgId: string;
  externalId?: string;
  displayName: string;
  memberUserIds: string[];
  assignedClientIds: string[];
  version: number;
  createdAt: Date;
  updatedAt: Date;
}
export interface ScimConnector extends Entity {
  orgId: string;
  name: string;
  prefix: string;
  secretDigest: string;
  status: 'active' | 'revoked';
  scopes: string[];
  expiresAt: Date;
  lastUsedAt?: Date;
  createdBy: string;
  createdAt: Date;
  updatedAt: Date;
}
export interface ScimUserLink extends Entity {
  orgId: string;
  connectorId: string;
  externalId: string;
  userId: string;
  userName: string;
  displayName?: string;
  givenName?: string;
  familyName?: string;
  active: boolean;
  deleted: boolean;
  deletedAt?: Date;
  version: number;
  createdAt: Date;
  updatedAt: Date;
}

/* ============ DOCS 20 & 24: PLANS, QUOTAS, ADD-ONS ============ */
export interface PlanDefinition {
  code: PlanCode;
  name: { vi: string; en: string };
  description: { vi: string; en: string };
  monthlyVnd: number | null;
  yearlyVnd: number | null;
  contactSalesOnly: boolean;
  publishedForCheckout: boolean;
  features: {
    auditOrgExport: boolean;
    auditOrgHistoryDays: number;
    enterpriseSso: boolean;
    scimDirectory: boolean;
    orgCollaboration: boolean;
  };
  quotas: Record<QuotaBucket, number>;
}
export interface AddonSkuDefinition {
  sku: string;
  bucket: QuotaBucket;
  units: number;
  priceVnd: number;
  durationKind: 'days_30' | 'current_utc_month';
  allowedPlans: PlanCode[];
  requiresOrg: boolean;
  name: { vi: string; en: string };
  publishedForCheckout: boolean;
}
export interface PlanCatalogVersion extends Entity {
  planVersion: string;
  status: 'draft' | 'published' | 'archived';
  currency: 'VND';
  taxRateBps: number;
  taxInclusive: boolean;
  effectiveAt: Date;
  plans: PlanDefinition[];
  addons: AddonSkuDefinition[];
  createdBy: string;
  createdAt: Date;
  updatedAt: Date;
}
export interface BillingAccount extends Entity {
  ownerType: 'user' | 'org';
  ownerId: string;
  displayName: string;
  legacyFloors: Partial<Record<QuotaBucket, number>>;
  contractOverrides?: Partial<Record<QuotaBucket, number>>;
  contractExpiresAt?: Date;
  policyAcceptedVersion?: string;
  version: number;
  createdAt: Date;
  updatedAt: Date;
}
export interface SubscriptionRecord extends Entity {
  billingAccountId: string;
  planCode: PlanCode;
  planVersion: string;
  billingCycle: BillingCycle;
  status: 'active' | 'past_due' | 'cancelled';
  anchorDayUtc: number | null;
  currentPeriodStart: Date;
  currentPeriodEnd: Date | null;
  gracePeriodEnd?: Date;
  autoRenewFromWallet: boolean;
  approvedRenewalPriceVnd?: number;
  nextRenewalAttemptAt?: Date;
  scheduledChange?: {
    targetPlanCode: PlanCode;
    targetBillingCycle: BillingCycle;
    effectiveAt: Date;
    reason: 'downgrade' | 'cancel' | 'cycle_switch';
    requestedBy: string;
    requestedAt: Date;
  };
  pendingRenewal?: {
    planCode: PlanCode;
    billingCycle: BillingCycle;
    planVersion: string;
    periodStart: Date;
    periodEnd: Date;
    anchorDayUtc: number;
    orderId: string;
    targetPeriodKey?: string;
    paidAt: Date;
  };
  version: number;
  createdAt: Date;
  updatedAt: Date;
}
export interface AddonGrant extends Entity {
  billingAccountId: string;
  orderId: string;
  orderLineKey: string;
  sku: string;
  bucket: QuotaBucket;
  totalUnits: number;
  consumedUnits: number;
  refundedUnits: number;
  status: 'active' | 'expired' | 'revoked';
  startsAt: Date;
  expiresAt: Date;
  monthUtc?: string;
  createdAt: Date;
  updatedAt: Date;
}
export interface QuotaReservation extends Entity {
  billingAccountId: string;
  bucket: QuotaBucket;
  operationKey: string;
  units: number;
  status: 'reserved' | 'committed' | 'released';
  expiresAt: Date;
  purgeAt: Date;
  createdAt: Date;
}
export interface QuotaAlertState extends Entity {
  billingAccountId: string;
  bucket: QuotaBucket;
  windowKey: string;
  lastLevel: 'ok' | 'warn_80' | 'warn_95' | 'exhausted';
  capacitySnapshot: number;
  updatedAt: Date;
}
export interface MauMonthlyUser extends Entity {
  billingAccountId: string;
  monthUtc: string;
  userId: string;
  firstClientId: string;
  firstSeenAt: Date;
}

/* ============ DOCS 21, 22, 25: WALLET, LEDGER, SEPAY, COMMERCE, REFUNDS, WITHDRAWALS ============ */
export interface WalletRecord extends Entity {
  billingAccountId: string;
  currency: 'VND';
  availableVnd: number;
  heldVnd: number;
  withdrawableVnd: number;
  pendingRefundVnd: number;
  frozen: boolean;
  freezeReason?: string;
  version: number;
  createdAt: Date;
  updatedAt: Date;
}
export interface WalletHold extends Entity {
  walletId: string;
  billingAccountId: string;
  purpose: 'order' | 'withdrawal' | 'refund_dispute';
  referenceId: string;
  amountVnd: number;
  withdrawablePartVnd: number;
  status: 'active' | 'captured' | 'released';
  expiresAt?: Date;
  createdAt: Date;
  updatedAt: Date;
}
export type LedgerAccountCode =
  | 'bank_clearing'
  | 'unallocated_receipts'
  | 'wallet_liability'
  | 'service_revenue_clearing'
  | 'service_refund_adjustment'
  | 'refund_payable'
  | 'withdrawal_payable';
export interface LedgerPosting {
  account: LedgerAccountCode;
  direction: 'debit' | 'credit';
  amountVnd: number;
}
export interface LedgerJournal extends Entity {
  sourceKey: string;
  kind:
    | 'bank_receipt'
    | 'wallet_topup'
    | 'order_wallet_payment'
    | 'order_qr_payment'
    | 'refund_bank_approved'
    | 'refund_wallet_approved'
    | 'deposit_refund_approved'
    | 'unallocated_refund_approved'
    | 'withdrawal_approved'
    | 'withdrawal_paid'
    | 'withdrawal_failed_reversal'
    | 'withdrawal_payout_returned'
    | 'refund_bank_paid';
  billingAccountId?: string;
  orderId?: string;
  refundId?: string;
  withdrawalId?: string;
  movementId?: string;
  currency: 'VND';
  postings: LedgerPosting[];
  actor: string;
  note?: string;
  createdAt: Date;
}
export interface BillingQuote extends Entity {
  billingAccountId: string;
  kind: 'subscription_new' | 'subscription_upgrade' | 'subscription_renewal' | 'quota_addon' | 'wallet_topup';
  planVersion: string;
  planCode?: PlanCode;
  billingCycle?: BillingCycle;
  addonSku?: string;
  addonQuantity?: number;
  topupAmountVnd?: number;
  sourcePlanCode?: PlanCode;
  sourceBillingCycle?: BillingCycle;
  sourcePeriodEnd?: Date;
  sourceSubscriptionVersion?: number;
  targetPeriodKey?: string;
  subtotalVnd: number;
  discountVnd: number;
  taxVnd: number;
  totalVnd: number;
  walletAppliedVnd: number;
  qrAmountVnd: number;
  couponCode?: string;
  couponId?: string;
  policyVersion: string;
  settingsSnapshot: {
    version: number | null;
    supportEmail: string;
    supportPhoneE164: string;
    legalName: string;
    displayName: string;
    taxId: string;
    address: string;
  };
  createdBy: string;
  expiresAt: Date;
  purgeAt: Date;
  consumedOrderId?: string;
  createdAt: Date;
}
export interface BillingOrder extends Entity {
  orderCode: string;
  billingAccountId: string;
  idempotencyKey: string;
  requestFingerprint?: string;
  kind: BillingQuote['kind'];
  status: 'awaiting_payment' | 'paid' | 'expired' | 'cancelled';
  quoteId?: string;
  planVersion: string;
  planCode?: PlanCode;
  billingCycle?: BillingCycle;
  refundedPeriodKey?: string;
  pendingWebhookReceipts?: { eventId: string; bankReference: string; account: string; receivedAt: Date }[];
  targetPeriodKey?: string;
  sourcePlanCode?: PlanCode;
  sourceBillingCycle?: BillingCycle;
  sourcePeriodEnd?: Date;
  sourceSubscriptionVersion?: number;
  addonSku?: string;
  addonQuantity?: number;
  subtotalVnd: number;
  discountVnd: number;
  taxVnd: number;
  totalVnd: number;
  walletAppliedVnd: number;
  qrAmountVnd: number;
  walletHoldId?: string;
  paymentIntentId?: string;
  couponId?: string;
  couponCode?: string;
  policyVersion: string;
  settingsSnapshot: BillingQuote['settingsSnapshot'];
  receiptNumber?: string;
  createdBy: string;
  paidAt?: Date;
  expiresAt: Date;
  version: number;
  createdAt: Date;
  updatedAt: Date;
}
export interface PaymentIntent extends Entity {
  environment?: 'sandbox' | 'pilot' | 'production';
  paymentCode: string;
  billingAccountId: string;
  orderId: string;
  amountVnd: number;
  currency: 'VND';
  bankCode: string;
  accountNumber: string;
  accountName: string;
  qrUrl: string;
  status: 'pending' | 'matched' | 'expired' | 'cancelled';
  matchedMovementId?: string;
  expiresAt: Date;
  createdAt: Date;
  updatedAt: Date;
}
export interface PaymentProviderEvent extends Entity {
  provider: 'sepay';
  merchantId: string;
  environment: 'sandbox' | 'pilot' | 'production';
  externalEventId: string;
  payloadDigest: string;
  businessDigest?: string;
  originalEventId?: string;
  conflictCount?: number;
  protectedOrderId?: string;
  rawPayloadSealed: Sealed;
  status: 'received' | 'processed' | 'needs_review' | 'ignored' | 'failed' | 'quarantined';
  attempts?: number;
  lastAttemptAt?: Date;
  lastError?: string;
  movementId?: string;
  receivedAt: Date;
  processedAt?: Date;
}
export interface BankMovement extends Entity {
  provider: 'sepay';
  merchantId: string;
  environment: 'sandbox' | 'pilot' | 'production';
  bankAccountNormalized: string;
  bankReference: string;
  missingBankReference: boolean;
  receiptBooked?: boolean;
  direction: 'in' | 'out';
  amountVnd: number;
  occurredAt: Date;
  paymentCodeExtracted?: string;
  allocationStatus: 'unallocated' | 'allocated' | 'review_required' | 'refund_pending' | 'refunded';
  allocatedOrderId?: string;
  allocatedWithdrawalId?: string;
  reservedRefundAmountVnd?: number;
  refundedAmountVnd?: number;
  createdAt: Date;
  updatedAt: Date;
}
export interface BankMovementAlias extends Entity {
  provider: 'sepay';
  merchantId: string;
  environment: 'sandbox' | 'pilot' | 'production';
  sourceKind: 'webhook_numeric_id' | 'api_v2_uuid';
  externalId: string;
  movementId: string;
  createdAt: Date;
}
export interface PaymentReviewCase extends Entity {
  caseCode: string;
  billingAccountId?: string;
  orderId?: string;
  movementId: string;
  refundCaseId?: string;
  amountVnd: number;
  reason:
    | 'underpaid'
    | 'overpaid'
    | 'late_payment'
    | 'duplicate_payment'
    | 'unmatched_code'
    | 'account_mismatch'
    | 'window_expired'
    | 'missing_bank_reference'
    | 'movement_data_conflict';
  previousReason?:
    | 'underpaid'
    | 'overpaid'
    | 'late_payment'
    | 'duplicate_payment'
    | 'unmatched_code'
    | 'account_mismatch'
    | 'window_expired'
    | 'missing_bank_reference';
  previousStatus?: 'open' | 'refund_pending';
  pendingConflictDigest?: string;
  resolvedConflictDigests?: string[];
  status: 'open' | 'refund_pending' | 'resolved_allocated' | 'resolved_wallet_credited' | 'resolved_refunded' | 'resolved_conflict' | 'resolved_dismissed';
  maskedBankReference: string;
  resolutionNote?: string;
  resolvedBy?: string;
  resolvedAt?: Date;
  createdAt: Date;
  updatedAt: Date;
}
export interface BillingSyncCheckpoint extends Entity {
  provider: 'sepay';
  merchantId: string;
  environment: 'sandbox' | 'pilot' | 'production';
  lastSyncedAt: Date;
  windowStartAt?: Date;
  windowEndAt?: Date;
  resumePage?: number;
  lastTransactionDate?: string;
  lastExternalId?: string;
  consecutiveFailures: number;
  lastError?: string;
  updatedAt: Date;
}
export interface BannerImpression extends Entity {
  actorKey: string;
  campaignId: string;
  campaignVersion: number;
  dayKeyVn: string;
  count: number;
  updatedAt: Date;
  purgeAt: Date;
}
export interface CouponRecord extends Entity {
  name: string;
  discountType: 'percent_bps' | 'fixed_vnd';
  discountValue: number;
  maxDiscountVnd?: number;
  minOrderVnd: number;
  allowedPlans: PlanCode[];
  allowedCycles: BillingCycle[];
  maxTotalRedemptions: number;
  maxPerAccountRedemptions: number;
  activeRedemptions: number;
  startsAt: Date;
  endsAt: Date;
  status: 'active' | 'paused' | 'archived';
  createdBy: string;
  createdAt: Date;
  updatedAt: Date;
}
export interface CouponCodeRecord extends Entity {
  couponId: string;
  codeNormalized: string;
  status: 'active' | 'disabled';
  createdAt: Date;
}
export interface CouponRedemption extends Entity {
  couponId: string;
  codeNormalized: string;
  billingAccountId: string;
  orderId: string;
  status: 'held' | 'redeemed' | 'released';
  discountVnd: number;
  expiresAt: Date;
  createdAt: Date;
  updatedAt: Date;
}
export interface BannerCampaign extends Entity {
  placement: 'home' | 'pricing' | 'dashboard';
  title: { vi: string; en: string };
  body: { vi: string; en: string };
  ctaLabel: { vi: string; en: string };
  ctaPath: string;
  imageUrl?: string;
  couponId?: string;
  audiencePlans: PlanCode[];
  audienceLocales: Array<'vi' | 'en'>;
  priority: number;
  frequencyCapPerDay: number;
  startsAt: Date;
  endsAt: Date;
  status: 'draft' | 'scheduled' | 'active' | 'archived';
  version: number;
  createdBy: string;
  updatedBy: string;
  createdAt: Date;
  updatedAt: Date;
}
export interface BannerDismissal extends Entity {
  actorKey: string;
  campaignId: string;
  campaignVersion: number;
  dismissedAt: Date;
  purgeAt: Date;
}
export interface RefundCase extends Entity {
  caseCode: string;
  billingAccountId: string;
  orderId?: string;
  paymentReviewCaseId?: string;
  movementId?: string;
  kind: 'order_refund' | 'duplicate_charge' | 'unallocated_payment' | 'deposit_refund';
  requestedBy: string;
  reason: string;
  requestedAmountVnd: number;
  approvedAmountVnd?: number;
  walletRefundVnd?: number;
  bankRefundVnd?: number;
  addonUnitsToRevoke?: number;
  addonRevokedUnits?: number;
  status: 'submitted' | 'verifying' | 'approved' | 'rejected' | 'preparing_payout' | 'refunded' | 'needs_reconciliation';
  reviewedBy?: string;
  approvedBy?: string;
  payoutBy?: string;
  maskedBankReference?: string;
  rejectionReason?: string;
  timeline: Array<{ status: string; at: Date; actor: string; note?: string }>;
  version: number;
  createdAt: Date;
  updatedAt: Date;
}
export interface VerifiedBankAccount extends Entity {
  billingAccountId: string;
  bankCode: string;
  bankName: string;
  accountMasked: string;
  holderName: string;
  detailsSealed: Sealed;
  status: 'pending_verification' | 'verified' | 'revoked';
  verifiedAt?: Date;
  verifiedBy?: string;
  createdBy: string;
  createdAt: Date;
  updatedAt: Date;
}
export interface WithdrawalRequest extends Entity {
  withdrawalCode: string;
  billingAccountId: string;
  walletId: string;
  idempotencyKey: string;
  amountVnd: number;
  feeVnd: number;
  netVnd: number;
  dayKeyVn: string;
  bankAccountId: string;
  destinationMasked: string;
  destinationSnapshotSealed: Sealed;
  holdId?: string;
  transferCode?: string;
  bankReference?: string;
  transferReferenceSubmittedAt?: Date;
  actualPaidVnd?: number;
  reconciledMovementId?: string;
  returnMovementId?: string;
  returnMovementReference?: string;
  receiptSealed?: Sealed;
  status: 'submitted' | 'under_review' | 'cancelled' | 'rejected' | 'approved' | 'transferring' | 'reconciling' | 'paid' | 'failed' | 'payout_returned';
  requestedBy: string;
  reviewedBy?: string;
  approvedBy?: string;
  transferBy?: string;
  reconciledBy?: string;
  rejectionReason?: string;
  timeline: Array<{ status: string; at: Date; actor: string; note?: string }>;
  version: number;
  createdAt: Date;
  updatedAt: Date;
}

/* ============ DOCS 24: NOTIFICATION HUB ============ */
export interface NotificationOutboxRecord extends Entity {
  eventId: string;
  type: string;
  category: 'quota' | 'billing' | 'refund' | 'withdrawal' | 'security' | 'system';
  scope: 'personal' | 'org' | 'internal';
  orgId?: string;
  billingAccountId?: string;
  recipientUserIds: string[];
  title: { vi: string; en: string };
  body: { vi: string; en: string };
  actionPath?: string;
  metadata: Record<string, string | number | boolean>;
  status: 'pending' | 'dispatched';
  createdAt: Date;
  dispatchedAt?: Date;
  purgeAt: Date;
}
export interface NotificationRecord extends Entity {
  eventId: string;
  type: string;
  category: 'quota' | 'billing' | 'refund' | 'withdrawal' | 'security' | 'system';
  scope: 'personal' | 'org' | 'internal';
  orgId?: string;
  billingAccountId?: string;
  title: { vi: string; en: string };
  body: { vi: string; en: string };
  actionPath?: string;
  metadata: Record<string, string | number | boolean>;
  createdAt: Date;
  purgeAt: Date;
}
export interface NotificationRecipient extends Entity {
  eventId: string;
  notificationId: string;
  recipientId: string;
  channel: 'in_app';
  sequence: number;
  orgId?: string;
  category: NotificationRecord['category'];
  readAt?: Date;
  createdAt: Date;
  purgeAt: Date;
}

export interface Collections {
  workspaces: Entity & { ownerId: string; name: string; createdAt: Date };
  users: User; password_credentials: PasswordCredential; role_assignments: RoleAssignment;
  mfa_factors: TotpFactor; recovery_codes: RecoveryCode; action_tokens: ActionToken;
  invitations: Invitation; portal_sessions: PortalSession; browser_bindings: BrowserBinding;
  portal_login_transactions: PortalLogin; authentication_transactions: AuthenticationTransaction;
  google_login_transactions: GoogleLogin;
  client_policies: ClientPolicy; oidc_objects: OidcObject; revoked_grants: RevokedGrant;
  audit_events: AuditEvent; grant_revocation_outbox: AuditEvent; mail_outbox: MailJob; rate_limit_buckets: RateBucket;
  external_identities: ExternalIdentity; webauthn_credentials: WebauthnCredential;
  webauthn_challenges: WebauthnChallenge; recovery_requests: RecoveryRequest;
  system_state: SystemState; migrations: MigrationRecord;
  identity_import_manifests: IdentityImportManifest;
  mcp_tokens: McpToken;
  mcp_oauth_clients: McpOAuthClient;
  mcp_oauth_requests: McpOAuthRequest;
  mcp_oauth_codes: McpOAuthCode;
  mcp_oauth_refresh_tokens: McpOAuthRefreshToken;
  telegram_bot_config: TelegramBotConfig;
  ai_assistant_config: AiAssistantConfig;
  ai_usage_events: AiUsageEvent;
  ai_subject_controls: AiSubjectControl;
  general_settings_versions: GeneralSettingsVersion;
  general_settings_state: GeneralSettingsState;
  organizations: Organization;
  org_memberships: OrgMembership;
  org_invitations: OrgInvitation;
  org_domains: OrgDomain;
  org_identity_connections: OrgIdentityConnection;
  enterprise_idp_transactions: EnterpriseIdpTransaction;
  org_groups: OrgGroup;
  scim_connectors: ScimConnector;
  scim_user_links: ScimUserLink;
  plan_catalog_versions: PlanCatalogVersion;
  billing_accounts: BillingAccount;
  subscriptions: SubscriptionRecord;
  addon_grants: AddonGrant;
  quota_reservations: QuotaReservation;
  quota_alert_states: QuotaAlertState;
  mau_monthly_users: MauMonthlyUser;
  wallets: WalletRecord;
  wallet_holds: WalletHold;
  ledger_journals: LedgerJournal;
  billing_quotes: BillingQuote;
  billing_orders: BillingOrder;
  payment_intents: PaymentIntent;
  payment_provider_events: PaymentProviderEvent;
  bank_movements: BankMovement;
  bank_movement_aliases: BankMovementAlias;
  payment_review_cases: PaymentReviewCase;
  billing_sync_checkpoints: BillingSyncCheckpoint;
  coupons: CouponRecord;
  coupon_codes: CouponCodeRecord;
  coupon_redemptions: CouponRedemption;
  banner_campaigns: BannerCampaign;
  banner_dismissals: BannerDismissal;
  banner_impressions: BannerImpression;
  refund_cases: RefundCase;
  verified_bank_accounts: VerifiedBankAccount;
  withdrawal_requests: WithdrawalRequest;
  notification_outbox: NotificationOutboxRecord;
  notifications: NotificationRecord;
  notification_recipients: NotificationRecipient;
}
