import { financeFilter, financePage, type FinancePageQuery } from './finance-page.js';
import { Injectable, Logger } from '@nestjs/common';
import { createHash, createHmac, randomBytes, randomUUID, timingSafeEqual } from 'node:crypto';
import type { ClientSession } from 'mongodb';
import { z } from 'zod';
import { AuditService } from '../audit/audit.service.js';
import { AuthorizationService } from '../authorization/authorization.service.js';
import { ApiError, isDuplicate } from '../common/errors.js';
import { Settings } from '../config/settings.js';
import { Database } from '../database/database.service.js';
import type {
  BankMovement,
  PaymentProviderEvent,
  PaymentReviewCase,
  RefundCase,
} from '../database/entities.js';
import { NotificationsService } from '../notifications/notifications.service.js';
import type { Principal } from '../portal/sessions.service.js';
import { KeyringService } from '../security/keyring.service.js';
import { currentUtcMonthWindow } from './catalog.js';
import { assertSubscriptionOrderSettleable, CommerceService } from './commerce.service.js';
import { encodeTimeIdCursor, LedgerService, parseTimeIdCursor } from './ledger.service.js';

const WEBHOOK_MAX_SKEW_SECONDS = 300;
const SEPAY_SYNC_OVERLAP_MS = 15 * 60 * 1000;
const SEPAY_SYNC_DEFAULT_LOOKBACK_MS = 24 * 3_600_000;
const SEPAY_SYNC_PAGE_SIZE = 100;
const MOVEMENT_DATE_CONFLICT_TOLERANCE_MS = 24 * 3_600_000;
const VIETNAM_OFFSET_MS = 7 * 3_600_000;

export const sepayWebhookPayloadSchema = z.object({
  id: z.union([z.number().int(), z.string().min(1)]),
  gateway: z.string().trim().min(1).max(64).default('unknown'),
  transactionDate: z.string().trim().min(1).max(64),
  accountNumber: z.string().trim().min(1).max(64),
  subAccount: z.string().trim().max(64).nullable().optional(),
  va: z.string().trim().max(64).nullable().optional(),
  code: z.string().trim().max(128).nullable().optional(),
  content: z.string().max(1024).default(''),
  transferType: z.enum(['in', 'out']),
  transferAmount: z.coerce.number().int().positive(),
  referenceCode: z.string().trim().max(128).nullable().optional(),
  description: z.string().max(1024).optional(),
});

type WebhookPayload = z.infer<typeof sepayWebhookPayloadSchema>;

function webhookBusinessDigest(payload: WebhookPayload): string {
  const facts = [
    String(payload.id), payload.gateway.trim().toUpperCase(),
    parseSepayTransactionDateStrict(payload.transactionDate)?.toISOString() ?? payload.transactionDate.trim(),
    normalizeBankAccount(payload.accountNumber), normalizeBankAccount(payload.subAccount || payload.va || ''),
    payload.transferType, payload.transferAmount, payload.referenceCode?.trim() ?? '',
    payload.code?.trim().toUpperCase() ?? '', payload.content.trim(),
  ];
  return createHash('sha256').update(JSON.stringify(facts)).digest('hex');
}

const sepayApiTransactionSchema = z.object({
  id: z.union([z.string().min(1), z.number().int()]),
  bank_brand_name: z.string().optional(),
  gateway: z.string().optional(),
  transaction_date: z.string().optional(),
  transactionDate: z.string().optional(),
  account_number: z.string().optional(),
  accountNumber: z.string().optional(),
  sub_account: z.string().nullable().optional(),
  subAccount: z.string().nullable().optional(),
  va: z.string().nullable().optional(),
  virtual_account: z.string().nullable().optional(),
  code: z.string().nullable().optional(),
  transaction_content: z.string().optional(),
  content: z.string().optional(),
  amount_in: z.coerce.number().optional(),
  amount_out: z.coerce.number().optional(),
  transfer_type: z.enum(['in', 'out']).optional(),
  transferType: z.enum(['in', 'out']).optional(),
  transferAmount: z.coerce.number().optional(),
  reference_number: z.string().nullable().optional(),
  referenceCode: z.string().nullable().optional(),
});

export const resolveReviewCaseInputSchema = z.object({
  action: z.enum(['allocate_to_order', 'credit_wallet', 'mark_for_refund', 'resolve_conflict', 'dismiss_duplicate']),
  orderId: z.string().trim().min(1).max(128).optional(),
  billingAccountId: z.string().trim().min(1).max(128).optional(),
  note: z.string().trim().min(3).max(300),
}).strict();

function constantTimeEquals(a: string, b: string): boolean {
  const left = Buffer.from(a);
  const right = Buffer.from(b);
  return left.length === right.length && timingSafeEqual(left, right);
}

export function maskBankReference(ref: string): string {
  const trimmed = ref.trim();
  if (!trimmed) return '(missing)';
  if (trimmed.length <= 6) return '***';
  return `${trimmed.slice(0, 3)}***${trimmed.slice(-4)}`;
}

export function normalizeBankAccount(account: string): string {
  return account.replace(/[^A-Za-z0-9]/g, '').toUpperCase();
}

export function extractPaymentCode(prefix: string, codeField: string | null | undefined, content: string): string | undefined {
  const re = new RegExp(`\\b(${prefix}[A-Z0-9]{6,16})\\b`, 'i');
  if (codeField) {
    const m = re.exec(codeField);
    if (m) return m[1]!.toUpperCase();
  }
  const m = re.exec(content);
  return m ? m[1]!.toUpperCase() : undefined;
}

/** Format a UTC Date as Vietnam wall-clock timestamp `YYYY-MM-DD HH:mm:ss` (UTC+07:00) for SePay API v2 query params. */
export function formatSepayApiDate(date: Date): string {
  const vn = new Date(date.getTime() + VIETNAM_OFFSET_MS);
  const pad = (n: number) => String(n).padStart(2, '0');
  return `${vn.getUTCFullYear()}-${pad(vn.getUTCMonth() + 1)}-${pad(vn.getUTCDate())} ${pad(vn.getUTCHours())}:${pad(vn.getUTCMinutes())}:${pad(vn.getUTCSeconds())}`;
}

/** Strictly parse a SePay transaction timestamp (`YYYY-MM-DD HH:mm:ss` in UTC+07:00, or explicit offset ISO); returns null when missing or calendar-invalid. */
export function parseSepayTransactionDateStrict(raw: string): Date | null {
  const trimmed = raw.trim();
  if (!trimmed) return null;
  const m = /^(\d{4})-(\d{2})-(\d{2})[ T](\d{2}):(\d{2}):(\d{2})(?:\.(\d{1,3}))?(?:(Z)|([+-])(\d{2}):?(\d{2}))?$/i.exec(trimmed);
  if (!m) return null;
  const year = Number(m[1]);
  const month = Number(m[2]);
  const day = Number(m[3]);
  const hour = Number(m[4]);
  const minute = Number(m[5]);
  const second = Number(m[6]);
  const ms = m[7] ? Number(m[7].padEnd(3, '0')) : 0;
  const utcWallMs = Date.UTC(year, month - 1, day, hour, minute, second, ms);
  const check = new Date(utcWallMs);
  if (
    check.getUTCFullYear() !== year
    || check.getUTCMonth() + 1 !== month
    || check.getUTCDate() !== day
    || check.getUTCHours() !== hour
    || check.getUTCMinutes() !== minute
    || check.getUTCSeconds() !== second
  ) {
    return null;
  }
  if (m[8]) {
    return new Date(utcWallMs);
  }
  if (m[9]) {
    const offsetHours = Number(m[10]);
    const offsetMinutes = Number(m[11]);
    if (offsetHours > 23 || offsetMinutes > 59) return null;
    const sign = m[9] === '+' ? 1 : -1;
    const offsetMs = sign * (offsetHours * 60 + offsetMinutes) * 60_000;
    return new Date(utcWallMs - offsetMs);
  }
  return new Date(utcWallMs - VIETNAM_OFFSET_MS);
}

/** Parse a SePay transaction timestamp (`YYYY-MM-DD HH:mm:ss` in UTC+07:00, or explicit offset ISO) into a UTC Date. */
export function parseSepayTransactionDate(raw: string, fallback: Date): Date {
  return parseSepayTransactionDateStrict(raw) ?? fallback;
}

@Injectable()
export class SepayService {
  private readonly logger = new Logger(SepayService.name);

  constructor(
    private readonly db: Database,
    private readonly settings: Settings,
    private readonly keys: KeyringService,
    private readonly auth: AuthorizationService,
    private readonly audit: AuditService,
    private readonly ledger: LedgerService,
    private readonly commerce: CommerceService,
    private readonly notifications: NotificationsService,
  ) {}

  /**
   * Verify SePay webhook authenticity using either:
   * 1) HMAC-SHA256 (`x-sepay-signature` + `x-sepay-timestamp` strictly over `${timestamp}.${rawBody}`) with constant-time compare & 5-min freshness window, OR
   * 2) SePay Apikey header (`Authorization: Apikey <secret>`) with constant-time compare.
   * Supports zero-downtime secret rotation via KSSO_SEPAY_WEBHOOK_PREVIOUS_SECRET.
   */
  verifyWebhookAuth(params: {
    rawBody: Buffer;
    authorizationHeader?: string;
    signatureHeader?: string;
    timestampHeader?: string;
    nowMs?: number;
  }): boolean {
    const activeSecret = this.settings.get('KSSO_SEPAY_WEBHOOK_SECRET').trim();
    const prevSecret = this.settings.get('KSSO_SEPAY_WEBHOOK_PREVIOUS_SECRET').trim();
    const secrets = [activeSecret, prevSecret].filter(Boolean);
    if (!secrets.length) return false;

    // Method 1: HMAC-SHA256 signature strictly binding the verified timestamp to rawBody (docs/21)
    if (params.signatureHeader) {
      const tsRaw = params.timestampHeader?.trim() ?? '';
      if (!tsRaw || !/^\d+$/.test(tsRaw)) return false;
      const tsSeconds = Number(tsRaw);
      const nowSeconds = Math.floor((params.nowMs ?? Date.now()) / 1000);
      if (Math.abs(nowSeconds - tsSeconds) > WEBHOOK_MAX_SKEW_SECONDS) return false;

      const sig = params.signatureHeader.trim().replace(/^sha256=/i, '').toLowerCase();
      for (const secret of secrets) {
        const expectedWithTs = createHmac('sha256', secret)
          .update(`${tsRaw}.`)
          .update(params.rawBody)
          .digest('hex');
        if (constantTimeEquals(sig, expectedWithTs)) return true;
      }
      return false;
    }

    // Method 2: SePay Apikey authentication header
    if (params.authorizationHeader) {
      const m = /^Apikey\s+(.+)$/i.exec(params.authorizationHeader.trim());
      if (!m) return false;
      const supplied = m[1]!.trim();
      return secrets.some((secret) => constantTimeEquals(supplied, secret));
    }

    return false;
  }

  /** Acknowledge durable intake. The maintenance worker owns processing and retries. */
  async handleWebhook(params: {
    rawBody: Buffer;
    parsedBody: unknown;
    authorizationHeader?: string;
    signatureHeader?: string;
    timestampHeader?: string;
  }): Promise<{ success: true; duplicate: boolean; eventId: string }> {
    if (!this.settings.get('KSSO_SEPAY_ENABLED')) {
      throw new ApiError('sepay_disabled', 'SePay webhook intake is disabled.', 503);
    }
    const valid = this.verifyWebhookAuth({
      rawBody: params.rawBody,
      authorizationHeader: params.authorizationHeader,
      signatureHeader: params.signatureHeader,
      timestampHeader: params.timestampHeader,
    });
    if (!valid) {
      await this.audit.record({ actor: 'sepay:webhook', actorType: 'service', target: 'sepay_webhook', action: 'sepay.webhook_rejected', outcome: 'failure', metadata: { reason: 'invalid_signature' } });
      throw new ApiError('invalid_signature', 'Webhook authentication failed.', 401);
    }

    const payload = sepayWebhookPayloadSchema.parse(params.parsedBody);
    const merchantId = this.settings.get('KSSO_SEPAY_MERCHANT_ID') || 'default';
    const environment = this.settings.get('KSSO_SEPAY_ENV');
    const externalEventId = String(payload.id);
    const payloadDigest = createHash('sha256').update(params.rawBody).digest('hex');
    const now = await this.db.primaryTime();
    const validDate = parseSepayTransactionDateStrict(payload.transactionDate) !== null;

    const eventDoc: PaymentProviderEvent = {
      _id: randomUUID(),
      provider: 'sepay',
      merchantId,
      environment,
      externalEventId,
      payloadDigest,
      rawPayloadSealed: this.keys.seal(payload, `sepay:${merchantId}:${externalEventId}`),
      status: validDate ? 'received' : 'quarantined',
      ...(validDate ? {} : { lastError: 'invalid_webhook_date' }),
      attempts: 0,
      receivedAt: now,
    };

    if (externalEventId.startsWith('webhook_variant:') || externalEventId.startsWith('api_v2_unparsed:')) {
      throw new ApiError('invalid_event_id', 'Invalid SePay webhook ID.', 400);
    }
    const businessDigest = webhookBusinessDigest(payload);
    const code = extractPaymentCode(this.settings.get('KSSO_SEPAY_PAYMENT_PREFIX'), payload.code, payload.content);
    try {
      await this.db.transaction(async (session) => {
        let protectedOrderId: string | undefined;
        if (code && validDate && payload.transferType === 'in' && payload.referenceCode) {
          const intent = await this.db.collection('payment_intents').findOne(
            { paymentCode: code, status: 'pending', amountVnd: payload.transferAmount, expiresAt: { $gt: now } }, { session },
          );
          const account = normalizeBankAccount(payload.accountNumber);
          const va = normalizeBankAccount(payload.subAccount || payload.va || '');
          if (intent && [account, va].includes(normalizeBankAccount(intent.accountNumber))) {
            const reserved = await this.db.collection('billing_orders').updateOne(
              { _id: intent.orderId, status: 'awaiting_payment', expiresAt: { $gt: now } },
              { $push: { pendingWebhookReceipts: { eventId: eventDoc._id, receivedAt: now, account: va || account, bankReference: payload.referenceCode } } },
              { session },
            );
            if (reserved.modifiedCount) protectedOrderId = intent.orderId;
          }
        }
        await this.db.collection('payment_provider_events').insertOne({
          ...eventDoc, businessDigest, ...(protectedOrderId ? { protectedOrderId } : {}),
        }, { session });
        return true;
      });
    } catch (error) {
      if (!isDuplicate(error)) throw error;
      return this.recordWebhookRedelivery(eventDoc, payload, businessDigest);
    }
    return { success: true, duplicate: false, eventId: eventDoc._id };
  }

  private async recordWebhookRedelivery(incoming: PaymentProviderEvent, payload: WebhookPayload, digest: string) {
    return this.db.transaction(async (session) => {
      const events = this.db.collection('payment_provider_events');
      const { provider, merchantId, environment, externalEventId } = incoming;
      const original = await events.findOne({ provider, merchantId, environment, externalEventId }, { session });
      if (!original) throw new ApiError('intake_unconfirmed', 'Webhook receipt could not be confirmed. Retry delivery.', 503);
      if (original.payloadDigest === incoming.payloadDigest) {
        return { success: true as const, duplicate: true, eventId: original._id };
      }
      const originalDigest = original.businessDigest ?? webhookBusinessDigest(this.keys.open<WebhookPayload>(
        original.rawPayloadSealed, `sepay:${merchantId}:${externalEventId}`,
      ));
      if (originalDigest === digest) return { success: true as const, duplicate: true, eventId: original._id };

      const variantId = `webhook_variant:${original._id}:${digest}`;
      const prior = await events.findOne({ provider, merchantId, environment, externalEventId: variantId }, { session });
      if (prior) return { success: true as const, duplicate: true, eventId: prior._id };

      // Serialize changed deliveries with processing of the original; keep both sealed versions.
      await events.updateOne({ _id: original._id }, {
        $inc: { conflictCount: 1 },
        $set: {
          ...(['received', 'failed'].includes(original.status) ? { status: 'quarantined' as const } : {}),
          lastError: 'webhook_payload_conflict',
        },
      }, { session });
      await this.releaseWebhookReceipt(original, session);
      await events.insertOne({
        ...incoming, externalEventId: variantId, originalEventId: original._id, businessDigest: digest,
        rawPayloadSealed: this.keys.seal(payload, `sepay:${merchantId}:${variantId}`),
        status: 'quarantined', lastError: 'webhook_payload_conflict',
      }, { session });
      if (original.movementId) {
        await this.db.lockState(`movement:${original.movementId}`, session);
        const movement = await this.db.collection('bank_movements').findOne({ _id: original.movementId }, { session });
        if (movement) await this.openReviewCase({
          movement, reason: 'movement_data_conflict', conflictDigest: digest, now: incoming.receivedAt, session,
        });
      }
      await this.audit.record({
        actor: 'sepay:webhook', actorType: 'service', action: 'sepay.webhook_payload_conflict', target: incoming._id,
        metadata: { reason: 'webhook_payload_conflict', ...(original.movementId ? { movementId: original.movementId } : {}) },
      }, session);
      return { success: true as const, duplicate: false, eventId: incoming._id };
    });
  }

  private async releaseWebhookReceipt(event: PaymentProviderEvent, session: ClientSession) {
    if (event.protectedOrderId) {
      await this.db.collection('billing_orders').updateOne(
        { _id: event.protectedOrderId }, { $pull: { pendingWebhookReceipts: { eventId: event._id } } }, { session },
      );
    }
  }

  private async safeProcessProviderEvent(providerEventId: string): Promise<boolean> {
    try {
      await this.processProviderEvent(providerEventId);
      return true;
    } catch (err: unknown) {
      const safeCode = err instanceof ApiError ? err.code : 'processing_failed';
      this.logger.warn(`Deferred SePay event processing for ${providerEventId} (${safeCode}).`);
      await this.db.collection('payment_provider_events').updateOne(
        { _id: providerEventId, status: { $in: ['received', 'failed'] } },
        {
          $set: { status: 'failed', lastError: safeCode, lastAttemptAt: new Date() },
          $inc: { attempts: 1 },
        },
      ).catch(() => undefined);
      return false;
    }
  }

  /** Periodic worker sweep: retry any stored SePay webhook events still in `received` or `failed`. */
  async processPendingWebhookEvents(
    limit = 50,
    budget?: { deadline: number; signal: AbortSignal },
  ): Promise<{ processed: number; failed: number }> {
    let processed = 0;
    let failed = 0;
    let after: Pick<PaymentProviderEvent, '_id' | 'receivedAt'> | undefined;
    const timeLeft = () => !budget || (!budget.signal.aborted && performance.now() < budget.deadline);
    while (timeLeft()) {
      const pending: Pick<PaymentProviderEvent, '_id' | 'receivedAt'>[] = await this.db.collection('payment_provider_events')
        .find({
          status: { $in: ['received', 'failed'] },
          $or: [
            { attempts: { $exists: false } }, { attempts: { $lt: 12 } },
            { protectedOrderId: { $exists: true }, lastAttemptAt: { $lte: new Date(Date.now() - 15 * 60_000) } },
          ],
          ...(after ? { $and: [{ $or: [
            { receivedAt: { $gt: after.receivedAt } },
            { receivedAt: after.receivedAt, _id: { $gt: after._id } },
          ] }] } : {}),
        }, { projection: { _id: 1, receivedAt: 1 } })
        .sort({ receivedAt: 1, _id: 1 }).limit(limit).toArray();
      for (const event of pending) {
        if (!timeLeft()) return { processed, failed };
        if (await this.safeProcessProviderEvent(event._id)) processed += 1;
        else failed += 1;
      }
      if (!budget || pending.length < limit) break;
      after = pending.at(-1);
    }
    return { processed, failed };
  }

  /** Durably quarantine an unparseable or malformed SePay API row into payment_provider_events so no statement line is silently dropped. */
  private async quarantineUnparsedApiRow(params: {
    merchantId: string;
    environment: 'sandbox' | 'pilot' | 'production';
    rawRow: unknown;
    reason: string;
    now: Date;
  }): Promise<void> {
    const rawJson = JSON.stringify(params.rawRow ?? null);
    const digest = createHash('sha256').update(rawJson).digest('hex');
    const rowObj = params.rawRow && typeof params.rawRow === 'object' ? params.rawRow as Record<string, unknown> : null;
    const rawIdPart = rowObj && (typeof rowObj.id === 'string' || typeof rowObj.id === 'number')
      ? String(rowObj.id).slice(0, 64)
      : digest.slice(0, 16);
    const externalEventId = `api_v2_unparsed:${rawIdPart}:${digest.slice(0, 12)}`;
    const sealed = this.keys.seal({ rawRow: params.rawRow, reason: params.reason }, `sepay:${params.merchantId}:${externalEventId}`);

    try {
      await this.db.collection('payment_provider_events').insertOne({
        _id: randomUUID(),
        provider: 'sepay',
        merchantId: params.merchantId,
        environment: params.environment,
        externalEventId,
        payloadDigest: digest,
        rawPayloadSealed: sealed,
        // Use dedicated `quarantined` status so webhook retry workers never replay malformed API rows!
        status: 'quarantined',
        attempts: 1,
        lastAttemptAt: params.now,
        lastError: params.reason,
        receivedAt: params.now,
      });
    } catch (error) {
      if (!isDuplicate(error)) throw error;
    }

    await this.audit.record({
      actor: 'sepay:api_v2_sync',
      actorType: 'service',
      target: externalEventId,
      action: 'sepay.api_row_quarantined',
      outcome: 'failure',
      metadata: { reason: params.reason },
    });
  }

  /**
   * Poll SePay Transactions API v2 (`GET /v2/transactions` with fixed `[transaction_date_from, transaction_date_to]` bounds,
   * `page`, `per_page`, `meta.pagination`) so multi-run windows never skip newly arriving page-1 items or silently drop unparsed rows (docs/21).
   */
  async syncTransactionsApi(options?: { fetcher?: typeof fetch; maxPages?: number; perPage?: number }): Promise<{
    synced: number;
    ingested: number;
    reviewOpened: number;
    quarantined: number;
    completedWindow: boolean;
    nextPage?: number;
    skipped?: string;
  }> {
    if (!this.settings.get('KSSO_SEPAY_ENABLED')) {
      return { synced: 0, ingested: 0, reviewOpened: 0, quarantined: 0, completedWindow: true, skipped: 'sepay_disabled' };
    }
    const token = this.settings.get('KSSO_SEPAY_API_TOKEN').trim();
    const rawBase = this.settings.get('KSSO_SEPAY_API_BASE_URL').trim().replace(/\/+$/, '');
    if (!token || !rawBase) {
      return { synced: 0, ingested: 0, reviewOpened: 0, quarantined: 0, completedWindow: true, skipped: 'api_token_unconfigured' };
    }
    const transactionsEndpoint = rawBase.endsWith('/transactions')
      ? rawBase
      : rawBase.endsWith('/v2')
        ? `${rawBase}/transactions`
        : `${rawBase}/v2/transactions`;

    const merchantId = this.settings.get('KSSO_SEPAY_MERCHANT_ID') || 'default';
    const environment = this.settings.get('KSSO_SEPAY_ENV');
    const checkpointKey = `sepay:${merchantId}:${environment}`;
    const now = await this.db.primaryTime();
    const existingCp = await this.db.collection('billing_sync_checkpoints').findOne({ _id: checkpointKey });

    // Fix BOTH windowStart AND windowEnd across multi-run pagination so new transactions arriving during
    // pagination cannot shift pages or slip past the 15-minute overlap window!
    const resumingWindow = Boolean(existingCp?.windowStartAt && existingCp?.windowEndAt && existingCp?.resumePage && existingCp.resumePage >= 1);
    const windowStart = resumingWindow
      ? existingCp!.windowStartAt!
      : (existingCp?.lastSyncedAt
          ? new Date(existingCp.lastSyncedAt.getTime() - SEPAY_SYNC_OVERLAP_MS)
          : new Date(now.getTime() - SEPAY_SYNC_DEFAULT_LOOKBACK_MS));
    const windowEnd = resumingWindow ? existingCp!.windowEndAt! : now;
    const startPage = resumingWindow ? existingCp!.resumePage! : 1;

    const fetcher = options?.fetcher ?? fetch;
    const maxPages = Math.max(1, options?.maxPages ?? 20);
    const perPage = Math.min(100, Math.max(1, options?.perPage ?? SEPAY_SYNC_PAGE_SIZE));
    let synced = 0;
    let ingested = 0;
    let reviewOpened = 0;
    let quarantined = 0;
    let latestTxDate = existingCp?.lastTransactionDate;
    let latestExtId = existingCp?.lastExternalId;
    let completedWindow = false;
    let nextPageToResume = startPage;

    try {
      for (let i = 0; i < maxPages; i += 1) {
        const currentPage = startPage + i;
        const params = new URLSearchParams({
          transaction_date_from: formatSepayApiDate(windowStart),
          transaction_date_to: formatSepayApiDate(windowEnd),
          page: String(currentPage),
          per_page: String(perPage),
        });
        // SePay Transactions API v2 filters by `bank_account_id` (UUID), NOT `account_number`!
        const bankAccountId = String(this.settings.get('KSSO_SEPAY_BANK_ACCOUNT_ID') ?? '').trim();
        if (bankAccountId) params.set('bank_account_id', bankAccountId);
        const expectedAccNorm = normalizeBankAccount(String(this.settings.get('KSSO_SEPAY_ACCOUNT_NUMBER') ?? '').trim());

        const response = await fetcher(`${transactionsEndpoint}?${params.toString()}`, {
          method: 'GET',
          headers: { Authorization: `Bearer ${token}`, Accept: 'application/json' },
          signal: AbortSignal.timeout(10_000),
        });
        if (!response.ok) {
          throw new ApiError('sepay_api_unavailable', `SePay Transactions API v2 responded with HTTP ${response.status}.`, 503);
        }
        const json = await response.json() as {
          status?: unknown;
          error?: unknown;
          data?: unknown;
          transactions?: unknown;
          meta?: {
            pagination?: {
              current_page?: number;
              total_pages?: number;
              has_more?: boolean;
              next_page?: number | null;
            };
          };
        } | null;
        // Reject HTTP 200 error/malformed payloads instead of treating them as an empty page and advancing checkpoint!
        if (
          !json
          || typeof json !== 'object'
          || json.status === 'error'
          || json.status === false
          || (json.error !== undefined && json.error !== null && json.error !== false && json.error !== '')
          || (!Array.isArray(json.data) && !Array.isArray(json.transactions))
        ) {
          throw new ApiError('sepay_api_invalid_response', 'SePay Transactions API v2 returned a malformed or error response body.', 502);
        }
        const rows: unknown[] = Array.isArray(json.data) ? json.data : (json.transactions as unknown[]);

        for (const rawRow of rows) {
          const parsedRow = sepayApiTransactionSchema.safeParse(rawRow);
          if (!parsedRow.success) {
            await this.quarantineUnparsedApiRow({ merchantId, environment, rawRow, reason: 'unparsed_api_row', now });
            quarantined += 1;
            continue;
          }
          const tx = parsedRow.data;
          const hasAmountIn = tx.amount_in !== undefined;
          const hasAmountOut = tx.amount_out !== undefined;
          const hasTransferAmount = tx.transferAmount !== undefined;
          const amountIn = hasAmountIn ? Number(tx.amount_in) : 0;
          const amountOut = hasAmountOut ? Number(tx.amount_out) : 0;
          const explicitTransferAmount = hasTransferAmount ? Number(tx.transferAmount) : null;
          if (
            !Number.isSafeInteger(amountIn) || amountIn < 0
            || !Number.isSafeInteger(amountOut) || amountOut < 0
            || (explicitTransferAmount !== null && (!Number.isSafeInteger(explicitTransferAmount) || explicitTransferAmount <= 0))
          ) {
            await this.quarantineUnparsedApiRow({ merchantId, environment, rawRow, reason: 'invalid_api_row_amount', now });
            quarantined += 1;
            continue;
          }

          // Require an unambiguous direction (consistent transfer_type/transferType OR strictly one positive side amount_in XOR amount_out)
          // and consistent amount fields before ledger ingestion!
          if (tx.transfer_type && tx.transferType && tx.transfer_type !== tx.transferType) {
            await this.quarantineUnparsedApiRow({ merchantId, environment, rawRow, reason: 'invalid_api_row_direction', now });
            quarantined += 1;
            continue;
          }
          const declaredDirection = tx.transfer_type ?? tx.transferType;
          const bothSidesPositive = amountIn > 0 && amountOut > 0;
          const inferredDirection: 'in' | 'out' | undefined =
            amountIn > 0 && amountOut === 0
              ? 'in'
              : amountOut > 0 && amountIn === 0
                ? 'out'
                : undefined;
          const directionMismatch =
            bothSidesPositive
            || (declaredDirection !== undefined && inferredDirection !== undefined && declaredDirection !== inferredDirection)
            || (declaredDirection === 'in' && amountOut > 0)
            || (declaredDirection === 'out' && amountIn > 0)
            || (!declaredDirection && !inferredDirection);
          if (directionMismatch) {
            await this.quarantineUnparsedApiRow({ merchantId, environment, rawRow, reason: 'invalid_api_row_direction', now });
            quarantined += 1;
            continue;
          }

          const transferType: 'in' | 'out' = declaredDirection ?? inferredDirection!;
          const sideAmount = transferType === 'in' ? amountIn : amountOut;
          const hasMatchingSideField = transferType === 'in' ? hasAmountIn : hasAmountOut;
          if (explicitTransferAmount !== null && hasMatchingSideField && sideAmount !== explicitTransferAmount) {
            await this.quarantineUnparsedApiRow({ merchantId, environment, rawRow, reason: 'invalid_api_row_amount', now });
            quarantined += 1;
            continue;
          }
          const transferAmount = explicitTransferAmount ?? sideAmount;
          // Validate strict integer VND directly — NEVER truncate fractional values like 10000.7!
          if (!Number.isSafeInteger(transferAmount) || transferAmount <= 0) {
            await this.quarantineUnparsedApiRow({ merchantId, environment, rawRow, reason: 'invalid_api_row_amount', now });
            quarantined += 1;
            continue;
          }

          // Quarantine rows missing or having an invalid transaction_date rather than substituting sync wall-clock `now`!
          const rawTxDate = (tx.transactionDate ?? tx.transaction_date ?? '').trim();
          if (!parseSepayTransactionDateStrict(rawTxDate)) {
            await this.quarantineUnparsedApiRow({ merchantId, environment, rawRow, reason: 'invalid_api_row_date', now });
            quarantined += 1;
            continue;
          }

          // Map SePay v2 `va` / `virtual_account` into `subAccount`, and NEVER backfill missing account from expectedAcc!
          const rawAccountNumber = (tx.accountNumber || tx.account_number || '').trim();
          const virtualAccount = (tx.va ?? tx.virtual_account ?? tx.subAccount ?? tx.sub_account ?? null)?.trim() || null;
          if (!rawAccountNumber && !virtualAccount) {
            await this.quarantineUnparsedApiRow({ merchantId, environment, rawRow, reason: 'missing_api_row_account', now });
            quarantined += 1;
            continue;
          }

          // Local multi-account filter BEFORE ingest/ledger posting so tokens spanning multiple bank accounts
          // never post `bank_receipt` journals for unrelated merchant bank accounts!
          if (expectedAccNorm) {
            const rowPrimaryNorm = normalizeBankAccount(rawAccountNumber);
            const rowVirtualNorm = normalizeBankAccount(virtualAccount ?? '');
            if (rowPrimaryNorm !== expectedAccNorm && rowVirtualNorm !== expectedAccNorm) {
              continue;
            }
          }

          const payload: z.infer<typeof sepayWebhookPayloadSchema> = {
            id: tx.id,
            gateway: tx.gateway || tx.bank_brand_name || 'sepay',
            transactionDate: rawTxDate,
            accountNumber: rawAccountNumber,
            subAccount: virtualAccount,
            code: tx.code ?? null,
            content: tx.content ?? tx.transaction_content ?? '',
            transferType,
            transferAmount,
            referenceCode: tx.referenceCode ?? tx.reference_number ?? null,
          };

          const result = await this.db.transaction((session) =>
            this.ingestBankTransactionInTx({
              merchantId,
              environment,
              sourceKind: 'api_v2_uuid',
              externalId: String(tx.id),
              payload,
              session,
            }),
          );
          synced += 1;
          if (result.status === 'allocated') ingested += 1;
          if (result.reviewCaseId) reviewOpened += 1;
          latestTxDate = payload.transactionDate;
          latestExtId = String(tx.id);
        }

        const pag = json.meta?.pagination;
        let hasMorePages: boolean;
        if (pag && typeof pag.has_more === 'boolean') {
          hasMorePages = pag.has_more;
        } else if (pag && typeof pag.total_pages === 'number') {
          hasMorePages = (pag.current_page ?? currentPage) < pag.total_pages;
        } else if (pag && pag.next_page !== undefined) {
          hasMorePages = pag.next_page !== null;
        } else {
          hasMorePages = rows.length >= perPage;
        }

        nextPageToResume = (pag && typeof pag.next_page === 'number' ? pag.next_page : currentPage + 1);
        if (!hasMorePages || rows.length === 0) {
          completedWindow = true;
          break;
        }
      }

      if (completedWindow) {
        // Advance checkpoint strictly to the frozen windowEnd (never past it!), only after every row
        // was either ingested or durably quarantined into payment_provider_events.
        await this.db.collection('billing_sync_checkpoints').updateOne(
          { _id: checkpointKey },
          {
            $set: {
              provider: 'sepay',
              merchantId,
              environment,
              lastSyncedAt: windowEnd,
              ...(latestTxDate ? { lastTransactionDate: latestTxDate } : {}),
              ...(latestExtId ? { lastExternalId: latestExtId } : {}),
              ...(quarantined > 0 ? { lastError: 'unparsed_api_rows_quarantined' } : {}),
              consecutiveFailures: 0,
              updatedAt: now,
            },
            $unset: {
              ...(quarantined === 0 ? { lastError: '' } : {}),
              windowStartAt: '',
              windowEndAt: '',
              resumePage: '',
            },
          },
          { upsert: true },
        );
        return { synced, ingested, reviewOpened, quarantined, completedWindow: true };
      }

      // Window not exhausted (hit maxPages with more pages remaining): preserve lastSyncedAt & save BOTH frozen bounds + resumePage!
      await this.db.collection('billing_sync_checkpoints').updateOne(
        { _id: checkpointKey },
        {
          $setOnInsert: { lastSyncedAt: existingCp?.lastSyncedAt ?? windowStart },
          $set: {
            provider: 'sepay',
            merchantId,
            environment,
            windowStartAt: windowStart,
            windowEndAt: windowEnd,
            resumePage: nextPageToResume,
            ...(latestTxDate ? { lastTransactionDate: latestTxDate } : {}),
            ...(latestExtId ? { lastExternalId: latestExtId } : {}),
            ...(quarantined > 0 ? { lastError: 'unparsed_api_rows_quarantined' } : {}),
            consecutiveFailures: 0,
            updatedAt: now,
          },
          ...(quarantined === 0 ? { $unset: { lastError: '' } } : {}),
        },
        { upsert: true },
      );
      return { synced, ingested, reviewOpened, quarantined, completedWindow: false, nextPage: nextPageToResume };
    } catch (error) {
      const code = error instanceof ApiError ? error.code : 'sync_failed';
      await this.db.collection('billing_sync_checkpoints').updateOne(
        { _id: checkpointKey },
        {
          $setOnInsert: { provider: 'sepay', merchantId, environment, lastSyncedAt: existingCp?.lastSyncedAt ?? windowStart },
          $set: { lastError: code, updatedAt: now },
          $inc: { consecutiveFailures: 1 },
        },
        { upsert: true },
      ).catch(() => undefined);
      throw error;
    }
  }

  /**
   * Process a stored SePay event (from webhook or API v2 reconciliation):
   * - Deduplicates across webhook numeric ID and API v2 UUID via `bank_movement_aliases` + `bank_movements`.
   * - Books `bank_receipt` double-entry journal once.
   * - Matches active `payment_intents` strictly; settles order or opens a `payment_review_cases` suspense record.
   */
  async processProviderEvent(providerEventId: string): Promise<{ status: string; movementId?: string; orderId?: string; reviewCaseId?: string }> {
    return this.db.transaction(async (session) => {
      const ev = await this.db.collection('payment_provider_events').findOne({ _id: providerEventId }, { session });
      if (!ev) throw new ApiError('not_found', 'Provider event not found.', 404);
      if (ev.status === 'processed' || ev.status === 'needs_review' || ev.status === 'quarantined') {
        return { status: ev.status, movementId: ev.movementId };
      }

      const payload = this.keys.open<z.infer<typeof sepayWebhookPayloadSchema>>(
        ev.rawPayloadSealed,
        `sepay:${ev.merchantId}:${ev.externalEventId}`,
      );
      if (!parseSepayTransactionDateStrict(payload.transactionDate)) {
        await this.db.collection('payment_provider_events').updateOne(
          { _id: ev._id },
          { $set: { status: 'quarantined', lastError: 'invalid_webhook_date', processedAt: await this.db.primaryTime(session) } },
          { session },
        );
        await this.releaseWebhookReceipt(ev, session);
        return { status: 'quarantined' };
      }
      const result = await this.ingestBankTransactionInTx({
        merchantId: ev.merchantId,
        environment: ev.environment,
        sourceKind: 'webhook_numeric_id',
        externalId: ev.externalEventId,
        receivedAt: ev.receivedAt,
        payload,
        session,
      });

      await this.db.collection('payment_provider_events').updateOne(
        { _id: ev._id },
        {
          $set: {
            status: result.reviewCaseId ? 'needs_review' : 'processed',
            movementId: result.movementId,
            processedAt: await this.db.primaryTime(session),
          },
          $unset: { lastError: '' },
        },
        { session },
      );
      await this.releaseWebhookReceipt(ev, session);
      return result;
    });
  }

  /** Shared ingestion path for both SePay Webhook and Transactions API v2 reconciliation. */
  async ingestBankTransactionInTx(params: {
    merchantId: string;
    environment: 'sandbox' | 'pilot' | 'production';
    sourceKind: 'webhook_numeric_id' | 'api_v2_uuid';
    receivedAt?: Date;
    externalId: string;
    payload: z.infer<typeof sepayWebhookPayloadSchema>;
    session: ClientSession;
  }): Promise<{ status: string; movementId: string; orderId?: string; reviewCaseId?: string }> {
    const { merchantId, environment, sourceKind, externalId, payload, session } = params;
    const now = await this.db.primaryTime(session);
    const primaryAccountNormalized = normalizeBankAccount(payload.accountNumber);
    const virtualAccountNormalized = normalizeBankAccount(payload.subAccount || payload.va || '');
    const bankAccountNormalized = virtualAccountNormalized || primaryAccountNormalized;
    const rawReference = payload.referenceCode?.trim() ?? '';
    const missingBankReference = rawReference.length === 0;
    const bankReference = rawReference.slice(0, 128);
    const occurredAt = parseSepayTransactionDateStrict(payload.transactionDate);
    if (!occurredAt) {
      throw new ApiError('invalid_transaction_date', 'SePay transactionDate is missing or invalid.', 422);
    }
    const prefix = this.settings.get('KSSO_SEPAY_PAYMENT_PREFIX');
    const paymentCodeExtracted = extractPaymentCode(prefix, payload.code, payload.content);

    // 1. Check existing alias first; only look up by natural bankReference key when a real bank reference exists
    const existingAlias = await this.db.collection('bank_movement_aliases').findOne(
      { provider: 'sepay', merchantId, environment, sourceKind, externalId },
      { session },
    );
    let movement: BankMovement | null = existingAlias
      ? await this.db.collection('bank_movements').findOne({ _id: existingAlias.movementId }, { session })
      : (!missingBankReference
          ? (await this.db.collection('bank_movements').findOne(
              { provider: 'sepay', merchantId, environment, bankAccountNormalized, bankReference, direction: payload.transferType, missingBankReference: false },
              { session },
            ))
            ?? (await this.db.collection('bank_movements').findOne(
              // Reconcile against any prior offline/manual payout-return movement recorded before real bankAccount was configured!
              { provider: 'sepay', merchantId, environment, bankAccountNormalized: 'MANUAL', bankReference, direction: payload.transferType, missingBankReference: false },
              { session },
            ))
          : null);

    // Serialize all updates/conflicts on an existing movement with confirmBankRefundPayout, resolveReviewCase,
    // and withdrawal reconciliation via the shared `movement:<id>` transaction lock!
    if (movement) {
      await this.db.lockState(`movement:${movement._id}`, session);
      const lockedMovement = await this.db.collection('bank_movements').findOne({ _id: movement._id }, { session });
      if (lockedMovement) movement = lockedMovement;
    }

    // If we matched a prior 'MANUAL' return movement with consistent amount, direction, AND date within tolerance,
    // bind it to the real normalized bank account; otherwise let the conflict detector below open movement_data_conflict!
    if (
      movement
      && movement.bankAccountNormalized === 'MANUAL'
      && bankAccountNormalized
      && bankAccountNormalized !== 'MANUAL'
      && movement.amountVnd === payload.transferAmount
      && movement.direction === payload.transferType
      && Math.abs(movement.occurredAt.getTime() - occurredAt.getTime()) <= MOVEMENT_DATE_CONFLICT_TOLERANCE_MS
    ) {
      await this.db.collection('bank_movements').updateOne(
        { _id: movement._id, bankAccountNormalized: 'MANUAL' },
        { $set: { bankAccountNormalized, occurredAt, updatedAt: now } },
        { session },
      );
      movement = { ...movement, bankAccountNormalized, occurredAt };
    }

    // Verify existing movement against incoming data for amount/direction/date conflicts (docs/21)
    if (movement) {
      const dateDriftMs = Math.abs(movement.occurredAt.getTime() - occurredAt.getTime());
      const hasConflict =
        movement.amountVnd !== payload.transferAmount
        || movement.direction !== payload.transferType
        || dateDriftMs > MOVEMENT_DATE_CONFLICT_TOLERANCE_MS;
      if (hasConflict) {
        const conflictDigest = createHash('sha256')
          .update(JSON.stringify({
            sourceKind,
            externalId,
            amountVnd: payload.transferAmount,
            direction: payload.transferType,
            occurredAt: occurredAt.toISOString(),
          }))
          .digest('hex');
        const existingCase = await this.db.collection('payment_review_cases').findOne(
          { movementId: movement._id },
          { session },
        );
        // Do NOT re-open a conflict alert that finance has already adjudicated for this exact incoming evidence!
        if (existingCase?.resolvedConflictDigests?.includes(conflictDigest)) {
          return { status: movement.allocationStatus, movementId: movement._id, orderId: movement.allocatedOrderId };
        }
        const reviewCase = await this.openReviewCase({
          movement,
          reason: 'movement_data_conflict',
          conflictDigest,
          now,
          session,
        });
        await this.audit.record(
          {
            actor: `sepay:${sourceKind}`,
            actorType: 'service',
            target: movement._id,
            action: 'sepay.movement_conflict',
            outcome: 'failure',
            metadata: { movementId: movement._id, caseId: reviewCase._id, amountVnd: payload.transferAmount, reason: 'movement_data_conflict' },
          },
          session,
        );
        return { status: 'needs_review', movementId: movement._id, reviewCaseId: reviewCase._id };
      }
    } else {
      movement = {
        _id: randomUUID(),
        provider: 'sepay',
        merchantId,
        environment,
        bankAccountNormalized,
        bankReference,
        missingBankReference,
        receiptBooked: !missingBankReference && payload.transferType === 'in',
        direction: payload.transferType,
        amountVnd: payload.transferAmount,
        occurredAt,
        ...(paymentCodeExtracted ? { paymentCodeExtracted } : {}),
        allocationStatus: missingBankReference && payload.transferType === 'in' ? 'review_required' : 'unallocated',
        createdAt: now,
        updatedAt: now,
      };
      await this.db.collection('bank_movements').insertOne(movement, { session });
    }

    // Record alias idempotently so webhook numeric ID and API v2 UUID resolve to the same movement
    if (!existingAlias) {
      try {
        await this.db.collection('bank_movement_aliases').insertOne(
          {
            _id: randomUUID(),
            provider: 'sepay',
            merchantId,
            environment,
            sourceKind,
            externalId,
            movementId: movement._id,
            createdAt: now,
          },
          { session },
        );
      } catch (error) {
        if (!isDuplicate(error)) throw error;
      }
    }

    // Outgoing bank movements belong to payout/withdrawal reconciliation, not incoming checkout
    if (movement.direction !== 'in') {
      return { status: 'ignored_outgoing', movementId: movement._id };
    }

    // Quarantine incoming movements missing a bank reference BEFORE posting any ledger journal!
    // Otherwise webhook + API v2 reporting the same reference-less transfer would double-book bank_clearing/unallocated_receipts (docs/21).
    if (missingBankReference) {
      const reviewCase = await this.openReviewCase({ movement, reason: 'missing_bank_reference', now, session });
      return { status: 'needs_review', movementId: movement._id, reviewCaseId: reviewCase._id };
    }

    // If movement was already allocated or flagged for review, stop idempotently
    if (movement.allocationStatus !== 'unallocated') {
      return { status: movement.allocationStatus, movementId: movement._id, orderId: movement.allocatedOrderId };
    }

    // 2. Book incoming bank receipt into double-entry suspense account (Debit bank_clearing, Credit unallocated_receipts)
    await this.ledger.postJournal(
      {
        sourceKey: `movement:${movement._id}:receipt`,
        kind: 'bank_receipt',
        movementId: movement._id,
        postings: [
          { account: 'bank_clearing', direction: 'debit', amountVnd: movement.amountVnd },
          { account: 'unallocated_receipts', direction: 'credit', amountVnd: movement.amountVnd },
        ],
        actor: `sepay:${sourceKind}`,
        note: `Incoming transfer ${maskBankReference(bankReference)}`,
      },
      session,
    );

    // 3. Validate receiving account matches configured merchant bank account or its parent account (VA transfers)
    const expectedAcc = normalizeBankAccount(this.settings.get('KSSO_SEPAY_ACCOUNT_NUMBER'));
    if (expectedAcc && bankAccountNormalized !== expectedAcc && primaryAccountNormalized !== expectedAcc) {
      const reviewCase = await this.openReviewCase({ movement, reason: 'account_mismatch', now, session });
      return { status: 'needs_review', movementId: movement._id, reviewCaseId: reviewCase._id };
    }

    if (!paymentCodeExtracted) {
      const reviewCase = await this.openReviewCase({ movement, reason: 'unmatched_code', now, session });
      return { status: 'needs_review', movementId: movement._id, reviewCaseId: reviewCase._id };
    }

    const intent = await this.db.collection('payment_intents').findOne({ paymentCode: paymentCodeExtracted }, { session });
    if (!intent) {
      const reviewCase = await this.openReviewCase({ movement, reason: 'unmatched_code', now, session });
      return { status: 'needs_review', movementId: movement._id, reviewCaseId: reviewCase._id };
    }

    await this.db.lockState(`billing:${intent.billingAccountId}`, session);
    const order = await this.db.collection('billing_orders').findOne({ _id: intent.orderId }, { session });
    if (!order) {
      const reviewCase = await this.openReviewCase({ movement, billingAccountId: intent.billingAccountId, reason: 'unmatched_code', now, session });
      return { status: 'needs_review', movementId: movement._id, reviewCaseId: reviewCase._id };
    }

    // Duplicate payment for an already-settled intent/order
    if (intent.status === 'matched' || order.status === 'paid') {
      const reviewCase = await this.openReviewCase({ movement, billingAccountId: order.billingAccountId, orderId: order._id, reason: 'duplicate_payment', now, session });
      return { status: 'needs_review', movementId: movement._id, orderId: order._id, reviewCaseId: reviewCase._id };
    }

    // The statement can arrive before the worker drains a timely webhook. A bank
    // reference is only unique within its merchant, environment and account.
    let receivedAt = params.receivedAt ?? now;
    if (receivedAt >= intent.expiresAt && order.pendingWebhookReceipts?.length) {
      const eventIds = order.pendingWebhookReceipts
        .filter(r => r.account === bankAccountNormalized && r.bankReference === bankReference)
        .map(r => r.eventId);
      if (eventIds.length) {
        const receipt = await this.db.collection('payment_provider_events').findOne({
          _id: { $in: eventIds }, provider: 'sepay', merchantId, environment, protectedOrderId: order._id,
          status: { $in: ['received', 'failed'] }, receivedAt: { $lt: intent.expiresAt },
        }, { projection: { receivedAt: 1 }, sort: { receivedAt: 1 }, session });
        if (receipt) receivedAt = receipt.receivedAt;
      }
    }
    if (intent.status !== 'pending' || order.status !== 'awaiting_payment' || intent.expiresAt <= receivedAt) {
      const reviewCase = await this.openReviewCase({ movement, billingAccountId: order.billingAccountId, orderId: order._id, reason: 'late_payment', now, session });
      return { status: 'needs_review', movementId: movement._id, orderId: order._id, reviewCaseId: reviewCase._id };
    }

    // Exact VND amount check
    if (movement.amountVnd < intent.amountVnd) {
      const reviewCase = await this.openReviewCase({ movement, billingAccountId: order.billingAccountId, orderId: order._id, reason: 'underpaid', now, session });
      return { status: 'needs_review', movementId: movement._id, orderId: order._id, reviewCaseId: reviewCase._id };
    }
    if (movement.amountVnd > intent.amountVnd) {
      const reviewCase = await this.openReviewCase({ movement, billingAccountId: order.billingAccountId, orderId: order._id, reason: 'overpaid', now, session });
      return { status: 'needs_review', movementId: movement._id, orderId: order._id, reviewCaseId: reviewCase._id };
    }

    // Check MAU add-on UTC month window did not roll over before payment settled (docs/24)
    if (order.kind === 'quota_addon' && order.addonSku === 'addon_mau_1000') {
      if (currentUtcMonthWindow(order.createdAt).monthUtc !== currentUtcMonthWindow(now).monthUtc) {
        const reviewCase = await this.openReviewCase({ movement, billingAccountId: order.billingAccountId, orderId: order._id, reason: 'window_expired', now, session });
        return { status: 'needs_review', movementId: movement._id, orderId: order._id, reviewCaseId: reviewCase._id };
      }
    }

    // Validate ALL subscription order kinds (new, upgrade, renewal) with the SAME shared settlement invariant
    // BEFORE allocating the movement so an invalid/duplicate concurrent order routes cleanly to review instead of aborting!
    if (order.kind === 'subscription_new' || order.kind === 'subscription_upgrade' || order.kind === 'subscription_renewal') {
      const sub = await this.db.collection('subscriptions').findOne({ billingAccountId: order.billingAccountId }, { session });
      try {
        assertSubscriptionOrderSettleable(order, sub, now);
      } catch (error) {
        if (error instanceof ApiError) {
          const reviewReason: PaymentReviewCase['reason'] =
            error.code === 'subscription_already_active' ? 'duplicate_payment' : 'window_expired';
          const reviewCase = await this.openReviewCase({
            movement,
            billingAccountId: order.billingAccountId,
            orderId: order._id,
            reason: reviewReason,
            now,
            session,
          });
          return { status: 'needs_review', movementId: movement._id, orderId: order._id, reviewCaseId: reviewCase._id };
        }
        throw error;
      }
    }

    // Exact match -> allocate movement, mark intent matched, settle order atomically
    await this.db.collection('bank_movements').updateOne(
      { _id: movement._id, allocationStatus: 'unallocated' },
      { $set: { allocationStatus: 'allocated', allocatedOrderId: order._id, updatedAt: now } },
      { session },
    );
    await this.db.collection('payment_intents').updateOne(
      { _id: intent._id, status: 'pending' },
      { $set: { status: 'matched', matchedMovementId: movement._id, updatedAt: now } },
      { session },
    );
    await this.commerce.settleOrderInTx({ order, actor: `sepay:${sourceKind}`, movementId: movement._id, session });
    return { status: 'allocated', movementId: movement._id, orderId: order._id };
  }

  private async openReviewCase(params: {
    movement: BankMovement;
    billingAccountId?: string;
    orderId?: string;
    reason: PaymentReviewCase['reason'];
    conflictDigest?: string;
    now: Date;
    session: ClientSession;
  }): Promise<PaymentReviewCase> {
    const existing = await this.db.collection('payment_review_cases').findOne({ movementId: params.movement._id }, { session: params.session });
    if (existing) {
      if (params.reason === 'movement_data_conflict' && (existing.reason !== 'movement_data_conflict' || existing.status !== 'open' || (params.conflictDigest && existing.pendingConflictDigest !== params.conflictDigest))) {
        const preservedReason = existing.reason !== 'movement_data_conflict' ? existing.reason : existing.previousReason;
        const preservedStatus = existing.reason !== 'movement_data_conflict'
          && (existing.status === 'open' || existing.status === 'refund_pending')
          ? existing.status
          : existing.previousStatus;
        await this.db.collection('payment_review_cases').updateOne(
          { _id: existing._id },
          {
            $set: {
              reason: 'movement_data_conflict',
              ...(preservedReason ? { previousReason: preservedReason } : {}),
              ...(preservedStatus ? { previousStatus: preservedStatus } : {}),
              ...(params.conflictDigest ? { pendingConflictDigest: params.conflictDigest } : {}),
              status: 'open',
              updatedAt: params.now,
            },
          },
          { session: params.session },
        );
      }
      return existing;
    }

    const reviewCase: PaymentReviewCase = {
      _id: randomUUID(),
      caseCode: `REV-${params.now.toISOString().slice(0, 10).replace(/-/g, '')}-${randomBytes(3).toString('hex').toUpperCase()}`,
      ...(params.billingAccountId ? { billingAccountId: params.billingAccountId } : {}),
      ...(params.orderId ? { orderId: params.orderId } : {}),
      movementId: params.movement._id,
      amountVnd: params.movement.amountVnd,
      reason: params.reason,
      ...(params.conflictDigest ? { pendingConflictDigest: params.conflictDigest } : {}),
      status: 'open',
      maskedBankReference: maskBankReference(params.movement.bankReference),
      createdAt: params.now,
      updatedAt: params.now,
    };
    await this.db.collection('payment_review_cases').insertOne(reviewCase, { session: params.session });
    await this.db.collection('bank_movements').updateOne(
      { _id: params.movement._id, allocationStatus: 'unallocated' },
      { $set: { allocationStatus: 'review_required', updatedAt: params.now } },
      { session: params.session },
    );

    if (params.billingAccountId) {
      const account = await this.db.collection('billing_accounts').findOne({ _id: params.billingAccountId }, { session: params.session });
      if (account) {
        const recipients = account.ownerType === 'user'
          ? [account.ownerId]
          : (await this.db.collection('org_memberships').find({ orgId: account.ownerId, status: 'active', role: { $in: ['owner', 'billing_admin'] } }, { projection: { userId: 1 }, session: params.session }).toArray()).map((m) => m.userId);
        await this.notifications.enqueue(
          {
            eventId: `payment:review:${reviewCase._id}`,
            type: 'payment.needs_review',
            category: 'billing',
            scope: account.ownerType === 'org' ? 'org' : 'personal',
            ...(account.ownerType === 'org' ? { orgId: account.ownerId } : {}),
            billingAccountId: account._id,
            recipientUserIds: recipients,
            title: { vi: `Khoản chuyển khoản cần tra soát (${reviewCase.caseCode})`, en: `Payment requires review (${reviewCase.caseCode})` },
            body: {
              vi: `Hệ thống đã nhận ${reviewCase.amountVnd.toLocaleString('vi-VN')} ₫ (tham chiếu ${reviewCase.maskedBankReference}) nhưng cần đối soát (${reviewCase.reason}).`,
              en: `Received ${reviewCase.amountVnd.toLocaleString('en-US')} VND (ref ${reviewCase.maskedBankReference}) flagged for review (${reviewCase.reason}).`,
            },
            actionPath: account.ownerType === 'org' && account.ownerId
              ? `/orgs/${encodeURIComponent(account.ownerId)}/billing?case=${encodeURIComponent(reviewCase._id)}`
              : '/account/billing?account=' + encodeURIComponent(account._id) + '&case=' + encodeURIComponent(reviewCase._id),
            metadata: { billingAccountId: account._id, caseId: reviewCase._id, reason: reviewCase.reason, amountVnd: reviewCase.amountVnd },
          },
          params.session,
        );
      }
    }

    await this.audit.record(
      {
        actor: 'sepay:webhook',
        actorType: 'service',
        target: reviewCase._id,
        action: 'sepay.payment_review_opened',
        metadata: { caseId: reviewCase._id, movementId: params.movement._id, reason: params.reason, amountVnd: params.movement.amountVnd },
      },
      params.session,
    );
    return reviewCase;
  }

  /* ============ FINANCE ADMIN REVIEW & RECONCILIATION ============ */
  async listWebhookConflicts(limit: number, cursor?: string) {
    const before = cursor ? parseTimeIdCursor(cursor) : undefined;
    const rows = await this.db.collection('payment_provider_events').find({
      provider: 'sepay', status: 'quarantined', lastError: 'webhook_payload_conflict',
      originalEventId: { $exists: true },
      ...(before ? { $or: [
        { receivedAt: { $lt: before.createdAt } },
        { receivedAt: before.createdAt, _id: { $lt: before.id } },
      ] } : {}),
    }, { projection: { _id: 1, receivedAt: 1, environment: 1 } })
      .sort({ receivedAt: -1, _id: -1 }).limit(limit + 1).toArray();
    const page = rows.slice(0, limit);
    const last = page.at(-1);
    return {
      items: page.map(row => ({ id: row._id, receivedAt: row.receivedAt, environment: row.environment })),
      nextCursor: rows.length > limit && last ? encodeTimeIdCursor(last.receivedAt, last._id) : null,
    };
  }

  async webhookConflictEvidence(variantId: string) {
    const events = this.db.collection('payment_provider_events');
    const variant = await events.findOne({ _id: variantId, lastError: 'webhook_payload_conflict' });
    if (!variant?.originalEventId) throw new ApiError('not_found', 'Webhook conflict not found.', 404);
    const original = await events.findOne({ _id: variant.originalEventId });
    if (!original) throw new ApiError('not_found', 'Original webhook not found.', 404);
    const evidence = (event: PaymentProviderEvent) => {
      const value = this.keys.open<WebhookPayload>(event.rawPayloadSealed, `sepay:${event.merchantId}:${event.externalEventId}`);
      return {
        id: event._id, receivedAt: event.receivedAt, transactionDate: value.transactionDate,
        amountVnd: value.transferAmount, direction: value.transferType,
        account: maskBankReference(value.subAccount || value.va || value.accountNumber),
        reference: maskBankReference(value.referenceCode ?? ''), digest: event.payloadDigest,
        paymentCode: extractPaymentCode(this.settings.get('KSSO_SEPAY_PAYMENT_PREFIX'), value.code, value.content) ?? null,
      };
    };
    return { original: evidence(original), redelivery: evidence(variant), movementId: original.movementId ?? null };
  }

  async listReviewCases(status?: PaymentReviewCase['status'], query: FinancePageQuery = { limit: 100 }) {
    const filter = { ...financeFilter(query, 'caseCode'), ...(status ? { status } : {}) };
    const rows = await this.db.collection('payment_review_cases').find(filter)
      .sort({ createdAt: -1, _id: -1 }).limit(query.limit + 1).toArray();
    return financePage(rows, query.limit, (r) => ({
        id: r._id,
        caseCode: r.caseCode,
        billingAccountId: r.billingAccountId ?? null,
        orderId: r.orderId ?? null,
        movementId: r.movementId,
        refundCaseId: r.refundCaseId ?? null,
        amountVnd: r.amountVnd,
        reason: r.reason,
        status: r.status,
        maskedBankReference: r.maskedBankReference,
        resolutionNote: r.resolutionNote ?? null,
        resolvedBy: r.resolvedBy ?? null,
        resolvedAt: r.resolvedAt?.toISOString() ?? null,
        createdAt: r.createdAt.toISOString(),
      }));
  }

  async resolveReviewCase(principal: Principal, caseId: string, input: z.infer<typeof resolveReviewCaseInputSchema>) {
    return this.db.transaction(async (session) => {
      const { user } = await this.auth.lock(principal, session, { permission: 'billing:reconcile', fresh: true, mfa: true });
      const now = await this.db.primaryTime(session);
      const reviewCase = await this.db.collection('payment_review_cases').findOne({ _id: caseId, status: 'open' }, { session });
      if (!reviewCase) throw new ApiError('not_found', 'Open payment review case not found.', 404);
      await this.db.lockState(`movement:${reviewCase.movementId}`, session);

      const movement = await this.db.collection('bank_movements').findOne({ _id: reviewCase.movementId }, { session });
      if (!movement) throw new ApiError('not_found', 'Backing bank movement not found.', 404);

      let nextStatus: PaymentReviewCase['status'] = 'refund_pending';
      let restoredReason: PaymentReviewCase['reason'] | undefined;
      let adjudicatedConflictDigest: string | undefined;
      let createdRefundCaseId: string | undefined;

      // Non-financial resolution actions for data-conflict alerts and unbooked duplicate missing-reference records
      if (input.action === 'resolve_conflict') {
        if (reviewCase.reason !== 'movement_data_conflict') {
          throw new ApiError('invalid_state', 'resolve_conflict is only valid for movement_data_conflict cases.', 409);
        }
        adjudicatedConflictDigest = reviewCase.pendingConflictDigest;
        // Preserve BOTH `review_required` (open) AND `refund_pending` (including 100%-reserved approved refunds awaiting bank wire!)
        // Reserved refund obligations are NOT refunded yet until confirmBankRefundPayout settles them.
        const hasRemainingUnallocated =
          movement.direction === 'in'
          && (movement.allocationStatus === 'review_required' || movement.allocationStatus === 'refund_pending')
          && !movement.allocatedOrderId
          && (movement.refundedAmountVnd ?? 0) < movement.amountVnd;
        if (hasRemainingUnallocated) {
          nextStatus = movement.allocationStatus === 'refund_pending' || reviewCase.previousStatus === 'refund_pending'
            ? 'refund_pending'
            : 'open';
          restoredReason = reviewCase.previousReason ?? 'unmatched_code';
        } else {
          nextStatus = 'resolved_conflict';
          // Release review hold on verified unallocated outbound movements so finance can reconcile the withdrawal!
          if (
            movement.direction === 'out'
            && movement.allocationStatus === 'review_required'
            && !movement.allocatedWithdrawalId
          ) {
            await this.db.collection('bank_movements').updateOne(
              { _id: movement._id, allocationStatus: 'review_required' },
              { $set: { allocationStatus: 'unallocated', updatedAt: now } },
              { session },
            );
          }
        }
      } else if (input.action === 'dismiss_duplicate') {
        if (
          movement.direction !== 'in'
          || movement.missingBankReference !== true
          || movement.receiptBooked !== false
          || reviewCase.reason !== 'missing_bank_reference'
        ) {
          throw new ApiError('invalid_state', 'Only unbooked inbound missing-reference review alerts can be dismissed as duplicates.', 409);
        }
        nextStatus = 'resolved_dismissed';
      } else {
        // Every financial allocation / credit / refund MUST verify that the backing movement is strictly unallocated!
        if (
          movement.direction !== 'in'
          || movement.allocationStatus !== 'review_required'
          || movement.allocatedOrderId
          || (movement.refundedAmountVnd ?? 0) > 0
          || (movement.reservedRefundAmountVnd ?? 0) > 0
          || reviewCase.amountVnd !== movement.amountVnd
        ) {
          throw new ApiError(
            'movement_not_allocatable',
            'The backing bank movement is already allocated, refunded, or has no unallocated balance remaining.',
            409,
          );
        }
        if (reviewCase.reason === 'movement_data_conflict') {
          throw new ApiError(
            'conflict_requires_audit',
            'Data conflict cases cannot directly allocate or credit funds. Reconcile the conflict first via resolve_conflict.',
            409,
          );
        }

        // If this was a quarantined missing-reference movement confirmed genuine by finance, book bank_receipt once NOW!
        if (movement.receiptBooked === false) {
          await this.ledger.postJournal(
            {
              sourceKey: `movement:${movement._id}:receipt`,
              kind: 'bank_receipt',
              movementId: movement._id,
              postings: [
                { account: 'bank_clearing', direction: 'debit', amountVnd: movement.amountVnd },
                { account: 'unallocated_receipts', direction: 'credit', amountVnd: movement.amountVnd },
              ],
              actor: user._id,
              note: `Verified missing-reference receipt for ${reviewCase.caseCode}: ${input.note}`,
            },
            session,
          );
          await this.db.collection('bank_movements').updateOne(
            { _id: movement._id },
            { $set: { receiptBooked: true, updatedAt: now } },
            { session },
          );
        }

        if (input.action === 'credit_wallet') {
          const targetAccountId = input.billingAccountId ?? reviewCase.billingAccountId;
          if (!targetAccountId) throw new ApiError('invalid_input', 'billingAccountId is required to credit wallet.', 400);
          await this.ledger.postJournal(
            {
              sourceKey: `review:${reviewCase._id}:credit_wallet`,
              kind: 'wallet_topup',
              billingAccountId: targetAccountId,
              movementId: reviewCase.movementId,
              postings: [
                { account: 'unallocated_receipts', direction: 'debit', amountVnd: reviewCase.amountVnd },
                { account: 'wallet_liability', direction: 'credit', amountVnd: reviewCase.amountVnd },
              ],
              actor: user._id,
              note: `Resolved review case ${reviewCase.caseCode}: ${input.note}`,
              walletDelta: {
                billingAccountId: targetAccountId,
                availableDeltaVnd: reviewCase.amountVnd,
                withdrawableDeltaVnd: reviewCase.amountVnd,
              },
            },
            session,
          );
          await this.db.collection('bank_movements').updateOne(
            { _id: reviewCase.movementId, allocationStatus: 'review_required' },
            { $set: { allocationStatus: 'allocated', updatedAt: now } },
            { session },
          );
          nextStatus = 'resolved_wallet_credited';
        } else if (input.action === 'allocate_to_order') {
          const targetOrderId = input.orderId ?? reviewCase.orderId;
          if (!targetOrderId) throw new ApiError('invalid_input', 'orderId is required to allocate payment to an order.', 400);
          const order = await this.db.collection('billing_orders').findOne({ _id: targetOrderId }, { session });
          if (!order || order.status !== 'awaiting_payment' || order.qrAmountVnd !== reviewCase.amountVnd) {
            throw new ApiError('order_mismatch', 'Order is not payable or amount does not match the bank movement.', 409);
          }
          await this.commerce.settleOrderInTx({ order, actor: user._id, movementId: reviewCase.movementId, session });
          await this.db.collection('bank_movements').updateOne(
            { _id: reviewCase.movementId, allocationStatus: 'review_required' },
            { $set: { allocationStatus: 'allocated', allocatedOrderId: order._id, updatedAt: now } },
            { session },
          );
          const matched = await this.db.collection('payment_intents').updateOne(
            { orderId: order._id, status: { $in: ['pending', 'expired'] } },
            { $set: { status: 'matched', matchedMovementId: reviewCase.movementId, updatedAt: now } },
            { session },
          );
          if (matched.modifiedCount !== 1) {
            throw new ApiError('intent_not_payable', 'The payment intent could not be matched to this order.', 409);
          }
          nextStatus = 'resolved_allocated';
        } else {
          // Decision to refund MUST NOT settle/close unallocated funds as refunded!
          // Open a real refund_cases obligation and keep movement in `refund_pending` until approved & bank payout confirmed (docs/21 & docs/22).
          const targetAccountId = input.billingAccountId ?? reviewCase.billingAccountId;
          if (!targetAccountId) {
            throw new ApiError('invalid_input', 'billingAccountId is required to open an unallocated payment refund case.', 400);
          }
          const account = await this.db.collection('billing_accounts').findOne({ _id: targetAccountId }, { session });
          if (!account) throw new ApiError('not_found', 'Target billing account not found.', 404);

          const refundCase: RefundCase = {
            _id: randomUUID(),
            caseCode: `RFD-${now.toISOString().slice(0, 10).replace(/-/g, '')}-${randomBytes(3).toString('hex').toUpperCase()}`,
            billingAccountId: targetAccountId,
            paymentReviewCaseId: reviewCase._id,
            movementId: reviewCase.movementId,
            kind: 'unallocated_payment',
            requestedBy: user._id,
            reason: `Unallocated payment review ${reviewCase.caseCode}: ${input.note}`,
            requestedAmountVnd: reviewCase.amountVnd,
            status: 'submitted',
            timeline: [{ status: 'submitted', at: now, actor: user._id, note: input.note }],
            version: 1,
            createdAt: now,
            updatedAt: now,
          };
          await this.db.collection('refund_cases').insertOne(refundCase, { session });
          createdRefundCaseId = refundCase._id;

          await this.db.collection('bank_movements').updateOne(
            { _id: reviewCase.movementId, allocationStatus: 'review_required' },
            { $set: { allocationStatus: 'refund_pending', updatedAt: now } },
            { session },
          );
          nextStatus = 'refund_pending';
        }
      }

      const unsetFields: Record<string, ''> = {};
      if (restoredReason || input.action === 'resolve_conflict') {
        unsetFields.previousReason = '';
        unsetFields.previousStatus = '';
        unsetFields.pendingConflictDigest = '';
      }
      await this.db.collection('payment_review_cases').updateOne(
        { _id: reviewCase._id, status: 'open' },
        {
          $set: {
            status: nextStatus,
            ...(restoredReason ? { reason: restoredReason } : {}),
            ...(createdRefundCaseId ? { refundCaseId: createdRefundCaseId, billingAccountId: input.billingAccountId ?? reviewCase.billingAccountId } : {}),
            resolutionNote: input.note,
            ...(nextStatus !== 'refund_pending' && nextStatus !== 'open' ? { resolvedBy: user._id, resolvedAt: now } : {}),
            updatedAt: now,
          },
          ...(Object.keys(unsetFields).length > 0 ? { $unset: unsetFields } : {}),
          ...(adjudicatedConflictDigest ? { $addToSet: { resolvedConflictDigests: adjudicatedConflictDigest } } : {}),
        },
        { session },
      );

      await this.audit.record(
        {
          actor: user._id,
          target: reviewCase._id,
          action: 'sepay.payment_review_resolved',
          metadata: { caseId: reviewCase._id, status: nextStatus, amountVnd: reviewCase.amountVnd, ...(createdRefundCaseId ? { refundId: createdRefundCaseId } : {}) },
        },
        session,
      );
      return {
        id: reviewCase._id,
        caseCode: reviewCase.caseCode,
        status: nextStatus,
        ...(restoredReason ? { reason: restoredReason } : {}),
        ...(createdRefundCaseId ? { refundCaseId: createdRefundCaseId } : {}),
      };
    });
  }
}
