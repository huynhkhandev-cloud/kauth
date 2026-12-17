import { createHash } from 'node:crypto';
import { MongoError, MongoNetworkError, MongoServerError, MongoServerSelectionError, type Db, type IndexDescription, type IndexDescriptionInfo } from 'mongodb';
import { StartupError } from '../common/startup-error.js';
import type { MigrationRecord } from './entities.js';

const unique = (key: Record<string, 1 | -1>, name: string): IndexDescription => ({ key, name, unique: true });
const ttl: IndexDescription = { key: { purgeAt: 1 }, name: 'purge_expired', expireAfterSeconds: 0 };
export const INITIAL_INDEXES: Record<string, IndexDescription[]> = {
  users: [unique({ subject: 1 }, 'subject_unique'), unique({ emailNormalized: 1 }, 'email_unique'), { key: { status: 1, _id: 1 }, name: 'status_page' }],
  password_credentials: [unique({ userId: 1 }, 'user_unique')],
  role_assignments: [unique({ userId: 1, role: 1, scope: 1 }, 'assignment_unique'), { key: { role: 1, userId: 1 }, name: 'role_users' }],
  mfa_factors: [{ key: { userId: 1, type: 1 }, name: 'active_totp_unique', unique: true, partialFilterExpression: { status: 'active' } }, { key: { userId: 1, status: 1 }, name: 'user_status' }],
  recovery_codes: [unique({ digest: 1 }, 'digest_unique'), { key: { userId: 1, usedAt: 1 }, name: 'user_codes' }],
  action_tokens: [unique({ digest: 1 }, 'digest_unique'), { key: { userId: 1, purpose: 1 }, name: 'user_purpose' }, ttl],
  invitations: [unique({ digest: 1 }, 'digest_unique'), { key: { emailNormalized: 1 }, name: 'pending_email_unique', unique: true, partialFilterExpression: { status: 'pending' } }, ttl],
  browser_bindings: [unique({ digest: 1 }, 'digest_unique'), ttl],
  portal_login_transactions: [unique({ digest: 1 }, 'digest_unique'), ttl],
  portal_sessions: [unique({ digest: 1 }, 'digest_unique'), { key: { userId: 1, revokedAt: 1 }, name: 'user_sessions' }, { key: { sid: 1 }, name: 'provider_session' }, ttl],
  authentication_transactions: [unique({ uidDigest: 1 }, 'interaction_unique'), { key: { userId: 1 }, name: 'user_transactions' }, ttl],
  client_policies: [unique({ clientId: 1 }, 'client_unique')],
  oidc_objects: [unique({ kind: 1, idDigest: 1 }, 'model_identifier_unique'), { key: { grantIdDigest: 1, kind: 1 }, name: 'grant_models' }, { key: { accountId: 1, kind: 1 }, name: 'account_models' }, { key: { kind: 1, uidDigest: 1 }, name: 'session_uid_unique', unique: true, partialFilterExpression: { uidDigest: { $type: 'string' } } }, { key: { kind: 1, userCodeDigest: 1 }, name: 'user_code_unique', unique: true, partialFilterExpression: { userCodeDigest: { $type: 'string' } } }, ttl],
  revoked_grants: [unique({ grantIdDigest: 1 }, 'grant_unique'), ttl],
  audit_events: [unique({ eventId: 1 }, 'event_unique'), { key: { at: -1, _id: -1 }, name: 'audit_time' }, { key: { actor: 1, at: -1 }, name: 'actor_time' }, ttl],
  mail_outbox: [unique({ eventId: 1 }, 'event_unique'), { key: { status: 1, nextAttemptAt: 1, leaseUntil: 1 }, name: 'dispatch_queue' }, ttl],
  rate_limit_buckets: [unique({ tracker: 1, window: 1 }, 'bucket_unique'), ttl],
  external_identities: [unique({ issuer: 1, subject: 1 }, 'issuer_subject_unique')],
  webauthn_credentials: [unique({ credentialId: 1 }, 'credential_unique'), { key: { userId: 1 }, name: 'user_credentials' }],
  webauthn_challenges: [unique({ digest: 1 }, 'digest_unique'), ttl],
  recovery_requests: [{ key: { userId: 1, status: 1 }, name: 'user_recovery' }],
  system_state: [], migrations: [],
};

export const MIGRATION_ID = '0001_identity_foundation';
export const MIGRATION_CHECKSUM = createHash('sha256').update(JSON.stringify(INITIAL_INDEXES)).digest('hex');
const GOOGLE_INDEXES: Record<string, IndexDescription[]> = {
  google_login_transactions: [unique({ digest: 1 }, 'state_unique'), { key: { completionDigest: 1 }, name: 'completion_unique', unique: true, partialFilterExpression: { completionDigest: { $type: 'string' } } }, ttl],
  external_identities: [{ key: { userId: 1, issuer: 1 }, name: 'user_issuer' }],
};
const IDENTITY_IMPORT_INDEXES: Record<string, IndexDescription[]> = {
  identity_import_manifests: [{ key: { appliedAt: -1, _id: -1 }, name: 'manifest_history' }],
  external_identities: [{ key: { manifestId: 1 }, name: 'identity_manifest' }],
};
const MFA_LIFECYCLE_INDEXES: Record<string, IndexDescription[]> = {
  mfa_factors: [
    { key: { expiresAt: 1 }, name: 'purge_pending_enrollments', expireAfterSeconds: 0, partialFilterExpression: { status: 'pending' } },
    { key: { updatedAt: 1 }, name: 'purge_revoked_factors', expireAfterSeconds: 86400, partialFilterExpression: { status: 'revoked' } },
  ],
};
const GRANT_AUDIT_INDEXES: Record<string, IndexDescription[]> = {
  grant_revocation_outbox: [{ key: { at: 1, _id: 1 }, name: 'pending_by_time' }, ttl],
  portal_sessions: [{ key: { grantIds: 1 }, name: 'session_grants' }],
};
const PERSONAL_APPLICATION_INDEXES: Record<string, IndexDescription[]> = {
  workspaces: [{ key: { ownerId: 1, _id: 1 }, name: 'owner_workspaces' }],
  client_policies: [
    { key: { ownerId: 1, clientId: 1 }, name: 'owner_clients' },
    { key: { ownerId: 1, workspaceId: 1, clientId: 1 }, name: 'workspace_clients' },
  ],
};
const ENTERPRISE_COMMERCE_HUB_INDEXES: Record<string, IndexDescription[]> = {
  client_policies: [
    { key: { orgId: 1, clientId: 1 }, name: 'org_clients' },
  ],
  audit_events: [
    { key: { orgId: 1, orgSeq: 1 }, name: 'org_audit_sequence', unique: true, partialFilterExpression: { orgId: { $type: 'string' }, orgSeq: { $type: 'number' } } },
  ],
  general_settings_versions: [unique({ version: 1 }, 'version_unique')],
  general_settings_state: [],
  organizations: [unique({ slugNormalized: 1 }, 'slug_unique')],
  org_memberships: [
    unique({ orgId: 1, userId: 1 }, 'org_user_unique'),
    { key: { userId: 1, status: 1 }, name: 'user_memberships' },
  ],
  org_invitations: [
    unique({ digest: 1 }, 'org_invite_digest_unique'),
    { key: { orgId: 1, emailNormalized: 1 }, name: 'org_pending_invite_unique', unique: true, partialFilterExpression: { status: 'pending' } },
    ttl,
  ],
  org_domains: [
    unique({ domainNormalized: 1 }, 'domain_unique'),
    { key: { orgId: 1, status: 1 }, name: 'org_domains_status' },
  ],
  org_identity_connections: [{ key: { orgId: 1, status: 1 }, name: 'org_idp_status' }],
  enterprise_idp_transactions: [
    unique({ digest: 1 }, 'enterprise_idp_state_unique'),
    { key: { completionDigest: 1 }, name: 'enterprise_idp_completion_unique', unique: true, partialFilterExpression: { completionDigest: { $type: 'string' } } },
    ttl,
  ],
  org_groups: [
    { key: { orgId: 1, displayName: 1 }, name: 'org_group_name_unique', unique: true },
  ],
  scim_connectors: [
    unique({ secretDigest: 1 }, 'scim_secret_unique'),
    { key: { orgId: 1, status: 1 }, name: 'org_scim_connectors' },
  ],
  scim_user_links: [
    { key: { orgId: 1, connectorId: 1, externalId: 1 }, name: 'scim_external_unique', unique: true, partialFilterExpression: { deleted: false } },
    { key: { orgId: 1, userName: 1 }, name: 'scim_username_unique', unique: true, partialFilterExpression: { deleted: false } },
    { key: { orgId: 1, userId: 1, deleted: 1 }, name: 'scim_org_user' },
  ],
  plan_catalog_versions: [unique({ planVersion: 1 }, 'plan_version_unique')],
  billing_accounts: [unique({ ownerType: 1, ownerId: 1 }, 'billing_owner_unique')],
  subscriptions: [
    unique({ billingAccountId: 1 }, 'subscription_account_unique'),
    { key: { planCode: 1, currentPeriodEnd: 1 }, name: 'subscription_renewal_due' },
  ],
  addon_grants: [
    unique({ orderId: 1, orderLineKey: 1 }, 'addon_order_line_unique'),
    { key: { billingAccountId: 1, bucket: 1, status: 1, expiresAt: 1 }, name: 'account_bucket_addons' },
  ],
  quota_reservations: [
    unique({ billingAccountId: 1, bucket: 1, operationKey: 1 }, 'quota_reservation_unique'),
    ttl,
  ],
  quota_alert_states: [unique({ billingAccountId: 1, bucket: 1, windowKey: 1 }, 'quota_alert_window_unique')],
  mau_monthly_users: [unique({ billingAccountId: 1, monthUtc: 1, userId: 1 }, 'mau_month_user_unique')],
  wallets: [unique({ billingAccountId: 1 }, 'wallet_account_unique')],
  wallet_holds: [
    unique({ billingAccountId: 1, purpose: 1, referenceId: 1 }, 'wallet_hold_ref_unique'),
    { key: { walletId: 1, status: 1 }, name: 'wallet_active_holds' },
  ],
  ledger_journals: [
    unique({ sourceKey: 1 }, 'ledger_source_unique'),
    { key: { billingAccountId: 1, createdAt: -1 }, name: 'account_ledger_time' },
  ],
  billing_quotes: [{ key: { billingAccountId: 1, createdAt: -1 }, name: 'account_quotes' }, ttl],
  billing_orders: [
    unique({ orderCode: 1 }, 'order_code_unique'),
    unique({ billingAccountId: 1, idempotencyKey: 1 }, 'order_idempotency_unique'),
    { key: { billingAccountId: 1, targetPeriodKey: 1 }, name: 'renewal_period_unique', unique: true, partialFilterExpression: { kind: 'subscription_renewal', targetPeriodKey: { $type: 'string' }, status: { $in: ['awaiting_payment', 'paid'] } } },
    { key: { billingAccountId: 1, createdAt: -1, _id: -1 }, name: 'account_orders_time' },
    { key: { status: 1, expiresAt: 1 }, name: 'orders_expiry_due' },
  ],
  payment_intents: [
    unique({ paymentCode: 1 }, 'payment_code_unique'),
    unique({ orderId: 1 }, 'payment_order_unique'),
  ],
  payment_provider_events: [
    unique({ provider: 1, merchantId: 1, environment: 1, externalEventId: 1 }, 'provider_event_unique'),
    { key: { status: 1, receivedAt: 1 }, name: 'provider_event_pending' },
  ],
  bank_movements: [
    { key: { provider: 1, merchantId: 1, environment: 1, bankAccountNormalized: 1, bankReference: 1, direction: 1 }, name: 'bank_movement_unique', unique: true, partialFilterExpression: { missingBankReference: false } },
    { key: { allocationStatus: 1, occurredAt: -1 }, name: 'movement_allocation' },
    { key: { direction: 1, bankReference: 1 }, name: 'movement_direction_ref' },
  ],
  bank_movement_aliases: [
    unique({ provider: 1, merchantId: 1, environment: 1, sourceKind: 1, externalId: 1 }, 'movement_alias_unique'),
  ],
  payment_review_cases: [
    unique({ caseCode: 1 }, 'review_case_code_unique'),
    unique({ movementId: 1 }, 'review_movement_unique'),
  ],
  billing_sync_checkpoints: [
    unique({ provider: 1, merchantId: 1, environment: 1 }, 'billing_sync_checkpoint_unique'),
  ],
  coupons: [{ key: { status: 1, startsAt: 1, endsAt: 1 }, name: 'coupon_active_window' }],
  coupon_codes: [unique({ codeNormalized: 1 }, 'coupon_code_unique')],
  coupon_redemptions: [
    unique({ orderId: 1 }, 'redemption_order_unique'),
    { key: { couponId: 1, billingAccountId: 1, status: 1 }, name: 'coupon_account_redemptions' },
  ],
  banner_campaigns: [{ key: { placement: 1, status: 1, priority: -1 }, name: 'banner_placement_active' }],
  banner_dismissals: [unique({ actorKey: 1, campaignId: 1, campaignVersion: 1 }, 'banner_dismissal_unique'), ttl],
  banner_impressions: [unique({ actorKey: 1, campaignId: 1, campaignVersion: 1, dayKeyVn: 1 }, 'banner_impression_day_unique'), ttl],
  refund_cases: [
    unique({ caseCode: 1 }, 'refund_case_code_unique'),
    { key: { billingAccountId: 1, createdAt: -1 }, name: 'account_refunds' },
    { key: { orderId: 1, status: 1 }, name: 'order_refunds' },
    { key: { movementId: 1, status: 1 }, name: 'movement_refunds' },
  ],
  verified_bank_accounts: [{ key: { billingAccountId: 1, status: 1 }, name: 'account_banks' }],
  withdrawal_requests: [
    unique({ withdrawalCode: 1 }, 'withdrawal_code_unique'),
    unique({ billingAccountId: 1, idempotencyKey: 1 }, 'withdrawal_idempotency_unique'),
    { key: { transferCode: 1 }, name: 'withdrawal_transfer_code_unique', unique: true, partialFilterExpression: { transferCode: { $type: 'string' } } },
    { key: { bankReference: 1 }, name: 'withdrawal_bank_ref_unique', unique: true, partialFilterExpression: { bankReference: { $type: 'string' } } },
    { key: { billingAccountId: 1, dayKeyVn: 1, status: 1 }, name: 'withdrawal_daily_limit' },
  ],
  notification_outbox: [unique({ eventId: 1 }, 'notif_outbox_event_unique'), { key: { status: 1, createdAt: 1 }, name: 'notif_outbox_pending' }, ttl],
  notifications: [unique({ eventId: 1 }, 'notif_event_unique'), ttl],
  notification_recipients: [
    unique({ eventId: 1, recipientId: 1, channel: 1 }, 'notif_recipient_dedupe_unique'),
    unique({ recipientId: 1, sequence: 1 }, 'notif_recipient_seq_unique'),
    { key: { recipientId: 1, readAt: 1, sequence: -1 }, name: 'notif_recipient_unread' },
    ttl,
  ],
};
export const MIGRATIONS = [
  { id: MIGRATION_ID, checksum: MIGRATION_CHECKSUM, indexes: INITIAL_INDEXES },
  { id: '0002_google_federation', checksum: createHash('sha256').update(JSON.stringify(GOOGLE_INDEXES)).digest('hex'), indexes: GOOGLE_INDEXES },
  { id: '0003_identity_import_manifests', checksum: createHash('sha256').update(JSON.stringify(IDENTITY_IMPORT_INDEXES)).digest('hex'), indexes: IDENTITY_IMPORT_INDEXES },
  { id: '0004_mfa_factor_lifecycle', checksum: createHash('sha256').update(JSON.stringify(MFA_LIFECYCLE_INDEXES)).digest('hex'), indexes: MFA_LIFECYCLE_INDEXES },
  { id: '0005_grant_revocation_audit', checksum: createHash('sha256').update(JSON.stringify(GRANT_AUDIT_INDEXES)).digest('hex'), indexes: GRANT_AUDIT_INDEXES },
  { id: '0006_personal_applications', checksum: createHash('sha256').update(JSON.stringify(PERSONAL_APPLICATION_INDEXES)).digest('hex'), indexes: PERSONAL_APPLICATION_INDEXES },
  { id: '0007_enterprise_commerce_hub', checksum: createHash('sha256').update(JSON.stringify(ENTERPRISE_COMMERCE_HUB_INDEXES)).digest('hex'), indexes: ENTERPRISE_COMMERCE_HUB_INDEXES },
];

const requiredCollections = new Map<string, IndexDescription[]>();
for (const migration of MIGRATIONS) {
  for (const [name, indexes] of Object.entries(migration.indexes)) {
    requiredCollections.set(name, [...(requiredCollections.get(name) ?? []), ...indexes]);
  }
}

// Operation labels come from this catalog. Driver messages can include URIs and document values.
class MigrationCommandError extends StartupError {}

function databaseFailure(operation: string, error: unknown): never {
  if (!(error instanceof MongoError)) throw error;
  const serverCode = Number.isSafeInteger(error.code) ? ` (MongoDB code ${error.code})` : '';
  const failure = `Could not ${operation}${serverCode}.`;
  if (error.code === 13) throw new MigrationCommandError('migration_permission_denied', `${failure} Check the migration user's permissions on the selected database.`);
  if (error.code === 18) throw new MigrationCommandError('migration_authentication_failed', `${failure} Check the MongoDB credentials and authentication database.`);
  if (error instanceof MongoNetworkError || error instanceof MongoServerSelectionError) {
    throw new MigrationCommandError('mongodb_connection_failed', `${failure} Check connectivity to the replica-set primary.`);
  }
  throw new MigrationCommandError('migration_command_failed', `${failure} Review the MongoDB diagnostic for this operation.`);
}

async function readMigrationHistory(db: Db, signal?: AbortSignal) {
  const records = await db.collection<MigrationRecord>('migrations').find(
    { _id: { $in: MIGRATIONS.map(({ id }) => id) } }, { projection: { checksum: 1, appliedAt: 1 }, signal },
  ).toArray().catch((error: unknown) => databaseFailure('read the migrations collection', error));
  return {
    databaseName: db.databaseName,
    migrations: MIGRATIONS.map((migration) => {
      const record = records.find((entry) => entry._id === migration.id);
      const state = !record ? 'pending' : record.checksum === migration.checksum ? 'applied' : 'checksum_mismatch';
      return { id: migration.id, state, appliedAt: record?.appliedAt instanceof Date ? record.appliedAt : undefined };
    }),
  };
}

function checksumMismatch(id: string): StartupError {
  return new StartupError('migration_checksum_mismatch', `Migration ${id} differs from the applied checksum. Review migration history before proceeding.`);
}

function missingCollection(name: string): StartupError {
  return new StartupError('database_collection_missing', `Required collection ${name} is missing. Review the target database and its migration history.`);
}

async function existingCollections(db: Db, signal?: AbortSignal, name?: string): Promise<Set<string>> {
  // Some Atlas deployments accept only a literal name in listCollections filters.
  const rows = await db.listCollections(name ? { name } : {}, { nameOnly: false, signal }).toArray()
    .catch((error: unknown) => databaseFailure('list the migration collections', error));
  const names = new Set<string>();
  for (const { name, type, options } of rows) {
    if (!requiredCollections.has(name)) continue;
    if (type !== 'collection' || (options?.collation?.locale ?? 'simple') !== 'simple') {
      throw new StartupError('database_collection_mismatch', `K-SSO requires an ordinary collection with simple collation for ${name}.`);
    }
    if (options?.capped || options?.expireAfterSeconds !== undefined) {
      throw new StartupError('database_collection_mismatch', `Collection ${name} has a size cap or collection-wide expiry. Review its retention settings before migration.`);
    }
    names.add(name);
  }
  return names;
}

async function readIndexes(db: Db, name: string, signal?: AbortSignal): Promise<IndexDescriptionInfo[]> {
  try {
    // The pinned driver forwards these options to its abortable ListIndexesCursor.
    const options = { full: true as const, signal };
    const indexes = await db.collection(name).indexes(options);
    if (indexes.length) {
      // Additional query indexes are compatible. TTL indexes change how long data survives.
      const expected = requiredCollections.get(name)!;
      for (const index of indexes) {
        if (index.expireAfterSeconds === undefined) continue;
        if (!expected.some((definition) => definition.name === index.name && definition.expireAfterSeconds !== undefined)) {
          throw new StartupError('database_retention_mismatch', `Collection ${name} has a TTL index outside the migration catalog. Review its retention settings.`);
        }
      }
      return indexes;
    }
  } catch (error) {
    if (!(error instanceof MongoServerError && error.code === 26)) databaseFailure(`list indexes on ${name}`, error);
  }
  // Every ordinary K-SSO collection has at least the implicit _id index.
  throw missingCollection(name);
}

function matchesDefinition(definition: IndexDescription, actual: IndexDescriptionInfo): boolean {
  const key = definition.key instanceof Map ? Object.fromEntries(definition.key) : definition.key;
  return JSON.stringify(actual.key) === JSON.stringify(key)
    && Boolean(actual.unique) === Boolean(definition.unique) && Boolean(actual.sparse) === Boolean(definition.sparse)
    && Boolean(actual.hidden) === Boolean(definition.hidden) && actual.prepareUnique !== true
    && actual.expireAfterSeconds === definition.expireAfterSeconds
    && JSON.stringify(actual.partialFilterExpression) === JSON.stringify(definition.partialFilterExpression)
    && (actual.collation?.locale ?? 'simple') === (definition.collation?.locale ?? 'simple');
}

function hasRequiredIndex(name: string, definition: IndexDescription, current: IndexDescriptionInfo[]): boolean {
  const named = current.find((index) => index.name === definition.name);
  if (named) {
    if (matchesDefinition(definition, named)) return true;
    throw new StartupError('database_index_mismatch', `Required index ${name}.${definition.name} has an incompatible definition. Review the controlled migration workflow.`);
  }
  if (current.some((index) => matchesDefinition(definition, index))) {
    throw new StartupError('database_index_mismatch', `The definition of ${name}.${definition.name} exists under a different name. Review the collection's indexes before migration.`);
  }
  return false;
}

async function validateUniqueIndex(db: Db, name: string, definition: IndexDescription): Promise<void> {
  const fields = definition.key instanceof Map ? [...definition.key.keys()] : Object.keys(definition.key);
  // All unique keys in this catalog are scalar. A missing key participates as
  // null in a non-sparse index. The server compares compound keys and BSON types.
  const groupKey = Object.fromEntries(fields.map((field, i) => [`k${i}`, { $ifNull: [`$${field}`, null] }]));
  const arrayFields = fields.map((_, i) => ({ $isArray: `$_id.k${i}` }));
  const conflicts = await db.collection(name).aggregate([
    ...(definition.partialFilterExpression ? [{ $match: definition.partialFilterExpression }] : []),
    { $group: { _id: groupKey, count: { $sum: 1 } } },
    { $match: { $or: [{ count: { $gt: 1 } }, { $expr: { $or: arrayFields } }] } },
    { $limit: 1 }, { $count: 'conflicts' },
  ], { allowDiskUse: true }).toArray().catch((error: unknown) => databaseFailure(`check unique keys for ${name}.${definition.name}`, error));
  if (conflicts.length) {
    throw new StartupError('migration_unique_conflict', `Review duplicate or array-valued keys for ${name}.${definition.name} before applying migrations.`);
  }
}

async function assertCatalog(db: Db, signal?: AbortSignal): Promise<void> {
  const collections = await existingCollections(db, signal);
  for (const [name, expected] of requiredCollections) {
    if (!collections.has(name)) throw missingCollection(name);
    const current = await readIndexes(db, name, signal);
    for (const definition of expected) {
      if (!hasRequiredIndex(name, definition, current)) {
        throw new StartupError('database_index_mismatch', `Required index ${name}.${definition.name} is missing. Review the controlled migration workflow.`);
      }
    }
  }
}

export async function migrationStatus(db: Db) {
  const history = await readMigrationHistory(db);
  try {
    await assertCatalog(db);
    return { ...history, catalog: { ready: true } };
  } catch (error) {
    if (!(error instanceof StartupError) || error instanceof MigrationCommandError) throw error;
    return { ...history, catalog: { ready: false, code: error.code, message: error.message } };
  }
}

export async function migrate(db: Db) {
  const history = await readMigrationHistory(db);
  const mismatch = history.migrations.find((entry) => entry.state === 'checksum_mismatch');
  if (mismatch) throw checksumMismatch(mismatch.id);
  const pendingHistory = new Set(history.migrations.filter((entry) => entry.state === 'pending').map((entry) => entry.id));
  const collections = await existingCollections(db);
  const existingIndexes = new Map<string, Set<string>>();
  async function inspect(name: string): Promise<void> {
    const current = await readIndexes(db, name);
    for (const definition of requiredCollections.get(name)!) {
      if (!hasRequiredIndex(name, definition, current) && definition.unique) await validateUniqueIndex(db, name, definition);
    }
    existingIndexes.set(name, new Set(current.map((index) => index.name).filter((indexName) => typeof indexName === 'string')));
  }
  for (const name of collections) await inspect(name);
  for (const migration of MIGRATIONS) {
    // A new TTL index can make existing expired records eligible for cleanup.
    for (const [name, indexes] of Object.entries(migration.indexes)) {
      if (!collections.has(name)) {
        try { await db.createCollection(name); }
        catch (error) {
          if (!(error instanceof MongoServerError && error.code === 48)) databaseFailure(`create collection ${name} for ${migration.id}`, error);
        }
        // Validate the namespace now present, including data or indexes supplied by a concurrent creator.
        if (!(await existingCollections(db, undefined, name)).has(name)) throw missingCollection(name);
        await inspect(name);
        collections.add(name);
      }
      const present = existingIndexes.get(name)!;
      const missing = indexes.filter((index) => index.name === undefined || !present.has(index.name));
      if (missing.length) {
        try { await db.collection(name).createIndexes(missing); }
        catch (error) {
          if (error instanceof MongoServerError) {
            if (error.code === 11000) throw new StartupError('migration_unique_conflict', `MongoDB found conflicting unique keys while indexing ${name}. Review the data before retrying.`);
            if (error.codeName === 'IndexOptionsConflict' || error.codeName === 'IndexKeySpecsConflict') {
              throw new StartupError('database_index_mismatch', `MongoDB reported a conflicting index on ${name}. Review its index definitions before retrying.`);
            }
          }
          databaseFailure(`create indexes on ${name} for ${migration.id}`, error);
        }
      }
    }
    if (!pendingHistory.has(migration.id)) continue;
    const recorded = await db.collection<MigrationRecord>('migrations').findOneAndUpdate(
      { _id: migration.id }, { $setOnInsert: { appliedAt: new Date(), checksum: migration.checksum } },
      { upsert: true, returnDocument: 'after' },
    ).catch((error: unknown) => databaseFailure(`record migration ${migration.id}`, error));
    if (recorded?.checksum !== migration.checksum) throw checksumMismatch(migration.id);
  }
  return assertMigrated(db);
}

export async function assertMigrated(db: Db, signal?: AbortSignal) {
  const history = await readMigrationHistory(db, signal);
  for (const entry of history.migrations) {
    if (entry.state === 'pending') throw new StartupError('database_migrations_required', `Migration ${entry.id} is missing. From api/, review npm run operator -- db:status, then use npm run operator -- db:migrate --confirm-database NAME with the reviewed database name.`);
    if (entry.state === 'checksum_mismatch') throw checksumMismatch(entry.id);
  }
  await assertCatalog(db, signal);
  return { ...history, catalog: { ready: true } };
}
