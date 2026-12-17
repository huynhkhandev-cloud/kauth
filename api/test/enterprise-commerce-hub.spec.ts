import 'reflect-metadata';
import { createHmac } from 'node:crypto';
import express from 'express';
import { IncomingMessage, ServerResponse } from 'node:http';
import { Duplex } from 'node:stream';
import { describe, expect, it, vi } from 'vitest';
import {
  advanceUtcPeriod,
  computeCouponDiscountVnd,
  computeUpgradeProrationVnd,
  currentUtcMonthWindow,
  defaultCatalogSnapshot,
  minimumPlanForBucket,
  splitProportionalRefundVnd,
  subscriptionAt,
  vietnamDayKey,
} from '../src/billing/catalog.js';
import { ApiError } from '../src/common/errors.js';
import { assertSubscriptionOrderSettleable, assertSubscriptionOrderTransition, CommerceService } from '../src/billing/commerce.service.js';
import { assertBalancedPostings, encodeTimeIdCursor, LedgerService, parseTimeIdCursor } from '../src/billing/ledger.service.js';
import { QuotaService } from '../src/billing/quota.service.js';
import { RefundsService } from '../src/billing/refunds.service.js';
import {
  extractPaymentCode,
  formatSepayApiDate,
  maskBankReference,
  normalizeBankAccount,
  parseSepayTransactionDate,
  parseSepayTransactionDateStrict,
  SepayService,
} from '../src/billing/sepay.service.js';
import { WITHDRAWAL_POLICY_V1, WithdrawalsService } from '../src/billing/withdrawals.service.js';
import { ClientsService } from '../src/clients/clients.service.js';
import { OrganizationsService } from '../src/organizations/organizations.service.js';
import { ScimController } from '../src/organizations/scim.controller.js';
import { ScimService } from '../src/organizations/scim.service.js';
import { SessionsService } from '../src/portal/sessions.service.js';
import { parseEnvironment } from '../src/config/environment.js';
import { effectivePermissions } from '../src/authorization/access.guard.js';
import { MIGRATIONS } from '../src/database/migrations.js';
import { buildRobotsTxt, buildSitemapXml, INDEXABLE_PUBLIC_PATHS, PUBLIC_PAGE_REGISTRY } from '../src/seo/public-pages.js';
import { PublicGeneralSettingsController } from '../src/settings/general-settings.controller.js';
import {
  formatPhoneDisplay,
  generalSettingsDraftInputSchema,
  GeneralSettingsService,
} from '../src/settings/general-settings.service.js';
import { NotificationsController } from '../src/notifications/notifications.controller.js';
import { NotificationsService } from '../src/notifications/notifications.service.js';

const baseEnv = {
  MONGODB_URI: 'mongodb://127.0.0.1:27017/ksso_test?replicaSet=rs0',
  MONGODB_NAME: 'ksso_test',
  KSSO_PUBLIC_ORIGIN: 'https://auth.kwork.io.vn',
  KSSO_ISSUER: 'https://auth.kwork.io.vn/oidc',
  KSSO_SIGNING_JWKS_FILE: '/tmp/signing.jwks.json',
  KSSO_COOKIE_KEYS_FILE: '/tmp/cookie-keys.json',
  KSSO_ENCRYPTION_KEYS_FILE: '/tmp/encryption-keys.json',
  KSSO_LOOKUP_KEYS_FILE: '/tmp/lookup-keys.json',
  KSSO_PORTAL_CLIENT_SECRET_FILE: '/tmp/portal-secret.txt',
  KSSO_SMTP_HOST: 'smtp.example.test',
  KSSO_SMTP_TLS_MODE: 'starttls_required',
  KSSO_MAIL_FROM: 'no-reply@kwork.io.vn',
};

describe('Docs 20 & 21 — Catalog, UTC Calendar Anchor, Proration, Coupons & Refunds', () => {
  it('advances monthly UTC calendar anchors across short months and restores the anchor day', () => {
    const jan31 = new Date('2026-01-31T10:15:00.000Z');
    const feb28 = advanceUtcPeriod(jan31, 'monthly', 31);
    expect(feb28.toISOString()).toBe('2026-02-28T10:15:00.000Z');
    const mar31 = advanceUtcPeriod(feb28, 'monthly', 31);
    expect(mar31.toISOString()).toBe('2026-03-31T10:15:00.000Z');

    // Leap year February 2028
    const leapJan31 = new Date('2028-01-31T00:00:00.000Z');
    expect(advanceUtcPeriod(leapJan31, 'monthly', 31).toISOString()).toBe('2028-02-29T00:00:00.000Z');
    expect(advanceUtcPeriod(new Date('2028-02-29T00:00:00.000Z'), 'yearly', 29).toISOString()).toBe('2029-02-28T00:00:00.000Z');
  });

  it('computes floored mid-cycle upgrade proration in integer VND', () => {
    const start = new Date('2026-11-01T00:00:00.000Z');
    const end = new Date('2026-12-01T00:00:00.000Z'); // 30 days
    const mid = new Date('2026-11-16T00:00:00.000Z'); // 15 days left (exact half)
    const proration = computeUpgradeProrationVnd({
      oldPriceVnd: 199_000,
      newPriceVnd: 999_000,
      periodStart: start,
      periodEnd: end,
      now: mid,
    });
    expect(proration).toBe(400_000);
  });

  it('computes coupon discounts with basis points flooring and max caps', () => {
    // 10% (1000 bps) off 199,000 = 19,900 -> customer pays 179,100 (docs/21 example)
    expect(computeCouponDiscountVnd({
      eligibleAmountVnd: 199_000,
      discountType: 'percent_bps',
      discountValue: 1000,
    })).toBe(19_900);

    // Cap enforcement
    expect(computeCouponDiscountVnd({
      eligibleAmountVnd: 999_000,
      discountType: 'percent_bps',
      discountValue: 2000,
      maxDiscountVnd: 100_000,
    })).toBe(100_000);

    // Cannot exceed eligible amount
    expect(computeCouponDiscountVnd({
      eligibleAmountVnd: 50_000,
      discountType: 'fixed_vnd',
      discountValue: 200_000,
    })).toBe(50_000);
  });

  it('splits partial refunds proportionally across wallet (floored) and bank (docs/22 example)', () => {
    const split = splitProportionalRefundVnd({
      approvedAmountVnd: 89_550,
      orderTotalVnd: 179_100,
      orderWalletAppliedVnd: 50_000,
      remainingWalletRefundableVnd: 50_000,
      remainingBankRefundableVnd: 129_100,
    });
    expect(split).toEqual({ walletRefundVnd: 25_000, bankRefundVnd: 64_550 });

    // Odd VND rounds wallet down and gives remainder to bank
    const oddSplit = splitProportionalRefundVnd({
      approvedAmountVnd: 10_001,
      orderTotalVnd: 20_000,
      orderWalletAppliedVnd: 10_000,
      remainingWalletRefundableVnd: 10_000,
      remainingBankRefundableVnd: 10_000,
    });
    expect(oddSplit).toEqual({ walletRefundVnd: 5_000, bankRefundVnd: 5_001 });
  });

  it('computes Asia/Ho_Chi_Minh daily limit keys and UTC MAU windows accurately', () => {
    expect(vietnamDayKey(new Date('2026-11-25T16:59:59.000Z'))).toBe('2026-11-25');
    expect(vietnamDayKey(new Date('2026-11-25T17:00:00.000Z'))).toBe('2026-11-26');
    const win = currentUtcMonthWindow(new Date('2026-11-25T08:00:00.000Z'));
    expect(win.monthUtc).toBe('2026-11');
    expect(win.resetAt.toISOString()).toBe('2026-12-01T00:00:00.000Z');
  });

  it('identifies minimum eligible plan per quota bucket in default catalog v1', () => {
    const catalog = defaultCatalogSnapshot();
    expect(minimumPlanForBucket(catalog, 'oidc.clients')).toBe('free');
    expect(minimumPlanForBucket(catalog, 'org.members')).toBe('pro');
    expect(minimumPlanForBucket(catalog, 'enterprise.sso_connections')).toBe('business');
    expect(minimumPlanForBucket(catalog, 'directory.scim_sources')).toBe('business');
  });
});

describe('Docs 21 — Double-Entry Ledger & SePay Webhook Verification', () => {
  it('enforces strict balanced positive integer VND postings', () => {
    expect(assertBalancedPostings([
      { account: 'bank_clearing', direction: 'debit', amountVnd: 129_100 },
      { account: 'unallocated_receipts', direction: 'credit', amountVnd: 129_100 },
    ])).toBe(129_100);

    expect(() => assertBalancedPostings([
      { account: 'wallet_liability', direction: 'debit', amountVnd: 50_000 },
      { account: 'service_revenue_clearing', direction: 'credit', amountVnd: 49_999 },
    ])).toThrow(/equal credits/i);

    expect(() => assertBalancedPostings([
      { account: 'wallet_liability', direction: 'debit', amountVnd: 100.5 },
      { account: 'service_revenue_clearing', direction: 'credit', amountVnd: 100.5 },
    ])).toThrow(/integer VND/i);
  });

  it('verifies SePay HMAC-SHA256 signatures, timestamp freshness, rotation overlap, and Apikey auth', () => {
    const settings = {
      get: (key: string) => ({
        KSSO_SEPAY_WEBHOOK_SECRET: 'active-webhook-secret-123',
        KSSO_SEPAY_WEBHOOK_PREVIOUS_SECRET: 'previous-webhook-secret-999',
      }[key] ?? ''),
    };
    const sepay = new SepayService(
      {} as never, settings as never, {} as never, {} as never, {} as never, {} as never, {} as never, {} as never,
    );
    const rawBody = Buffer.from('{"id":1001,"transferAmount":129100}', 'utf8');
    const nowMs = 1_764_000_000_000;
    const ts = String(Math.floor(nowMs / 1000));
    const goodSig = createHmac('sha256', 'active-webhook-secret-123').update(`${ts}.`).update(rawBody).digest('hex');
    const prevSig = createHmac('sha256', 'previous-webhook-secret-999').update(`${ts}.`).update(rawBody).digest('hex');

    expect(sepay.verifyWebhookAuth({ rawBody, signatureHeader: goodSig, timestampHeader: ts, nowMs })).toBe(true);
    expect(sepay.verifyWebhookAuth({ rawBody, signatureHeader: `sha256=${prevSig}`, timestampHeader: ts, nowMs })).toBe(true);
    // Reject tampered raw body
    expect(sepay.verifyWebhookAuth({ rawBody: Buffer.from('{"id":1001,"transferAmount":1}', 'utf8'), signatureHeader: goodSig, timestampHeader: ts, nowMs })).toBe(false);
    // Reject raw-body-only signature that does not bind the verified timestamp (docs/21)
    const rawOnlySig = createHmac('sha256', 'active-webhook-secret-123').update(rawBody).digest('hex');
    expect(sepay.verifyWebhookAuth({ rawBody, signatureHeader: rawOnlySig, timestampHeader: ts, nowMs })).toBe(false);
    // Reject stale timestamp (> 5 min)
    expect(sepay.verifyWebhookAuth({ rawBody, signatureHeader: goodSig, timestampHeader: String(Number(ts) - 301), nowMs })).toBe(false);
    // Accept SePay Apikey header for active and previous secret, reject wrong key
    expect(sepay.verifyWebhookAuth({ rawBody, authorizationHeader: 'Apikey active-webhook-secret-123' })).toBe(true);
    expect(sepay.verifyWebhookAuth({ rawBody, authorizationHeader: 'Apikey previous-webhook-secret-999' })).toBe(true);
    expect(sepay.verifyWebhookAuth({ rawBody, authorizationHeader: 'Apikey wrong-secret' })).toBe(false);
  });

  it('extracts payment codes, normalizes bank accounts, and masks references safely', () => {
    expect(extractPaymentCode('KSSO', null, 'Thanh toan don KSSOAB12CD34EF qua VietQR')).toBe('KSSOAB12CD34EF');
    expect(extractPaymentCode('KSSO', 'ksso11223344', 'khac')).toBe('KSSO11223344');
    expect(extractPaymentCode('KSSO', null, 'Khong co ma thanh toan')).toBeUndefined();
    expect(normalizeBankAccount('0123-4567 89')).toBe('0123456789');
    expect(maskBankReference('FT263291234567')).toBe('FT2***4567');
  });
});

describe('Docs 24 — Quota Threshold Calculations & Notification Hub Delivery', () => {
  it('links actionable quota offers to checkout for the selected billing account', async () => {
    const contact = { getPublished: vi.fn().mockResolvedValue({ commercialContactReady: true }) };
    const quotas = new QuotaService(
      { primaryTime: async () => new Date('2026-11-25T10:00:00Z') } as never,
      { get: () => true } as never, {} as never, {} as never, contact as never,
    );
    vi.spyOn(quotas, 'getPublishedCatalog').mockResolvedValue(defaultCatalogSnapshot());
    const account = { _id: 'org-account', ownerType: 'org' } as const;
    const offersFor = (canPurchase: boolean) => quotas.buildOffers(account as never, { planCode: 'free' } as never, 'oidc.clients', canPurchase);
    const offers = await offersFor(true);
    expect(offers.find(o => o.kind === 'addon')?.actionPath)
      .toBe('/account/billing?account=org-account&kind=quota_addon&sku=addon_oidc_clients_5');
    expect(offers.find(o => o.kind === 'upgrade')?.actionPath)
      .toBe('/account/billing?account=org-account&kind=subscription_new&plan=pro');
    expect(await offersFor(false)).toEqual([expect.objectContaining({ kind: 'request_admin' })]);
    contact.getPublished.mockResolvedValue({ commercialContactReady: false });
    expect((await offersFor(true)).every(offer => !offer.actionPath)).toBe(true);
  });

  it('evaluates 80%, 95%, 100%, and unavailable quota levels accurately (cap=25 example)', () => {
    const quotaSvc = new QuotaService({} as never, {} as never, {} as never, {} as never, {} as never);
    expect(quotaSvc.computeLevel(0, 0)).toBe('unavailable');
    expect(quotaSvc.computeLevel(25, 19)).toBe('ok');
    expect(quotaSvc.computeLevel(25, 20)).toBe('warn_80');   // ceil(25*0.8) = 20
    expect(quotaSvc.computeLevel(25, 23)).toBe('warn_80');
    expect(quotaSvc.computeLevel(25, 24)).toBe('warn_95');   // ceil(25*0.95) = 24
    expect(quotaSvc.computeLevel(25, 25)).toBe('exhausted');
  });

  it('enforces per-user notification read-through sequence semantics & org membership filtering', async () => {
    const recipients: Array<{
      _id: string; eventId: string; notificationId: string; recipientId: string;
      channel: 'in_app'; sequence: number; orgId?: string; category: string; readAt?: Date; createdAt: Date; purgeAt: Date;
    }> = [
        { _id: 'r1', eventId: 'e1', notificationId: 'n1', recipientId: 'u1', channel: 'in_app', sequence: 1, category: 'billing', createdAt: new Date(), purgeAt: new Date(Date.now() + 86400_000) },
        { _id: 'r2', eventId: 'e2', notificationId: 'n2', recipientId: 'u1', channel: 'in_app', sequence: 2, orgId: 'org-A', category: 'quota', createdAt: new Date(), purgeAt: new Date(Date.now() + 86400_000) },
        { _id: 'r3', eventId: 'e3', notificationId: 'n3', recipientId: 'u1', channel: 'in_app', sequence: 3, orgId: 'org-B', category: 'quota', createdAt: new Date(), purgeAt: new Date(Date.now() + 86400_000) },
      ];
    const notifs = new Map([
      ['n1', { _id: 'n1', eventId: 'e1', type: 'order.paid', category: 'billing', scope: 'personal', title: { vi: '1', en: '1' }, body: { vi: '1', en: '1' }, metadata: {}, createdAt: new Date(), purgeAt: new Date(Date.now() + 86400_000) }],
      ['n2', { _id: 'n2', eventId: 'e2', type: 'quota.warning', category: 'quota', scope: 'org', orgId: 'org-A', title: { vi: '2', en: '2' }, body: { vi: '2', en: '2' }, metadata: {}, createdAt: new Date(), purgeAt: new Date(Date.now() + 86400_000) }],
      ['n3', { _id: 'n3', eventId: 'e3', type: 'quota.warning', category: 'quota', scope: 'org', orgId: 'org-B', title: { vi: '3', en: '3' }, body: { vi: '3', en: '3' }, metadata: {}, createdAt: new Date(), purgeAt: new Date(Date.now() + 86400_000) }],
    ]);

    // User u1 is active ONLY in org-A (removed from org-B)
    const mockDb = {
      primaryTime: vi.fn().mockResolvedValue(new Date()),
      collection: (name: string) => {
        if (name === 'org_memberships') {
          return { find: () => ({ toArray: async () => [{ orgId: 'org-A' }] }) };
        }
        if (name === 'notification_recipients') {
          return {
            findOne: async (q: Record<string, unknown>) =>
              recipients.find((r) => r.recipientId === q.recipientId && r.notificationId === q.notificationId) ?? null,
          };
        }
        if (name === 'notifications') {
          return { findOne: async (q: Record<string, unknown>) => notifs.get(String(q._id)) ?? null };
        }
        throw new Error(`Unexpected collection ${name}`);
      },
    };
    const svc = new NotificationsService(mockDb as never);
    // Allowed: personal (n1) and active org-A (n2)
    await expect(svc.getDetail('u1', 'n1')).resolves.toMatchObject({ id: 'n1', sequence: 1 });
    await expect(svc.getDetail('u1', 'n2')).resolves.toMatchObject({ id: 'n2', orgId: 'org-A' });
    // Denied (404): removed org-B (n3) cannot be read even via deep link!
    await expect(svc.getDetail('u1', 'n3')).rejects.toMatchObject({ code: 'not_found' });
  });
});

describe('Docs 26 & 23 — General Settings Validation, Public DTO, SEO Sitemap & RBAC', () => {
  it('validates General Settings draft inputs strictly (rejects CRLF, HTML, bad E.164, bad timezone)', () => {
    const valid = generalSettingsDraftInputSchema.safeParse({
      support: {
        email: 'support@kwork.io.vn',
        phoneE164: '+84901234567',
        hours: { vi: 'T2-T6 08:30-17:30', en: 'Mon-Fri 08:30-17:30' },
        timeZone: 'Asia/Ho_Chi_Minh',
      },
      business: {
        displayName: 'KWork SSO',
        legalName: 'Cong ty TNHH KWork',
        address: 'TP. Ho Chi Minh, Viet Nam',
        taxId: '0312345678',
      },
    });
    expect(valid.success).toBe(true);
    expect(formatPhoneDisplay('+84901234567')).toBe('0901 234 567');

    // Reject HTML injection in business name
    expect(generalSettingsDraftInputSchema.safeParse({
      support: { email: 'support@kwork.io.vn', phoneE164: '+84901234567', hours: { vi: 'a', en: 'b' }, timeZone: 'Asia/Ho_Chi_Minh' },
      business: { displayName: '<script>alert(1)</script>', legalName: 'Legal', address: 'Addr', taxId: '' },
    }).success).toBe(false);

    // Reject invalid E.164 phone
    expect(generalSettingsDraftInputSchema.safeParse({
      support: { email: 'support@kwork.io.vn', phoneE164: '0901234567', hours: { vi: 'a', en: 'b' }, timeZone: 'Asia/Ho_Chi_Minh' },
      business: { displayName: 'KWork', legalName: 'Legal', address: 'Addr', taxId: '' },
    }).success).toBe(false);

    // Reject invalid IANA timezone
    expect(generalSettingsDraftInputSchema.safeParse({
      support: { email: 'support@kwork.io.vn', phoneE164: '+84901234567', hours: { vi: 'a', en: 'b' }, timeZone: 'Mars/Olympus' },
      business: { displayName: 'KWork', legalName: 'Legal', address: 'Addr', taxId: '' },
    }).success).toBe(false);
  });

  it('caches published general settings and falls back to last-known-good on transient DB failure', async () => {
    const findOneState = vi.fn().mockResolvedValueOnce({ _id: 'singleton', publishedVersion: 2 });
    const findOneVersion = vi.fn().mockResolvedValueOnce({
      _id: 'v2',
      version: 2,
      status: 'published',
      support: {
        email: 'support@kwork.io.vn',
        emailVerified: true,
        phoneE164: '+84901234567',
        phoneVerified: true,
        hours: { vi: '08:30-17:30', en: '08:30-17:30' },
        timeZone: 'Asia/Ho_Chi_Minh',
      },
      business: { displayName: 'KWork', legalName: 'KWork Co', address: 'HCM', taxId: '0123' },
      publishedAt: new Date('2026-11-25T01:00:00.000Z'),
      createdAt: new Date(),
      updatedAt: new Date(),
      createdBy: 'admin-1',
      updatedBy: 'admin-1',
    });
    const mockDb = {
      collection: (name: string) => name === 'general_settings_state' ? { findOne: findOneState } : { findOne: findOneVersion },
    };
    const svc = new GeneralSettingsService(mockDb as never, {} as never, {} as never);
    const first = await svc.getPublished();
    expect(first.commercialContactReady).toBe(true);
    expect(first.support.mailto).toBe('mailto:support@kwork.io.vn');
    expect(first.support.tel).toBe('tel:+84901234567');
    expect(first.etag).toMatch(/^"gs-v2-/);

    // Cache hit avoids second DB query
    const second = await svc.getPublished();
    expect(second.etag).toBe(first.etag);
    expect(findOneState).toHaveBeenCalledTimes(1);

    // After cache invalidation + DB failure -> gracefully serves last-known-good
    svc.invalidateCache();
    findOneState.mockRejectedValueOnce(new Error('transient_network_error'));
    const fallback = await svc.getPublished();
    expect(fallback.version).toBe(2);
    expect(fallback.support.email).toBe('support@kwork.io.vn');
  });

  it('publishes only live public canonical URLs in SEO sitemap and blocks private paths in robots.txt', () => {
    expect(PUBLIC_PAGE_REGISTRY).toHaveLength(10);
    expect(INDEXABLE_PUBLIC_PATHS.size).toBe(10);
    expect(INDEXABLE_PUBLIC_PATHS.has('/')).toBe(true);
    expect(INDEXABLE_PUBLIC_PATHS.has('/login')).toBe(true);
    expect(INDEXABLE_PUBLIC_PATHS.has('/pricing')).toBe(true);
    expect(INDEXABLE_PUBLIC_PATHS.has('/contact')).toBe(true);

    const xml = buildSitemapXml('https://auth.kwork.io.vn');
    expect(xml).toContain('<loc>https://auth.kwork.io.vn/</loc>');
    expect(xml).toContain('<loc>https://auth.kwork.io.vn/login</loc>');
    expect(xml).toContain('<loc>https://auth.kwork.io.vn/pricing</loc>');
    expect(xml).not.toContain('/account');
    expect(xml).not.toContain('/internal');

    const robots = buildRobotsTxt('https://auth.kwork.io.vn');
    expect(robots).toContain('Disallow: /account');
    expect(robots).toContain('Disallow: /orgs');
    expect(robots).toContain('Disallow: /internal');
    expect(robots).toContain('Disallow: /scim/');
    expect(robots).toContain('Sitemap: https://auth.kwork.io.vn/sitemap.xml');
  });

  it('keeps strict RBAC separation across finance, marketing, settings, and regular user roles', () => {
    expect(effectivePermissions(['user'])).toEqual(['profile']);
    expect(effectivePermissions(['marketing_admin'])).toContain('billing:banners');
    expect(effectivePermissions(['marketing_admin'])).not.toContain('withdrawals:pay');
    expect(effectivePermissions(['marketing_admin'])).not.toContain('general_settings:publish');
    expect(effectivePermissions(['finance_approver'])).toContain('withdrawals:approve');
    expect(effectivePermissions(['finance_approver'])).not.toContain('withdrawals:pay');
    expect(effectivePermissions(['finance_operator'])).toContain('withdrawals:pay');
    expect(effectivePermissions(['finance_operator'])).not.toContain('withdrawals:approve');
    expect(effectivePermissions(['settings_admin'])).toContain('general_settings:publish');
    expect(effectivePermissions(['client_admin'])).not.toContain('general_settings:write');
  });

  it('registers migration 0007_enterprise_commerce_hub and parses new env defaults cleanly', () => {
    const env = parseEnvironment(baseEnv);
    expect(env.KSSO_BILLING_ENABLED).toBe(false);
    expect(env.KSSO_BILLING_ENFORCEMENT_MODE).toBe('observe');
    expect(env.KSSO_WITHDRAWALS_ENABLED).toBe(false);
    expect(env.KSSO_SEPAY_ENABLED).toBe(false);
    expect(env.KSSO_SEPAY_PAYMENT_PREFIX).toBe('KSSO');
    expect(WITHDRAWAL_POLICY_V1.minAmountVnd).toBe(50_000);
    expect(WITHDRAWAL_POLICY_V1.maxPerRequestVnd).toBe(5_000_000);
    expect(WITHDRAWAL_POLICY_V1.maxPerDayVnd).toBe(10_000_000);

    const mig0007 = MIGRATIONS.find((m) => m.id === '0007_enterprise_commerce_hub');
    expect(mig0007).toBeDefined();
    expect(Object.keys(mig0007!.indexes)).toEqual(expect.arrayContaining([
      'general_settings_versions',
      'organizations',
      'org_memberships',
      'scim_connectors',
      'billing_accounts',
      'wallets',
      'ledger_journals',
      'billing_orders',
      'payment_intents',
      'payment_provider_events',
      'bank_movements',
      'bank_movement_aliases',
      'refund_cases',
      'withdrawal_requests',
      'notification_outbox',
      'notification_recipients',
    ]));
  });
});

describe('Docs 18, 21 & 25 — Stateful Service Invariants (Last Owner, Ledger Reconciliation, Withdrawal SoD)', () => {
  it('blocks removing or demoting the last active owner of an organization (last_org_owner)', async () => {
    const now = new Date('2026-11-25T08:00:00.000Z');
    const mockDb = {
      transaction: async <T,>(work: (s: unknown) => Promise<T>) => work({}),
      lockState: vi.fn().mockResolvedValue(now),
      primaryTime: vi.fn().mockResolvedValue(now),
      collection: (name: string) => {
        if (name === 'organizations') {
          return {
            findOne: async () => ({ _id: 'org-1', slug: 'acme', name: 'Acme', status: 'active', version: 1 }),
            updateOne: async () => ({ modifiedCount: 1 }),
          };
        }
        if (name === 'org_memberships') {
          return {
            findOne: async () => ({ _id: 'mem-1', orgId: 'org-1', userId: 'u-owner', role: 'owner', status: 'active', assignedClientIds: [], version: 1 }),
            countDocuments: async () => 1, // Only 1 active owner left
          };
        }
        throw new Error(`Unexpected collection ${name}`);
      },
    };
    const mockAuth = { lock: vi.fn().mockResolvedValue({ user: { _id: 'u-owner' } }) };
    const orgSvc = new OrganizationsService(
      mockDb as never, mockAuth as never, {} as never, {} as never, {} as never, {} as never, {} as never, {} as never, {} as never, {} as never,
    );
    await expect(orgSvc.updateMember({} as never, 'org-1', 'mem-1', { role: 'member', version: 1 }))
      .rejects.toMatchObject({ code: 'last_org_owner' });
    await expect(orgSvc.removeMember({} as never, 'org-1', 'mem-1'))
      .rejects.toMatchObject({ code: 'last_org_owner' });
  });

  it('freezes wallet and records audit failure when ledger reconciliation detects projection mismatch', async () => {
    const now = new Date('2026-11-25T08:00:00.000Z');
    const walletUpdate = vi.fn().mockResolvedValue({ modifiedCount: 1 });
    const auditRecord = vi.fn().mockResolvedValue('ev-1');
    const mockDb = {
      transaction: async <T,>(work: (s: unknown) => Promise<T>) => work({}),
      lockState: vi.fn().mockResolvedValue(now),
      collection: (name: string) => {
        if (name === 'wallets') {
          return {
            findOne: async () => ({ _id: 'w-1', billingAccountId: 'ba-1', availableVnd: 999_000, heldVnd: 0, withdrawableVnd: 999_000, pendingRefundVnd: 0, frozen: false, version: 1 }),
            updateOne: walletUpdate,
          };
        }
        if (name === 'ledger_journals') {
          return {
            find: () => ({
              toArray: async () => [
                {
                  postings: [
                    { account: 'unallocated_receipts', direction: 'debit', amountVnd: 200_000 },
                    { account: 'wallet_liability', direction: 'credit', amountVnd: 200_000 },
                  ],
                },
              ],
            }),
          };
        }
        if (name === 'wallet_holds') {
          return { find: () => ({ toArray: async () => [] }) };
        }
        throw new Error(`Unexpected collection ${name}`);
      },
    };
    const ledgerSvc = new LedgerService(mockDb as never, { record: auditRecord } as never);
    const res = await ledgerSvc.reconcileWallet('ba-1');
    expect(res.matched).toBe(false);
    expect(res.expectedAvailableVnd).toBe(200_000);
    expect(res.materializedAvailableVnd).toBe(999_000);
    expect(res.frozen).toBe(true);
    expect(walletUpdate).toHaveBeenCalledOnce();
    expect(auditRecord).toHaveBeenCalledWith(
      expect.objectContaining({ action: 'wallet.reconciliation_mismatch', outcome: 'failure' }),
      expect.anything(),
    );
  });

  it('enforces separation of duties on withdrawal approval and transfer initiation', async () => {
    const mockDb = {
      transaction: async <T,>(work: (s: unknown) => Promise<T>) => work({}),
      collection: () => ({
        findOne: async () => ({
          _id: 'wd-1',
          billingAccountId: 'ba-1',
          requestedBy: 'admin-A',
          approvedBy: 'admin-B',
          status: 'approved',
          version: 2,
        }),
      }),
    };
    const mockAuthSameAsApprover = { lock: vi.fn().mockResolvedValue({ user: { _id: 'admin-B' } }) };
    const svc = new WithdrawalsService(
      mockDb as never, {} as never, {} as never, mockAuthSameAsApprover as never, {} as never, {} as never, {} as never, {} as never,
    );
    // Approver (admin-B) cannot also begin bank transfer!
    await expect(svc.beginTransfer({} as never, 'wd-1', { expectedVersion: 2 }))
      .rejects.toMatchObject({ code: 'separation_of_duties' });

    // Requester (admin-A) cannot approve their own withdrawal!
    const mockDbReview = {
      transaction: async <T,>(work: (s: unknown) => Promise<T>) => work({}),
      collection: () => ({
        findOne: async () => ({
          _id: 'wd-1',
          billingAccountId: 'ba-1',
          requestedBy: 'admin-A',
          status: 'under_review',
          version: 2,
        }),
      }),
    };
    const mockAuthSameAsRequester = { lock: vi.fn().mockResolvedValue({ user: { _id: 'admin-A' } }) };
    const svc2 = new WithdrawalsService(
      mockDbReview as never, {} as never, {} as never, mockAuthSameAsRequester as never, {} as never, {} as never, {} as never, {} as never,
    );
    await expect(svc2.approveWithdrawal({} as never, 'wd-1', { expectedVersion: 2 }))
      .rejects.toMatchObject({ code: 'separation_of_duties' });
  });
});

describe('Security & Financial Review Regression Tests (P1 & P2 Hardening)', () => {
  it('verifies organization domains exclusively via independent DNS TXT resolution', async () => {
    const now = new Date('2026-11-25T09:00:00.000Z');
    const domainDoc = {
      _id: 'dom-1',
      orgId: 'org-1',
      domain: 'acme.example',
      domainNormalized: 'acme.example',
      verificationToken: 'secret-tok-123',
      status: 'pending',
      challengeExpiresAt: new Date(now.getTime() + 3_600_000),
    };
    const updateOne = vi.fn().mockResolvedValue({ modifiedCount: 1 });
    const mockDb = {
      transaction: async <T,>(work: (s: unknown) => Promise<T>) => work({}),
      primaryTime: vi.fn().mockResolvedValue(now),
      collection: (name: string) => {
        if (name === 'organizations') return { findOne: async () => ({ _id: 'org-1', name: 'Acme', status: 'active' }) };
        if (name === 'org_memberships') return { findOne: async () => ({ orgId: 'org-1', userId: 'u-1', role: 'owner', status: 'active' }) };
        if (name === 'org_domains') return { findOne: async () => domainDoc, updateOne };
        throw new Error(`Unexpected collection ${name}`);
      },
    };
    const mockKeys = { equal: (a: string, b: string) => a === b };
    const mockAuth = { lock: vi.fn().mockResolvedValue({ user: { _id: 'u-1' } }) };
    const mockAudit = { record: vi.fn().mockResolvedValue('ev') };
    const orgSvc = new OrganizationsService(
      mockDb as never, mockAuth as never, mockAudit as never, mockKeys as never, {} as never, {} as never, {} as never, {} as never, {} as never, {} as never,
    );

    // Fails when DNS TXT lookup does not contain the issued challenge
    await expect(
      orgSvc.verifyDomain({ user: { _id: 'u-1' } } as never, 'org-1', 'dom-1', {}, async () => [['v=spf1 ~all']]),
    ).rejects.toMatchObject({ code: 'domain_verification_failed' });
    expect(updateOne).not.toHaveBeenCalled();

    // Succeeds when real TXT lookup returns the matching verification record
    const verified = await orgSvc.verifyDomain(
      { user: { _id: 'u-1' } } as never,
      'org-1',
      'dom-1',
      {},
      async (host) => (host === '_ksso-verify.acme.example' ? [['k-sso-domain-verify=', 'secret-tok-123']] : []),
    );
    expect(verified.status).toBe('verified');
    expect(verified.verifiedTxtHost).toBe('_ksso-verify.acme.example');
    expect(updateOne).toHaveBeenCalledOnce();
  });

  it('denies OIDC org client access after member suspension or removal from assigned group', async () => {
    let membership: { role: string; assignedClientIds: string[] } | null = null;
    let restrictedGroups: Array<{ memberUserIds: string[] }> = [];
    const mockDb = {
      collection: (name: string) => {
        if (name === 'organizations') return { findOne: async () => ({ _id: 'org-1', status: 'active' }) };
        if (name === 'org_memberships') return { findOne: async () => membership };
        if (name === 'org_groups') return { find: () => ({ toArray: async () => restrictedGroups }) };
        throw new Error(`Unexpected collection ${name}`);
      },
    };
    const clients = new ClientsService(mockDb as never, {} as never, {} as never, {} as never, {} as never, {} as never);

    // Suspended/removed member (no active membership) -> denied
    await expect(clients.hasOrgClientAccess({ clientId: 'corp-app', orgId: 'org-1' }, 'u-offboarded')).resolves.toBe(false);

    // Active member when app is unrestricted -> allowed
    membership = { role: 'member', assignedClientIds: [] };
    await expect(clients.hasOrgClientAccess({ clientId: 'corp-app', orgId: 'org-1' }, 'u-active')).resolves.toBe(true);

    // Active member when app is restricted to a group not containing user -> denied
    restrictedGroups = [{ memberUserIds: ['u-other'] }];
    await expect(clients.hasOrgClientAccess({ clientId: 'corp-app', orgId: 'org-1' }, 'u-active')).resolves.toBe(false);

    // Member inside assigned group -> allowed
    restrictedGroups = [{ memberUserIds: ['u-active'] }];
    await expect(clients.hasOrgClientAccess({ clientId: 'corp-app', orgId: 'org-1' }, 'u-active')).resolves.toBe(true);
  });

  it('rejects withdrawal settlement on actualPaidVnd mismatch or bank reference mismatch, and rejects approval on revoked bank', async () => {
    const now = new Date('2026-11-25T09:00:00.000Z');
    const mockAuth = { lock: vi.fn().mockResolvedValue({ user: { _id: 'admin-reconciler' } }) };
    const mockSettings = { get: () => false };

    // 1) Underpaid transfer (actualPaidVnd < netVnd) MUST NOT settle as paid
    const mockDbUnderpaid = {
      transaction: async <T,>(work: (s: unknown) => Promise<T>) => work({}),
      lockState: vi.fn().mockResolvedValue(now),
      collection: (name: string) => {
        if (name === 'withdrawal_requests') {
          return {
            findOne: async () => ({
              _id: 'wd-1', billingAccountId: 'ba-1', amountVnd: 100_000, feeVnd: 0, netVnd: 100_000,
              status: 'reconciling', bankReference: 'FT12345', actualPaidVnd: 90_000, version: 4,
            }),
          };
        }
        return { findOne: async () => null };
      },
    };
    const wdSvc = new WithdrawalsService(
      mockDbUnderpaid as never, mockSettings as never, {} as never, mockAuth as never, {} as never, {} as never, {} as never, {} as never,
    );
    await expect(
      wdSvc.reconcileWithdrawal({} as never, 'wd-1', { expectedVersion: 4, outcome: 'paid', bankReference: 'FT12345', evidence: 'Checked statement' }),
    ).rejects.toMatchObject({ code: 'payout_amount_mismatch' });

    // 2) Reference mismatch MUST NOT overwrite bankReference
    await expect(
      wdSvc.reconcileWithdrawal({} as never, 'wd-1', { expectedVersion: 4, outcome: 'paid', bankReference: 'FT99999', evidence: 'Wrong ref' }),
    ).rejects.toMatchObject({ code: 'payout_reference_mismatch' });

    // 3) Approval rejects if beneficiary bank account was revoked after submission
    const mockDbRevokedBank = {
      transaction: async <T,>(work: (s: unknown) => Promise<T>) => work({}),
      lockState: vi.fn().mockResolvedValue(now),
      collection: (name: string) => {
        if (name === 'withdrawal_requests') {
          return {
            findOne: async () => ({
              _id: 'wd-2', billingAccountId: 'ba-1', bankAccountId: 'bank-1', requestedBy: 'user-1',
              amountVnd: 100_000, status: 'under_review', holdId: 'hold-1', version: 2,
            }),
          };
        }
        if (name === 'verified_bank_accounts') return { findOne: async () => null };
        return { findOne: async () => null };
      },
    };
    const wdSvc2 = new WithdrawalsService(
      mockDbRevokedBank as never, mockSettings as never, {} as never, mockAuth as never, {} as never, {} as never, {} as never, {} as never,
    );
    await expect(
      wdSvc2.approveWithdrawal({} as never, 'wd-2', { expectedVersion: 2 }),
    ).rejects.toMatchObject({ code: 'bank_account_revoked' });
  });

  it('claws back wallet balance when approving refund of a wallet_topup order and blocks refund if spent', async () => {
    const now = new Date('2026-11-25T09:00:00.000Z');
    const postJournal = vi.fn().mockResolvedValue({ journal: { _id: 'j-1' }, created: true });
    const mockAuth = { lock: vi.fn().mockResolvedValue({ user: { _id: 'admin-approver' } }) };
    const mockDb = {
      transaction: async <T,>(work: (s: unknown) => Promise<T>) => work({}),
      lockState: vi.fn().mockResolvedValue(now),
      collection: (name: string) => {
        if (name === 'refund_cases') {
          return {
            findOne: async () => ({
              _id: 'rc-1', caseCode: 'RFD-1', billingAccountId: 'ba-1', orderId: 'ord-topup',
              kind: 'order_refund', requestedBy: 'user-1', requestedAmountVnd: 200_000, status: 'verifying', version: 2,
            }),
            find: () => ({ toArray: async () => [] }),
            findOneAndUpdate: async () => ({
              _id: 'rc-1', caseCode: 'RFD-1', billingAccountId: 'ba-1', orderId: 'ord-topup',
              kind: 'order_refund', requestedBy: 'user-1', requestedAmountVnd: 200_000, approvedAmountVnd: 200_000,
              walletRefundVnd: 0, bankRefundVnd: 200_000, status: 'approved', version: 3, timeline: [], createdAt: now, updatedAt: now,
            }),
          };
        }
        if (name === 'billing_accounts') return { findOne: async () => ({ _id: 'ba-1', ownerType: 'user', ownerId: 'user-1' }) };
        if (name === 'billing_orders') {
          return {
            findOne: async () => ({
              _id: 'ord-topup', orderCode: 'ORD-TOPUP', kind: 'wallet_topup', status: 'paid',
              totalVnd: 200_000, walletAppliedVnd: 0, qrAmountVnd: 200_000,
            }),
          };
        }
        throw new Error(`Unexpected collection ${name}`);
      },
    };

    // Case A: Wallet spent (only 50k left) -> rejected!
    const spentLedger = { getWallet: async () => ({ availableVnd: 50_000, withdrawableVnd: 50_000, frozen: false }), postJournal };
    const refundsSpent = new RefundsService(
      mockDb as never, mockAuth as never, { record: vi.fn() } as never, {} as never, spentLedger as never, {} as never, { enqueue: vi.fn() } as never,
    );
    await expect(
      refundsSpent.approveRefund({} as never, 'rc-1', { approvedAmountVnd: 200_000, note: 'Refund topup', expectedVersion: 2 }),
    ).rejects.toMatchObject({ code: 'insufficient_unspent_topup' });
    expect(postJournal).not.toHaveBeenCalled();

    // Case B: Wallet still has full 200k -> debits wallet_liability & reduces available/withdrawable!
    const fullLedger = { getWallet: async () => ({ availableVnd: 200_000, withdrawableVnd: 200_000, frozen: false }), postJournal };
    const refundsOk = new RefundsService(
      mockDb as never, mockAuth as never, { record: vi.fn() } as never, {} as never, fullLedger as never, {} as never, { enqueue: vi.fn() } as never,
    );
    await refundsOk.approveRefund({} as never, 'rc-1', { approvedAmountVnd: 200_000, note: 'Refund topup', expectedVersion: 2 });
    expect(postJournal).toHaveBeenCalledWith(
      expect.objectContaining({
        kind: 'deposit_refund_approved',
        walletDelta: expect.objectContaining({ availableDeltaVnd: -200_000, withdrawableDeltaVnd: -200_000, pendingRefundDeltaVnd: 200_000 }),
      }),
      expect.anything(),
    );
  });

  it('revokes only the linked future renewal when cumulative approved refunds cover its price', async () => {
    const now = new Date('2026-11-25T09:00:00Z');
    const rc = {
      _id: 'refund', orderId: 'renewal', billingAccountId: 'account', requestedBy: 'buyer',
      kind: 'order_refund', status: 'verifying', version: 1, requestedAmountVnd: 60_000,
      caseCode: 'RFD-1', timeline: [], createdAt: now, updatedAt: now,
    };
    const revoke = vi.fn().mockResolvedValue({ modifiedCount: 1 });
    const releasePeriodKey = vi.fn().mockResolvedValue({ modifiedCount: 1 });
    const db = {
      transaction: async <T,>(work: (session: unknown) => Promise<T>) => work({}),
      lockState: async () => now,
      collection: (name: string) => {
        if (name === 'refund_cases') return {
          findOne: async () => rc, findOneAndUpdate: async () => rc,
          find: () => ({ toArray: async () => [{ walletRefundVnd: 40_000 }] }),
        };
        if (name === 'billing_accounts') return { findOne: async () => ({ _id: 'account', ownerType: 'user', ownerId: 'buyer' }) };
        if (name === 'billing_orders') return {
          findOne: async () => ({
            _id: 'renewal', kind: 'subscription_renewal', totalVnd: 100_000, walletAppliedVnd: 100_000,
            qrAmountVnd: 0, status: 'paid', targetPeriodKey: 'pro:monthly:2026-12-01',
          }),
          updateOne: releasePeriodKey,
        };
        if (name === 'subscriptions') return { updateOne: revoke };
        throw new Error(`Unexpected collection ${name}`);
      },
    };
    const refunds = new RefundsService(db as never, { lock: async () => ({ user: { _id: 'finance' } }) } as never,
      { record: vi.fn() } as never, {} as never, { postJournal: vi.fn() } as never, {} as never, { enqueue: vi.fn() } as never);
    await refunds.approveRefund({} as never, rc._id, { approvedAmountVnd: 59_999, note: 'Partial', expectedVersion: 1 });
    expect(revoke).not.toHaveBeenCalled();
    await refunds.approveRefund({} as never, rc._id, { approvedAmountVnd: 60_000, note: 'Remaining balance', expectedVersion: 1 });
    expect(revoke).toHaveBeenCalledWith(
      { billingAccountId: 'account', 'pendingRenewal.orderId': 'renewal', 'pendingRenewal.periodStart': { $gt: now } },
      { $unset: { pendingRenewal: '' }, $set: { updatedAt: now }, $inc: { version: 1 } }, expect.anything(),
    );
    expect(releasePeriodKey).toHaveBeenCalledOnce();
  });

  it('validates composite time+id cursors and rejects unsupported SCIM filters with invalidFilter', async () => {
    const t = new Date('2026-11-25T09:00:00.000Z');
    const cursor = encodeTimeIdCursor(t, 'order-uuid-1');
    const parsed = parseTimeIdCursor(cursor);
    expect(parsed.createdAt.toISOString()).toBe(t.toISOString());
    expect(parsed.id).toBe('order-uuid-1');
    expect(() => parseTimeIdCursor('invalid-raw-uuid')).toThrow(/invalid/i);

    const scim = new ScimService({} as never, {} as never, {} as never, {} as never, {} as never, {} as never);
    await expect(
      scim.listScimUsers({ orgId: 'org-1' } as never, 'https://auth.kwork.io.vn', { filter: 'emails.value co "acme"', startIndex: 1, count: 25 }),
    ).rejects.toMatchObject({ scimType: 'invalidFilter' });
  });

  it('increments general settings draft revision on every save and rejects concurrent stale revision', async () => {
    const now = new Date('2026-11-25T09:00:00.000Z');
    const existingDraft = {
      _id: 'gs-1',
      version: 2,
      revision: 3,
      status: 'verifying',
      support: { email: 'support@kwork.io.vn', emailVerified: false, phoneE164: '+84901234567', phoneVerified: false, hours: { vi: 'a', en: 'b' }, timeZone: 'Asia/Ho_Chi_Minh' },
      business: { displayName: 'KWork', legalName: 'KWork Co', address: 'HCM', taxId: '' },
      createdAt: now,
      createdBy: 'a1',
      updatedAt: now,
      updatedBy: 'a1',
    };
    const mockDb = {
      transaction: async <T,>(work: (s: unknown) => Promise<T>) => work({}),
      lockState: vi.fn().mockResolvedValue(now),
      collection: (name: string) => {
        if (name === 'general_settings_state') return { findOne: async () => ({ _id: 'singleton', draftVersion: 2, publishedVersion: 1, latestVersion: 2 }) };
        if (name === 'general_settings_versions') {
          return {
            findOne: async () => existingDraft,
            findOneAndUpdate: async (_q: unknown, update: { $set: Record<string, unknown> }) => ({ ...existingDraft, ...update.$set }),
          };
        }
        throw new Error(`Unexpected collection ${name}`);
      },
    };
    const svc = new GeneralSettingsService(
      mockDb as never,
      { lock: vi.fn().mockResolvedValue({ user: { _id: 'admin-2' } }) } as never,
      { record: vi.fn() } as never,
    );
    const payload = {
      support: { email: 'support@kwork.io.vn', phoneE164: '+84901234567', hours: { vi: 'T2-T6', en: 'Mon-Fri' }, timeZone: 'Asia/Ho_Chi_Minh' },
      business: { displayName: 'KWork Updated', legalName: 'KWork Co', address: 'HCM', taxId: '' },
    };

    // Stale revision 2 (current is 3) -> 409 conflict!
    await expect(svc.saveDraft({} as never, payload, { version: 2, revision: 2 }))
      .rejects.toMatchObject({ code: 'version_conflict' });

    // Omitting revision when editing existing draft -> 428 precondition_required!
    await expect(svc.saveDraft({} as never, payload, { version: 2 }))
      .rejects.toMatchObject({ code: 'precondition_required' });
    await expect(svc.verifyContact({} as never, { version: 2, channel: 'email', evidence: 'verified via ticket' }))
      .rejects.toMatchObject({ code: 'precondition_required' });
    await expect(svc.publish({} as never, { expectedVersion: 2 }))
      .rejects.toMatchObject({ code: 'precondition_required' });

    // Current revision 3 -> increments to revision 4 & returns updated ETag!
    const saved = await svc.saveDraft({} as never, payload, { version: 2, revision: 3 });
    expect(saved.revision).toBe(4);
    expect(saved.etag).toBe('"gs-v2-r4"');
  });
});

describe('Round-2 Review Regression Tests (SePay v2, Refunds, Commerce, Withdrawals, SCIM, SSE)', () => {
  it('enforces refund kind/source binding, avoids double-deduction on partial unallocated refunds, and reopens review case on reject', async () => {
    const now = new Date('2026-11-25T10:00:00.000Z');
    const mockAuth = { lock: vi.fn().mockResolvedValue({ user: { _id: 'admin-1' } }) };
    const mockCommerce = { authorizeBillingAccount: vi.fn().mockResolvedValue({ _id: 'ba-1', ownerType: 'user', ownerId: 'admin-1' }) };
    const movementUpdates: Array<{ filter: unknown; update: unknown }> = [];
    const reviewUpdates: Array<{ filter: unknown; update: unknown }> = [];

    const mockDb = {
      transaction: async <T,>(work: (s: unknown) => Promise<T>) => work({}),
      lockState: vi.fn().mockResolvedValue(now),
      primaryTime: vi.fn().mockResolvedValue(now),
      collection: (name: string) => {
        if (name === 'payment_review_cases') {
          return {
            findOne: async () => ({ _id: 'rev-1', billingAccountId: 'ba-1', movementId: 'mv-1', amountVnd: 100_000, reason: 'unmatched_code', status: 'open' }),
            updateOne: async (filter: unknown, update: unknown) => { reviewUpdates.push({ filter, update }); return { modifiedCount: 1 }; },
          };
        }
        if (name === 'bank_movements') {
          return {
            findOne: async () => ({
              _id: 'mv-1', direction: 'in', amountVnd: 100_000, refundedAmountVnd: 40_000, reservedRefundAmountVnd: 0,
              allocationStatus: 'refund_pending', receiptBooked: true,
            }),
            updateOne: async (filter: unknown, update: unknown) => { movementUpdates.push({ filter, update }); return { modifiedCount: 1 }; },
          };
        }
        if (name === 'refund_cases') {
          return {
            find: (q: Record<string, unknown>) => ({
              // Only open statuses should be queried; if 'refunded' were included it would double-deduct 40,000!
              toArray: async () => {
                const statuses = (q.status as { $in?: string[] } | undefined)?.$in ?? [];
                return statuses.includes('refunded') ? [{ _id: 'rc-old', approvedAmountVnd: 40_000, status: 'refunded' }] : [];
              },
            }),
            insertOne: async () => ({ insertedId: 'rc-new' }),
            findOne: async () => ({
              _id: 'rc-reject', caseCode: 'RFD-REJ', billingAccountId: 'ba-1', kind: 'unallocated_payment',
              paymentReviewCaseId: 'rev-1', movementId: 'mv-1', requestedBy: 'u-1', requestedAmountVnd: 60_000,
              status: 'submitted', version: 1, timeline: [], createdAt: now, updatedAt: now,
            }),
            findOneAndUpdate: async () => ({
              _id: 'rc-reject', caseCode: 'RFD-REJ', billingAccountId: 'ba-1', kind: 'unallocated_payment',
              paymentReviewCaseId: 'rev-1', movementId: 'mv-1', requestedBy: 'u-1', requestedAmountVnd: 60_000,
              status: 'rejected', version: 2, timeline: [], createdAt: now, updatedAt: now,
            }),
            countDocuments: async () => 0,
          };
        }
        if (name === 'billing_accounts') return { findOne: async () => ({ _id: 'ba-1', ownerType: 'user', ownerId: 'u-1' }) };
        if (name === 'billing_orders') {
          return {
            findOne: async (q: Record<string, unknown>) => {
              // Cross-account order belongs to ba-other, NOT ba-1!
              if (q._id === 'ord-other' && q.billingAccountId === 'ba-1') return null;
              return { _id: 'ord-other', billingAccountId: 'ba-other', status: 'paid', totalVnd: 100_000 };
            },
          };
        }
        throw new Error(`Unexpected collection ${name}`);
      },
    };
    const svc = new RefundsService(
      mockDb as never, mockAuth as never, { record: vi.fn() } as never, mockCommerce as never,
      { getWallet: async () => ({ availableVnd: 500_000, withdrawableVnd: 500_000, frozen: false }), postJournal: vi.fn() } as never,
      {} as never, { enqueue: vi.fn() } as never,
    );

    // 1. deposit_refund MUST NOT accept an orderId
    await expect(
      svc.submitRefund({} as never, 'ba-1', { kind: 'deposit_refund', orderId: 'ord-other', requestedAmountVnd: 50_000, reason: 'Cross-source attempt' }),
    ).rejects.toMatchObject({ code: 'invalid_input' });

    // 2. Partial unallocated refund of remaining 60,000 VND succeeds (40,000 already refunded is counted once)
    const created = await svc.submitRefund({} as never, 'ba-1', {
      kind: 'unallocated_payment', paymentReviewCaseId: 'rev-1', requestedAmountVnd: 60_000, reason: 'Remaining 60k refund',
    });
    expect(created.requestedAmountVnd).toBe(60_000);

    // 3. Rejecting unallocated_payment refund restores movement -> review_required and review case -> open
    await svc.rejectRefund({} as never, 'rc-reject', { expectedVersion: 1, reason: 'Customer opted for wallet credit' });
    expect(movementUpdates).toContainEqual(expect.objectContaining({
      update: expect.objectContaining({ $set: expect.objectContaining({ allocationStatus: 'review_required' }) }),
    }));
    expect(reviewUpdates).toContainEqual(expect.objectContaining({
      update: expect.objectContaining({ $set: expect.objectContaining({ status: 'open' }), $unset: { refundCaseId: '' } }),
    }));

    // 4. approveRefund on order_refund MUST filter order by rc.billingAccountId (blocks cross-account hijack)
    const crossDb = {
      ...mockDb,
      collection: (name: string) => {
        if (name === 'refund_cases') {
          return {
            findOne: async () => ({
              _id: 'rc-cross', caseCode: 'RFD-X', billingAccountId: 'ba-1', orderId: 'ord-other',
              kind: 'order_refund', requestedBy: 'u-1', requestedAmountVnd: 50_000, status: 'verifying', version: 2,
            }),
          };
        }
        return mockDb.collection(name);
      },
    };
    const crossSvc = new RefundsService(
      crossDb as never, mockAuth as never, { record: vi.fn() } as never, mockCommerce as never,
      {} as never, {} as never, { enqueue: vi.fn() } as never,
    );
    await expect(
      crossSvc.approveRefund({} as never, 'rc-cross', { approvedAmountVnd: 50_000, note: 'Approve', expectedVersion: 2 }),
    ).rejects.toMatchObject({ code: 'not_found' });
  });

  it('syncs multi-page SePay Transactions API v2 with /transactions, transaction_date_from, page/per_page and preserves checkpoint when truncated', async () => {
    const now = new Date('2026-11-25T10:00:00.000Z');
    const prevSync = new Date('2026-11-25T08:00:00.000Z');
    let checkpoint: Record<string, unknown> = {
      _id: 'cp-1', provider: 'sepay', merchantId: 'm1', environment: 'production', lastSyncedAt: prevSync,
    };
    const requestedUrls: string[] = [];
    const insertedEvents: unknown[] = [];

    const mockSettings = {
      get: (key: string) => ({
        KSSO_SEPAY_ENABLED: true,
        KSSO_SEPAY_API_TOKEN: 'v2-bearer-token',
        KSSO_SEPAY_API_BASE_URL: 'https://userapi.sepay.vn/v2',
        KSSO_SEPAY_MERCHANT_ID: 'm1',
        KSSO_SEPAY_ENV: 'production',
        KSSO_SEPAY_PAYMENT_PREFIX: 'KSSO',
        KSSO_SEPAY_ACCOUNT_NUMBER: '0123456789',
      }[key] ?? ''),
    };
    const mockDb = {
      primaryTime: vi.fn().mockResolvedValue(now),
      transaction: async <T,>(work: (s: unknown) => Promise<T>) => work({}),
      lockState: vi.fn().mockResolvedValue(now),
      collection: (name: string) => {
        if (name === 'billing_sync_checkpoints') {
          return {
            findOne: async () => checkpoint,
            updateOne: async (_q: unknown, u: { $set?: Record<string, unknown>; $unset?: Record<string, unknown> }) => {
              checkpoint = { ...checkpoint, ...u.$set };
              if (u.$unset) {
                for (const k of Object.keys(u.$unset)) delete checkpoint[k];
              }
              return { modifiedCount: 1 };
            },
          };
        }
        if (name === 'payment_provider_events') {
          return {
            findOne: async () => null,
            insertOne: async (doc: unknown) => { insertedEvents.push(doc); return { insertedId: 'ev' }; },
            updateOne: async () => ({ modifiedCount: 1 }),
          };
        }
        if (name === 'bank_movement_aliases') return { findOne: async () => null, insertOne: async () => ({}) };
        if (name === 'bank_movements') return { findOne: async () => null, insertOne: async () => ({}), updateOne: async () => ({}) };
        if (name === 'payment_review_cases') return { findOne: async () => null, insertOne: async () => ({}) };
        throw new Error(`Unexpected collection ${name}`);
      },
    };
    const mockKeys = { seal: () => 'sealed' };
    const mockLedger = { postJournal: vi.fn().mockResolvedValue({ created: true }) };
    const sepay = new SepayService(
      mockDb as never, mockSettings as never, mockKeys as never, {} as never,
      { record: vi.fn() } as never, mockLedger as never, {} as never, { enqueue: vi.fn() } as never,
    );

    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockImplementation(async (url) => {
      const u = typeof url === 'string' ? url : url instanceof URL ? url.href : url.url;
      requestedUrls.push(u);
      const parsed = new URL(u);
      const page = Number(parsed.searchParams.get('page'));
      const data = page === 1
        ? [{ id: 'tx-v2-1', bank_brand_name: 'MB', transaction_date: '2026-11-25 09:00:00', account_number: '0123456789', amount_out: 100_000, reference_number: 'FT001', transaction_content: 'out1' }]
        : [{ id: 'tx-v2-2', bank_brand_name: 'MB', transaction_date: '2026-11-25 09:30:00', account_number: '0123456789', amount_out: 200_000, reference_number: 'FT002', transaction_content: 'out2' }];
      return new Response(
        JSON.stringify({
          data,
          meta: { pagination: { current_page: page, per_page: 100, total_pages: 2, has_more: page < 2 } },
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } },
      );
    });

    try {
      // Case 1: maxPages = 1 hits page limit with has_more=true -> checkpoint MUST NOT advance lastSyncedAt and MUST save windowStartAt, windowEndAt, resumePage=2!
      const partial = await sepay.syncTransactionsApi({ maxPages: 1 });
      expect(partial.completedWindow).toBe(false);
      expect(partial.synced).toBe(1);
      expect(checkpoint.lastSyncedAt).toBe(prevSync);
      expect(checkpoint.resumePage).toBe(2);
      expect(checkpoint.windowStartAt).toBeInstanceOf(Date);
      expect(checkpoint.windowEndAt).toBe(now);
      expect(requestedUrls[0]).toContain('https://userapi.sepay.vn/v2/transactions?');
      expect(requestedUrls[0]).toContain('transaction_date_from=');
      expect(requestedUrls[0]).toContain('transaction_date_to=');
      expect(requestedUrls[0]).toContain('page=1');
      expect(requestedUrls[0]).toContain('per_page=100');

      // Case 2: Next run executes 25 minutes later -> MUST reuse exact frozen windowEndAt and advance lastSyncedAt ONLY to windowEndAt (not laterNow)!
      const laterNow = new Date(now.getTime() + 25 * 60_000);
      mockDb.primaryTime.mockResolvedValue(laterNow);
      const finished = await sepay.syncTransactionsApi({ maxPages: 5 });
      expect(finished.completedWindow).toBe(true);
      expect(finished.synced).toBe(1);
      expect(requestedUrls[1]).toContain('page=2');
      expect(new URL(requestedUrls[1]!).searchParams.get('transaction_date_to')).toBe(
        new URL(requestedUrls[0]!).searchParams.get('transaction_date_to'),
      );
      expect(checkpoint.lastSyncedAt).toBe(now);
      expect(checkpoint.resumePage).toBeUndefined();
      expect(checkpoint.windowStartAt).toBeUndefined();
      expect(checkpoint.windowEndAt).toBeUndefined();
    } finally {
      fetchSpy.mockRestore();
    }
  });

  it('quarantines missing-reference transfers without posting bank_receipt and blocks re-allocating settled or conflict movements', async () => {
    const now = new Date('2026-11-25T10:00:00.000Z');
    const postJournal = vi.fn().mockResolvedValue({ created: true });
    const insertedMovements: Array<Record<string, unknown>> = [];
    const mockSettings = {
      get: (key: string) => ({
        KSSO_SEPAY_MERCHANT_ID: 'm1',
        KSSO_SEPAY_ENV: 'production',
        KSSO_SEPAY_PAYMENT_PREFIX: 'KSSO',
        KSSO_SEPAY_ACCOUNT_NUMBER: '0123456789',
      }[key] ?? ''),
    };
    const mockDb = {
      transaction: async <T,>(work: (s: unknown) => Promise<T>) => work({}),
      primaryTime: vi.fn().mockResolvedValue(now),
      lockState: vi.fn().mockResolvedValue(now),
      collection: (name: string) => {
        if (name === 'bank_movement_aliases') return { findOne: async () => null, insertOne: async () => ({}) };
        if (name === 'bank_movements') {
          return {
            findOne: async () => null,
            insertOne: async (doc: Record<string, unknown>) => { insertedMovements.push(doc); return { insertedId: doc._id }; },
            updateOne: async () => ({ modifiedCount: 1 }),
          };
        }
        if (name === 'payment_review_cases') return { findOne: async () => null, insertOne: async () => ({}) };
        throw new Error(`Unexpected collection ${name}`);
      },
    };
    const sepay = new SepayService(
      mockDb as never, mockSettings as never, {} as never,
      { lock: vi.fn().mockResolvedValue({ user: { _id: 'fin-1' } }) } as never,
      { record: vi.fn() } as never, { postJournal } as never, {} as never, { enqueue: vi.fn() } as never,
    );

    // Reference-less incoming transfer (both webhook and API v2) MUST NOT post bank_receipt on ingest
    const ingested = await sepay.ingestBankTransactionInTx({
      merchantId: 'm1',
      environment: 'production',
      sourceKind: 'webhook_numeric_id',
      externalId: 'wh-no-ref',
      payload: {
        id: 'wh-no-ref', gateway: 'MB', transactionDate: '2026-11-25 10:00:00',
        accountNumber: '0123456789', content: 'KSSOABCD1234', transferType: 'in', transferAmount: 199_000, referenceCode: '',
      },
      session: {} as never,
    });
    const ingestedApi = await sepay.ingestBankTransactionInTx({
      merchantId: 'm1',
      environment: 'production',
      sourceKind: 'api_v2_uuid',
      externalId: 'api-uuid-no-ref',
      payload: {
        id: 'api-uuid-no-ref', gateway: 'MB', transactionDate: '2026-11-25 10:00:00',
        accountNumber: '0123456789', content: 'KSSOABCD1234', transferType: 'in', transferAmount: 199_000, referenceCode: '',
      },
      session: {} as never,
    });
    expect(ingested.status).toBe('needs_review');
    expect(ingestedApi.status).toBe('needs_review');
    expect(postJournal).not.toHaveBeenCalled();
    expect(insertedMovements).toHaveLength(2);
    expect(insertedMovements[0]?.receiptBooked).toBe(false);
    expect(insertedMovements[1]?.receiptBooked).toBe(false);

    // resolveReviewCase MUST reject credit_wallet / allocate_to_order on already-allocated movement (e.g. movement_data_conflict)
    const conflictDb = {
      transaction: async <T,>(work: (s: unknown) => Promise<T>) => work({}),
      primaryTime: vi.fn().mockResolvedValue(now),
      lockState: vi.fn().mockResolvedValue(now),
      collection: (name: string) => {
        if (name === 'payment_review_cases') {
          return {
            findOne: async () => ({
              _id: 'rev-conflict', caseCode: 'REV-C', movementId: 'mv-settled', amountVnd: 199_000,
              reason: 'movement_data_conflict', status: 'open',
            }),
            updateOne: async () => ({ modifiedCount: 1 }),
          };
        }
        if (name === 'bank_movements') {
          return {
            findOne: async () => ({
              _id: 'mv-settled', direction: 'in', amountVnd: 199_000, allocationStatus: 'allocated', allocatedOrderId: 'ord-1',
            }),
          };
        }
        throw new Error(`Unexpected collection ${name}`);
      },
    };
    const sepayConflict = new SepayService(
      conflictDb as never, mockSettings as never, {} as never,
      { lock: vi.fn().mockResolvedValue({ user: { _id: 'fin-1' } }) } as never,
      { record: vi.fn() } as never, { postJournal } as never, {} as never, { enqueue: vi.fn() } as never,
    );
    await expect(
      sepayConflict.resolveReviewCase({} as never, 'rev-conflict', { action: 'credit_wallet', billingAccountId: 'ba-1', note: 'Double credit attempt' }),
    ).rejects.toMatchObject({ code: 'movement_not_allocatable' });
    const resolvedConflict = await sepayConflict.resolveReviewCase({} as never, 'rev-conflict', { action: 'resolve_conflict', note: 'Audited bank statement discrepancy' });
    expect(resolvedConflict.status).toBe('resolved_conflict');
    expect(postJournal).not.toHaveBeenCalled();
  });

  it('blocks mid-cycle upgrades on expired/past_due periods, binds upgrade to sourcePeriodEnd, and schedules past_due retry backoff', async () => {
    const now = new Date('2026-11-25T10:00:00.000Z');
    const pastEnd = new Date('2026-11-24T10:00:00.000Z');
    const oldPeriodEnd = new Date('2026-11-25T11:00:00.000Z');
    const renewedPeriodEnd = new Date('2026-12-25T11:00:00.000Z');
    const catalog = defaultCatalogSnapshot();

    // 1. past_due Pro subscription cannot upgrade mid-cycle for 0 VND
    const pastDueDb = {
      primaryTime: vi.fn().mockResolvedValue(now),
      collection: (name: string) => {
        if (name === 'billing_accounts') return { findOne: async () => ({ _id: 'ba-1', ownerType: 'user', ownerId: 'u-1', displayName: 'User 1' }) };
        if (name === 'subscriptions') {
          return {
            findOne: async () => ({
              _id: 'sub-1', billingAccountId: 'ba-1', planCode: 'pro', billingCycle: 'monthly', status: 'past_due',
              currentPeriodStart: new Date('2026-10-24T10:00:00.000Z'), currentPeriodEnd: pastEnd, version: 2,
            }),
          };
        }
        throw new Error(`Unexpected collection ${name}`);
      },
    };
    const commerce = new CommerceService(
      pastDueDb as never, { get: () => true } as never, {} as never, {} as never,
      {} as never, { getPublishedCatalog: async () => catalog } as never,
      { getWallet: async () => ({ availableVnd: 0 }) } as never, {} as never, {} as never,
    );
    await expect(
      commerce.createQuote({ user: { _id: 'u-1' } } as never, 'ba-1', {
        kind: 'subscription_upgrade', planCode: 'business', billingCycle: 'monthly', addonQuantity: 1, walletAmountVnd: 0,
      }),
    ).rejects.toMatchObject({ code: 'subscription_period_ended' });

    // 2. Upgrade order quoted for oldPeriodEnd MUST NOT settle after renewal moved currentPeriodEnd -> renewedPeriodEnd
    const settleDb = {
      primaryTime: vi.fn().mockResolvedValue(now),
      collection: (name: string) => {
        if (name === 'billing_orders') {
          return {
            findOne: async () => ({
              _id: 'ord-upg', orderCode: 'ORD-UPG', billingAccountId: 'ba-1', kind: 'subscription_upgrade',
              status: 'awaiting_payment', planVersion: 1, planCode: 'business', billingCycle: 'monthly',
              sourcePeriodEnd: oldPeriodEnd, totalVnd: 1000, walletAppliedVnd: 0, qrAmountVnd: 1000, version: 1,
              settingsSnapshot: { supportEmail: '', supportPhoneE164: '' }, createdBy: 'u-1',
            }),
          };
        }
        if (name === 'billing_accounts') return { findOne: async () => ({ _id: 'ba-1', ownerType: 'user', ownerId: 'u-1', displayName: 'User 1' }) };
        if (name === 'subscriptions') {
          return {
            findOne: async () => ({
              _id: 'sub-1', billingAccountId: 'ba-1', planCode: 'pro', billingCycle: 'monthly', status: 'active',
              currentPeriodStart: oldPeriodEnd, currentPeriodEnd: renewedPeriodEnd, version: 3,
            }),
          };
        }
        throw new Error(`Unexpected collection ${name}`);
      },
    };
    const commerceSettle = new CommerceService(
      settleDb as never, {} as never, {} as never, {} as never, {} as never, {} as never,
      { postJournal: vi.fn().mockResolvedValue({ created: true }) } as never, {} as never, {} as never,
    );
    await expect(
      commerceSettle.settleOrderInTx({ order: { _id: 'ord-upg' } as never, actor: 'sepay:webhook', session: {} as never }),
    ).rejects.toMatchObject({ code: 'subscription_period_changed' });

    // 3. runLifecycleMaintenance sets nextRenewalAttemptAt backoff on past_due sub so it doesn't starve the batch
    const subUpdates: Array<Record<string, unknown>> = [];
    const maintDb = {
      primaryTime: vi.fn().mockResolvedValue(now),
      transaction: async <T,>(work: (s: unknown) => Promise<T>) => work({}),
      lockState: vi.fn().mockResolvedValue(now),
      collection: (name: string) => {
        if (name === 'billing_orders') return { find: () => ({ limit: () => ({ toArray: async () => [] }) }), findOne: async () => null };
        if (name === 'subscriptions') {
          const pastDueSub = {
            _id: 'sub-pd', billingAccountId: 'ba-pd', planCode: 'pro', billingCycle: 'monthly', status: 'past_due',
            currentPeriodEnd: pastEnd, gracePeriodEnd: new Date(now.getTime() + 2 * 86_400_000),
            autoRenewFromWallet: true, approvedRenewalPriceVnd: 199_000, version: 3,
          };
          return {
            find: () => ({ sort: () => ({ limit: () => ({ toArray: async () => [pastDueSub] }) }) }),
            findOne: async () => pastDueSub,
            updateOne: async (_q: unknown, u: Record<string, unknown>) => { subUpdates.push(u); return { modifiedCount: 1 }; },
          };
        }
        if (name === 'billing_accounts') return { findOne: async () => ({ _id: 'ba-pd', ownerType: 'user', ownerId: 'u-pd', displayName: 'PD' }) };
        throw new Error(`Unexpected collection ${name}`);
      },
    };
    const commerceMaint = new CommerceService(
      maintDb as never, {} as never, {} as never, {} as never, {} as never,
      { getPublishedCatalog: async () => catalog } as never,
      { getWallet: async () => ({ availableVnd: 0, frozen: false }) } as never,
      { enqueue: vi.fn() } as never, {} as never,
    );
    await commerceMaint.runLifecycleMaintenance();
    expect(subUpdates).toHaveLength(1);
    expect((subUpdates[0]?.$set as { nextRenewalAttemptAt?: Date })?.nextRenewalAttemptAt?.getTime()).toBeGreaterThan(now.getTime());
  });

  it('rejects withdrawal reconciliation when outbound bank movement belongs to a different source account or environment', async () => {
    const now = new Date('2026-11-25T10:00:00.000Z');
    const mockSettings = {
      get: (key: string) => ({
        KSSO_SEPAY_ENABLED: true,
        KSSO_SEPAY_MERCHANT_ID: 'prod-merchant',
        KSSO_SEPAY_ENV: 'production',
        KSSO_SEPAY_ACCOUNT_NUMBER: '0123-4567-89',
      }[key] ?? ''),
    };
    const mockDb = {
      transaction: async <T,>(work: (s: unknown) => Promise<T>) => work({}),
      lockState: vi.fn().mockResolvedValue(now),
      collection: (name: string) => {
        if (name === 'withdrawal_requests') {
          return {
            findOne: async () => ({
              _id: 'wd-prod', withdrawalCode: 'WD-1', billingAccountId: 'ba-1',
              amountVnd: 100_000, feeVnd: 0, netVnd: 100_000, status: 'reconciling',
              bankReference: 'FT-DUP-1', actualPaidVnd: 100_000, version: 4,
            }),
          };
        }
        if (name === 'bank_movements') {
          return {
            findOne: async () => ({
              _id: 'mv-sandbox', provider: 'sepay', merchantId: 'prod-merchant', environment: 'sandbox',
              bankAccountNormalized: '0123456789', direction: 'out', bankReference: 'FT-DUP-1', amountVnd: 100_000,
            }),
          };
        }
        if (name === 'payment_review_cases') return { findOne: async () => null };
        throw new Error(`Unexpected collection ${name}`);
      },
    };
    const wdSvc = new WithdrawalsService(
      mockDb as never, mockSettings as never, {} as never,
      { lock: vi.fn().mockResolvedValue({ user: { _id: 'admin-rec' } }) } as never,
      {} as never, {} as never, {} as never, {} as never,
    );
    await expect(
      wdSvc.reconcileWithdrawal({} as never, 'wd-prod', {
        expectedVersion: 4, outcome: 'paid', bankReference: 'FT-DUP-1', movementId: 'mv-sandbox', evidence: 'Wrong env movement',
      }),
    ).rejects.toMatchObject({ code: 'payout_source_account_mismatch' });
  });

  it('protects last active org owner during SCIM POST user creation and supports SCIM count=0 for Users & Groups', async () => {
    const now = new Date('2026-11-25T10:00:00.000Z');
    const assertNotLastActiveOwner = vi.fn().mockRejectedValue({ code: 'last_org_owner' });
    const findUsersSpy = vi.fn();
    const mockDb = {
      transaction: async <T,>(work: (s: unknown) => Promise<T>) => work({}),
      lockState: vi.fn().mockResolvedValue(now),
      collection: (name: string) => {
        if (name === 'organizations') return { findOne: async () => ({ _id: 'org-1', name: 'Acme', status: 'active' }) };
        if (name === 'scim_user_links') {
          return {
            findOne: async () => null,
            countDocuments: async () => 7,
            find: findUsersSpy,
          };
        }
        if (name === 'org_groups') return { countDocuments: async () => 3, find: findUsersSpy };
        if (name === 'users') return { findOne: async () => ({ _id: 'u-owner', emailNormalized: 'owner@acme.example' }) };
        if (name === 'org_memberships') return { findOne: async () => ({ _id: 'm-1', orgId: 'org-1', userId: 'u-owner', role: 'owner', status: 'active' }) };
        throw new Error(`Unexpected collection ${name}`);
      },
    };
    const scim = new ScimService(
      mockDb as never, {} as never, {} as never, {} as never,
      { assertNotLastActiveOwner, revokeOrgMemberGrants: vi.fn() } as never, {} as never,
    );

    // 1. POST /Users with active=false for existing last active owner MUST fail with last_org_owner!
    await expect(
      scim.createScimUser(
        { _id: 'conn-1', orgId: 'org-1' } as never,
        { userName: 'owner@acme.example', active: false },
        'https://auth.kwork.io.vn',
      ),
    ).rejects.toMatchObject({ code: 'last_org_owner' });
    expect(assertNotLastActiveOwner).toHaveBeenCalledWith('org-1', 'u-owner', now, expect.anything());

    // 2. count=0 returns totalResults with empty Resources and itemsPerPage=0 without querying documents
    const usersCount = await scim.listScimUsers({ orgId: 'org-1' } as never, 'https://auth.kwork.io.vn', { startIndex: 1, count: 0 });
    expect(usersCount).toMatchObject({ totalResults: 7, itemsPerPage: 0, Resources: [] });
    const groupsCount = await scim.listScimGroups({ orgId: 'org-1' } as never, 'https://auth.kwork.io.vn', { startIndex: 1, count: 0 });
    expect(groupsCount).toMatchObject({ totalResults: 3, itemsPerPage: 0, Resources: [] });
    expect(findUsersSpy).not.toHaveBeenCalled();

    // 3. ScimController preserves count="0" instead of coercing to default 25 / 100
    const listScimUsers = vi.fn().mockResolvedValue(usersCount);
    const listScimGroups = vi.fn().mockResolvedValue(groupsCount);
    const ctrl = new ScimController(
      { authenticateConnector: vi.fn().mockResolvedValue({ orgId: 'org-1' }), listScimUsers, listScimGroups } as never,
      { origin: 'https://auth.kwork.io.vn' } as never,
    );
    const mockRes = { setHeader: vi.fn(), status: vi.fn().mockReturnThis(), json: vi.fn() };
    await ctrl.listUsers('org-1', 'Bearer tok', undefined, '1', '0', mockRes as never);
    expect(listScimUsers).toHaveBeenCalledWith({ orgId: 'org-1' }, 'https://auth.kwork.io.vn', { filter: undefined, startIndex: 1, count: 0 });
    await ctrl.listGroups('org-1', 'Bearer tok', undefined, '1', '0', mockRes as never);
    expect(listScimGroups).toHaveBeenCalledWith({ orgId: 'org-1' }, 'https://auth.kwork.io.vn', { filter: undefined, startIndex: 1, count: 0 });
  });

  it('cleans up SSE subscription with retryable stream_error (not session_expired) when initial inbox catch-up fails', async () => {
    const unsubscribe = vi.fn();
    const writes: string[] = [];
    let ended = false;
    const req = { principal: { user: { _id: 'u-1' } }, on: vi.fn() };
    const res = {
      status: vi.fn(),
      setHeader: vi.fn(),
      flushHeaders: vi.fn(),
      write: vi.fn((chunk: string) => { writes.push(chunk); }),
      end: vi.fn(() => { ended = true; }),
      on: vi.fn(),
      get writableEnded() { return ended; },
    };
    const notifSvc = {
      activeOrgIds: vi.fn().mockResolvedValue(new Set<string>()),
      subscribe: vi.fn().mockReturnValue(unsubscribe),
      fetchSinceSequence: vi.fn().mockRejectedValue(new Error('db_transient_error')),
    };
    const ctrl = new NotificationsController(notifSvc as never, { require: vi.fn() } as never);
    await expect(ctrl.stream(req as never, res as never, '5', {})).resolves.toBeUndefined();
    expect(unsubscribe).toHaveBeenCalledOnce();
    expect(ended).toBe(true);
    expect(writes.join('')).toContain('event: stream_error');
    expect(writes.join('')).not.toContain('event: session_expired');
  });
});

describe('Round-3 Review Regression Tests (VA Dedupe, Quarantine, Conflict Recovery, Payout Return, SCIM, SSE Idle, Atomicity, Settings Race)', () => {
  it('deduplicates Virtual Account (VA) transfers identically between webhook subAccount and API v2 va, and handles VN UTC+07:00 timestamps', async () => {
    // 1. Vietnam timezone formatting & parsing must be process-TZ independent
    const utcTime = new Date('2026-11-25T03:00:00.000Z');
    expect(formatSepayApiDate(utcTime)).toBe('2026-11-25 10:00:00');
    expect(parseSepayTransactionDate('2026-11-25 10:00:00', new Date(0)).toISOString()).toBe('2026-11-25T03:00:00.000Z');

    // 2. Webhook (subAccount: 'VA001') + API v2 (va: 'VA001') produce the exact same bankAccountNormalized and single bank_receipt
    const now = new Date('2026-11-25T03:05:00.000Z');
    const movements: Array<Record<string, unknown>> = [];
    const aliases: Array<Record<string, unknown>> = [];
    const postJournal = vi.fn().mockResolvedValue({ created: true });
    const mockSettings = {
      get: (key: string) => ({
        KSSO_SEPAY_ENABLED: true,
        KSSO_SEPAY_API_TOKEN: 'v2-tok',
        KSSO_SEPAY_API_BASE_URL: 'https://userapi.sepay.vn/v2',
        KSSO_SEPAY_MERCHANT_ID: 'm1',
        KSSO_SEPAY_ENV: 'production',
        KSSO_SEPAY_PAYMENT_PREFIX: 'KSSO',
        KSSO_SEPAY_ACCOUNT_NUMBER: '0123456789',
      }[key] ?? ''),
    };
    const mockDb = {
      primaryTime: vi.fn().mockResolvedValue(now),
      transaction: async <T,>(work: (s: unknown) => Promise<T>) => work({}),
      lockState: vi.fn().mockResolvedValue(now),
      collection: (name: string) => {
        if (name === 'billing_sync_checkpoints') {
          return { findOne: async () => null, updateOne: async () => ({ modifiedCount: 1 }) };
        }
        if (name === 'bank_movement_aliases') {
          return {
            findOne: async (q: Record<string, unknown>) =>
              aliases.find((a) => a.sourceKind === q.sourceKind && a.externalId === q.externalId) ?? null,
            insertOne: async (doc: Record<string, unknown>) => { aliases.push(doc); return { insertedId: doc._id }; },
          };
        }
        if (name === 'bank_movements') {
          return {
            findOne: async (q: Record<string, unknown>) => {
              if (q._id) return movements.find((m) => m._id === q._id) ?? null;
              return movements.find(
                (m) => m.bankAccountNormalized === q.bankAccountNormalized && m.bankReference === q.bankReference && m.direction === q.direction,
              ) ?? null;
            },
            insertOne: async (doc: Record<string, unknown>) => { movements.push(doc); return { insertedId: doc._id }; },
            updateOne: async (q: Record<string, unknown>, u: { $set?: Record<string, unknown> }) => {
              const found = movements.find((m) => m._id === q._id);
              if (found && u.$set) Object.assign(found, u.$set);
              return { modifiedCount: found ? 1 : 0 };
            },
          };
        }
        if (name === 'payment_intents') return { findOne: async () => null };
        if (name === 'payment_review_cases') return { findOne: async () => null, insertOne: async () => ({}) };
        throw new Error(`Unexpected collection ${name}`);
      },
    };
    const sepay = new SepayService(
      mockDb as never, mockSettings as never, { seal: () => 'sealed' } as never, {} as never,
      { record: vi.fn() } as never, { postJournal } as never, {} as never, { enqueue: vi.fn() } as never,
    );

    // First: webhook delivers VA transfer with subAccount: 'VA001'
    const whRes = await sepay.ingestBankTransactionInTx({
      merchantId: 'm1',
      environment: 'production',
      sourceKind: 'webhook_numeric_id',
      externalId: '9001',
      payload: {
        id: 9001, gateway: 'MB', transactionDate: '2026-11-25 10:00:00',
        accountNumber: '0123456789', subAccount: 'VA001', content: 'No code',
        transferType: 'in', transferAmount: 199_000, referenceCode: 'FT-VA-01',
      },
      session: {} as never,
    });
    expect(movements).toHaveLength(1);
    expect(movements[0]?.bankAccountNormalized).toBe('VA001');
    expect((movements[0]?.occurredAt as Date | undefined)?.toISOString()).toBe('2026-11-25T03:00:00.000Z');
    expect(postJournal).toHaveBeenCalledTimes(1);

    // Second: API v2 sync returns the exact same transfer with `va: 'VA001'` and a different UUID
    const apiRes = await sepay.syncTransactionsApi({
      fetcher: (async () =>
        new Response(
          JSON.stringify({
            data: [{
              id: 'uuid-va-01', bank_brand_name: 'MB', transaction_date: '2026-11-25 10:00:00',
              account_number: '0123456789', va: 'VA001', amount_in: 199_000,
              reference_number: 'FT-VA-01', transaction_content: 'No code',
            }],
            meta: { pagination: { current_page: 1, total_pages: 1, has_more: false } },
          }),
          { status: 200 },
        )) as typeof fetch,
    });
    expect(apiRes.synced).toBe(1);
    // Still ONLY ONE movement and ONE bank_receipt journal — zero double-counting!
    expect(movements).toHaveLength(1);
    expect(whRes.movementId).toBe(movements[0]?._id);
    expect(postJournal).toHaveBeenCalledTimes(1);
  });

  it('durably quarantines malformed SePay API rows and routes second concurrent upgrade payment to review instead of aborting', async () => {
    const now = new Date('2026-11-25T10:00:00.000Z');
    const quarantinedEvents: Array<Record<string, unknown>> = [];
    const auditRecord = vi.fn().mockResolvedValue('ev');
    const mockSettings = {
      get: (key: string) => ({
        KSSO_SEPAY_ENABLED: true,
        KSSO_SEPAY_API_TOKEN: 'v2-tok',
        KSSO_SEPAY_API_BASE_URL: 'https://userapi.sepay.vn/v2',
        KSSO_SEPAY_MERCHANT_ID: 'm1',
        KSSO_SEPAY_ENV: 'production',
        KSSO_SEPAY_PAYMENT_PREFIX: 'KSSO',
        KSSO_SEPAY_ACCOUNT_NUMBER: '0123456789',
      }[key] ?? ''),
    };
    const mockDb = {
      primaryTime: vi.fn().mockResolvedValue(now),
      transaction: async <T,>(work: (s: unknown) => Promise<T>) => work({}),
      lockState: vi.fn().mockResolvedValue(now),
      collection: (name: string) => {
        if (name === 'billing_sync_checkpoints') return { findOne: async () => null, updateOne: async () => ({ modifiedCount: 1 }) };
        if (name === 'payment_provider_events') {
          return { insertOne: async (doc: Record<string, unknown>) => { quarantinedEvents.push(doc); return { insertedId: doc._id }; } };
        }
        if (name === 'bank_movement_aliases') return { findOne: async () => null, insertOne: async () => ({}) };
        if (name === 'bank_movements') return { findOne: async () => null, insertOne: async () => ({}), updateOne: async () => ({}) };
        if (name === 'payment_intents') {
          return { findOne: async () => ({ _id: 'pi-2', paymentCode: 'KSSOUPG2222', billingAccountId: 'ba-1', orderId: 'ord-upg-2', amountVnd: 400_000, status: 'pending', expiresAt: new Date(now.getTime() + 600_000) }) };
        }
        if (name === 'billing_orders') {
          return {
            findOne: async () => ({
              _id: 'ord-upg-2', billingAccountId: 'ba-1', kind: 'subscription_upgrade', status: 'awaiting_payment',
              planCode: 'business', billingCycle: 'monthly', sourcePlanCode: 'pro', sourceBillingCycle: 'monthly',
              sourcePeriodEnd: new Date('2026-12-01T00:00:00.000Z'), qrAmountVnd: 400_000,
            }),
          };
        }
        if (name === 'subscriptions') {
          // Account ALREADY upgraded to Business by Order #1 (same currentPeriodEnd!)
          return {
            findOne: async () => ({
              _id: 'sub-1', billingAccountId: 'ba-1', planCode: 'business', billingCycle: 'monthly',
              status: 'active', currentPeriodEnd: new Date('2026-12-01T00:00:00.000Z'),
            }),
          };
        }
        if (name === 'payment_review_cases') return { findOne: async () => null, insertOne: async () => ({}) };
        if (name === 'billing_accounts') return { findOne: async () => ({ _id: 'ba-1', ownerType: 'user', ownerId: 'u-1' }) };
        throw new Error(`Unexpected collection ${name}`);
      },
    };
    const settleOrderInTx = vi.fn();
    const sepay = new SepayService(
      mockDb as never, mockSettings as never, { seal: () => 'sealed' } as never, {} as never,
      { record: auditRecord } as never, { postJournal: vi.fn().mockResolvedValue({ created: true }) } as never,
      { settleOrderInTx } as never, { enqueue: vi.fn() } as never,
    );

    // 1. Sync with 1 valid row + 1 malformed row -> malformed row MUST be durably stored in payment_provider_events!
    const syncRes = await sepay.syncTransactionsApi({
      fetcher: (async () =>
        new Response(
          JSON.stringify({
            data: [
              { id: 'ok-1', bank_brand_name: 'MB', transaction_date: '2026-11-25 10:00:00', account_number: '0123456789', amount_out: 50_000, reference_number: 'FT-OK', transaction_content: 'ok' },
              { broken: true }, // missing id -> fails safeParse
            ],
            meta: { pagination: { current_page: 1, total_pages: 1, has_more: false } },
          }),
          { status: 200 },
        )) as typeof fetch,
    });
    expect(syncRes.synced).toBe(1);
    expect(syncRes.quarantined).toBe(1);
    expect(quarantinedEvents).toHaveLength(1);
    expect(quarantinedEvents[0]?.status).toBe('quarantined');
    expect(quarantinedEvents[0]?.lastError).toBe('unparsed_api_row');

    // 2. Second concurrent Pro -> Business upgrade payment routes cleanly to needs_review without throwing or calling settleOrderInTx!
    const upgRes = await sepay.ingestBankTransactionInTx({
      merchantId: 'm1',
      environment: 'production',
      sourceKind: 'webhook_numeric_id',
      externalId: 'wh-upg-2',
      payload: {
        id: 'wh-upg-2', gateway: 'MB', transactionDate: '2026-11-25 10:00:00',
        accountNumber: '0123456789', content: 'KSSOUPG2222', transferType: 'in', transferAmount: 400_000, referenceCode: 'FT-UPG2',
      },
      session: {} as never,
    });
    expect(upgRes.status).toBe('needs_review');
    expect(upgRes.reviewCaseId).toBeDefined();
    expect(settleOrderInTx).not.toHaveBeenCalled();
  });

  it('restores unallocated payment review case to open (previousReason) after resolving movement_data_conflict', async () => {
    const now = new Date('2026-11-25T10:00:00.000Z');
    const reviewUpdates: Array<Record<string, unknown>> = [];
    const mockDb = {
      transaction: async <T,>(work: (s: unknown) => Promise<T>) => work({}),
      primaryTime: vi.fn().mockResolvedValue(now),
      lockState: vi.fn().mockResolvedValue(now),
      collection: (name: string) => {
        if (name === 'payment_review_cases') {
          return {
            findOne: async () => ({
              _id: 'rev-underpaid', caseCode: 'REV-U', movementId: 'mv-unalloc', amountVnd: 100_000,
              reason: 'movement_data_conflict', previousReason: 'underpaid', status: 'open',
            }),
            updateOne: async (_q: unknown, u: Record<string, unknown>) => { reviewUpdates.push(u); return { modifiedCount: 1 }; },
          };
        }
        if (name === 'bank_movements') {
          return {
            findOne: async () => ({
              _id: 'mv-unalloc', direction: 'in', amountVnd: 100_000, allocationStatus: 'review_required', receiptBooked: true,
            }),
          };
        }
        throw new Error(`Unexpected collection ${name}`);
      },
    };
    const sepay = new SepayService(
      mockDb as never, { get: () => '' } as never, {} as never,
      { lock: vi.fn().mockResolvedValue({ user: { _id: 'fin-1' } }) } as never,
      { record: vi.fn() } as never, { postJournal: vi.fn() } as never, {} as never, { enqueue: vi.fn() } as never,
    );

    const res = await sepay.resolveReviewCase({} as never, 'rev-underpaid', { action: 'resolve_conflict', note: 'Verified bank statement matches 100k' });
    expect(res.status).toBe('open');
    expect(res.reason).toBe('underpaid');
    expect(reviewUpdates[0]?.$set).toMatchObject({ status: 'open', reason: 'underpaid' });
    expect(reviewUpdates[0]?.$unset).toEqual({ previousReason: '', previousStatus: '', pendingConflictDigest: '' });
  });

  it('reconciles withdrawal payout return against inbound bank movement via unallocated_receipts without double-debiting bank_clearing', async () => {
    const now = new Date('2026-11-25T10:00:00.000Z');
    const postJournal = vi.fn().mockResolvedValue({ created: true });
    const mvUpdates: Array<Record<string, unknown>> = [];
    const revUpdates: Array<Record<string, unknown>> = [];
    const mockSettings = {
      get: (key: string) => ({
        KSSO_SEPAY_ENABLED: true,
        KSSO_SEPAY_MERCHANT_ID: 'm1',
        KSSO_SEPAY_ENV: 'production',
        KSSO_SEPAY_ACCOUNT_NUMBER: '0123456789',
      }[key] ?? ''),
    };
    const mockDb = {
      transaction: async <T,>(work: (s: unknown) => Promise<T>) => work({}),
      lockState: vi.fn().mockResolvedValue(now),
      collection: (name: string) => {
        if (name === 'withdrawal_requests') {
          return {
            findOne: async () => ({
              _id: 'wd-paid', withdrawalCode: 'WD-1', billingAccountId: 'ba-1',
              amountVnd: 100_000, feeVnd: 0, netVnd: 100_000, status: 'paid', version: 5,
            }),
            findOneAndUpdate: async () => ({
              _id: 'wd-paid', withdrawalCode: 'WD-1', billingAccountId: 'ba-1',
              amountVnd: 100_000, feeVnd: 0, netVnd: 100_000, status: 'payout_returned',
              returnMovementId: 'mv-ret-1', version: 6, timeline: [], createdAt: now, updatedAt: now,
            }),
          };
        }
        if (name === 'bank_movements') {
          return {
            findOne: async () => ({
              _id: 'mv-ret-1', provider: 'sepay', merchantId: 'm1', environment: 'production',
              bankAccountNormalized: '0123456789', direction: 'in', bankReference: 'FT-RET-1',
              amountVnd: 100_000, allocationStatus: 'review_required', receiptBooked: true,
            }),
            updateOne: async (_q: unknown, u: Record<string, unknown>) => { mvUpdates.push(u); return { modifiedCount: 1 }; },
          };
        }
        if (name === 'payment_review_cases') {
          return {
            findOne: async () => null,
            updateOne: async (_q: unknown, u: Record<string, unknown>) => { revUpdates.push(u); return { modifiedCount: 1 }; },
          };
        }
        if (name === 'billing_accounts') return { findOne: async () => ({ _id: 'ba-1', ownerType: 'user', ownerId: 'u-1' }) };
        throw new Error(`Unexpected collection ${name}`);
      },
    };
    const wdSvc = new WithdrawalsService(
      mockDb as never, mockSettings as never, {} as never,
      { lock: vi.fn().mockResolvedValue({ user: { _id: 'fin-1' } }) } as never,
      { record: vi.fn() } as never, {} as never, { postJournal } as never, { enqueue: vi.fn() } as never,
    );

    await wdSvc.recordPayoutReturn({} as never, 'wd-paid', {
      expectedVersion: 5, returnMovementReference: 'FT-RET-1', reason: 'Beneficiary bank bounced transfer',
    });
    // MUST debit unallocated_receipts (clearing SePay receipt suspense) and NEVER double-debit bank_clearing!
    expect(postJournal).toHaveBeenCalledWith(
      expect.objectContaining({
        kind: 'withdrawal_payout_returned',
        movementId: 'mv-ret-1',
        postings: [
          { account: 'unallocated_receipts', direction: 'debit', amountVnd: 100_000 },
          { account: 'wallet_liability', direction: 'credit', amountVnd: 100_000 },
        ],
      }),
      expect.anything(),
    );
    expect(mvUpdates[0]?.$set).toMatchObject({ allocationStatus: 'allocated', allocatedWithdrawalId: 'wd-paid' });
    expect(revUpdates[0]?.$set).toMatchObject({ status: 'resolved_allocated' });
  });

  it('rejects unassigned unallocated_payment review cases on customer refund submit and rejects approving above requestedAmountVnd', async () => {
    const now = new Date('2026-11-25T10:00:00.000Z');
    const mockDb = {
      transaction: async <T,>(work: (s: unknown) => Promise<T>) => work({}),
      lockState: vi.fn().mockResolvedValue(now),
      collection: (name: string) => {
        if (name === 'payment_review_cases') {
          // Unmatched transfer has NO billingAccountId assigned yet!
          return { findOne: async () => ({ _id: 'rev-unowned', movementId: 'mv-1', amountVnd: 100_000, reason: 'unmatched_code', status: 'open' }) };
        }
        if (name === 'refund_cases') {
          return {
            findOne: async () => ({
              _id: 'rc-dep', caseCode: 'RFD-D', billingAccountId: 'ba-1', kind: 'deposit_refund',
              requestedBy: 'u-1', requestedAmountVnd: 50_000, status: 'verifying', version: 2,
            }),
          };
        }
        if (name === 'billing_accounts') return { findOne: async () => ({ _id: 'ba-1', ownerType: 'user', ownerId: 'u-1' }) };
        throw new Error(`Unexpected collection ${name}`);
      },
    };
    const svc = new RefundsService(
      mockDb as never,
      { lock: vi.fn().mockResolvedValue({ user: { _id: 'admin-1' } }) } as never,
      { record: vi.fn() } as never,
      { authorizeBillingAccount: vi.fn().mockResolvedValue({ _id: 'ba-1', ownerType: 'user', ownerId: 'u-1' }) } as never,
      { getWallet: async () => ({ availableVnd: 500_000, withdrawableVnd: 500_000, frozen: false }), postJournal: vi.fn() } as never,
      {} as never, { enqueue: vi.fn() } as never,
    );

    // 1. Customer cannot claim an unowned payment review case!
    await expect(
      svc.submitRefund({} as never, 'ba-1', { kind: 'unallocated_payment', paymentReviewCaseId: 'rev-unowned', requestedAmountVnd: 100_000, reason: 'Mine' }),
    ).rejects.toMatchObject({ code: 'forbidden' });

    // 2. Approver cannot approve 80,000 when customer only requested 50,000!
    await expect(
      svc.approveRefund({} as never, 'rc-dep', { approvedAmountVnd: 80_000, note: 'Typo', expectedVersion: 2 }),
    ).rejects.toMatchObject({ code: 'refund_exceeds_requested' });
  });

  it('anchors 3-day grace strictly to currentPeriodEnd and downgrades immediately if worker runs after grace elapsed', async () => {
    const now = new Date('2026-11-25T10:00:00.000Z');
    const fourDaysAgo = new Date(now.getTime() - 4 * 86_400_000);
    const catalog = defaultCatalogSnapshot();
    const subUpdates: Array<Record<string, unknown>> = [];
    const staleActiveSub = {
      _id: 'sub-stale', billingAccountId: 'ba-stale', planCode: 'pro', billingCycle: 'monthly', status: 'active',
      currentPeriodEnd: fourDaysAgo, autoRenewFromWallet: false, version: 2,
    };
    const mockDb = {
      primaryTime: vi.fn().mockResolvedValue(now),
      transaction: async <T,>(work: (s: unknown) => Promise<T>) => work({}),
      lockState: vi.fn().mockResolvedValue(now),
      collection: (name: string) => {
        if (name === 'billing_orders') return { find: () => ({ limit: () => ({ toArray: async () => [] }) }), findOne: async () => null };
        if (name === 'subscriptions') {
          return {
            find: () => ({ sort: () => ({ limit: () => ({ toArray: async () => [staleActiveSub] }) }) }),
            findOne: async () => staleActiveSub,
            updateOne: async (_q: unknown, u: Record<string, unknown>) => { subUpdates.push(u); return { modifiedCount: 1 }; },
          };
        }
        if (name === 'billing_accounts') return { findOne: async () => ({ _id: 'ba-stale', ownerType: 'user', ownerId: 'u-1', displayName: 'Stale' }) };
        throw new Error(`Unexpected collection ${name}`);
      },
    };
    const commerce = new CommerceService(
      mockDb as never, {} as never, {} as never, {} as never, {} as never,
      { getPublishedCatalog: async () => catalog } as never,
      { getWallet: async () => ({ availableVnd: 0, frozen: false }) } as never,
      { enqueue: vi.fn() } as never, {} as never,
    );
    const res = await commerce.runLifecycleMaintenance();
    expect(res.downgradedToFree).toBe(1);
    expect(res.markedPastDue).toBe(0);
    expect(subUpdates[0]?.$set).toMatchObject({
      planCode: 'free', billingCycle: 'none',
      currentPeriodStart: new Date(fourDaysAgo.getTime() + 3 * 86_400_000),
    });
  });

  it('does not reactivate portal-suspended member on SCIM displayName-only PATCH and batches group member lookups into a single $in query', async () => {
    const now = new Date('2026-11-25T10:00:00.000Z');
    const membershipUpdate = vi.fn();
    const consumeSlot = vi.fn();
    const scimLinksFind = vi.fn().mockReturnValue({
      toArray: async () => [
        { _id: 'sl-1', userId: 'u-1', displayName: 'One', userName: 'one@acme.example' },
        { _id: 'sl-2', userId: 'u-2', displayName: 'Two', userName: 'two@acme.example' },
        { _id: 'sl-3', userId: 'u-3', displayName: 'Three', userName: 'three@acme.example' },
      ],
    });
    const mockDb = {
      transaction: async <T,>(work: (s: unknown) => Promise<T>) => work({}),
      lockState: vi.fn().mockResolvedValue(now),
      collection: (name: string) => {
        if (name === 'organizations') return { findOne: async () => ({ _id: 'org-1', name: 'Acme', status: 'active' }) };
        if (name === 'scim_user_links') {
          return {
            findOne: async () => ({
              _id: 'sl-1', orgId: 'org-1', connectorId: 'c1', externalId: 'ext-1', userId: 'u-1',
              userName: 'one@acme.example', displayName: 'Old Name', active: true, deleted: false,
              version: 1, createdAt: now, updatedAt: now,
            }),
            findOneAndUpdate: async (_q: unknown, u: { $set: Record<string, unknown> }) => ({
              _id: 'sl-1', orgId: 'org-1', connectorId: 'c1', externalId: 'ext-1', userId: 'u-1',
              userName: 'one@acme.example', displayName: u.$set.displayName, active: true, deleted: false,
              version: 2, createdAt: now, updatedAt: now,
            }),
            find: scimLinksFind,
          };
        }
        if (name === 'org_memberships') return { updateOne: membershipUpdate };
        if (name === 'users') return { findOne: async () => ({ _id: 'u-1', name: 'Global' }) };
        if (name === 'org_groups') return { insertOne: async () => ({ insertedId: 'grp-1' }) };
        throw new Error(`Unexpected collection ${name}`);
      },
    };
    const scim = new ScimService(
      mockDb as never, {} as never, { record: vi.fn() } as never, {} as never,
      { assertNotLastActiveOwner: vi.fn(), revokeOrgMemberGrants: vi.fn() } as never,
      { assertAndConsumeSlot: consumeSlot } as never,
    );

    // 1. Profile-only PATCH must NOT touch org_memberships or consume quota!
    const patched = await scim.patchScimUser(
      { _id: 'c1', orgId: 'org-1' } as never,
      'sl-1',
      { Operations: [{ op: 'replace', path: 'displayName', value: 'New Name' }] },
      'https://auth.kwork.io.vn',
    );
    expect(patched.displayName).toBe('New Name');
    expect(membershipUpdate).not.toHaveBeenCalled();
    expect(consumeSlot).not.toHaveBeenCalled();

    // 2. Group creation resolves 3 members in ONE batched $in query (plus 1 serialize read), not 3 sequential findOne calls!
    const grp = await scim.createScimGroup(
      { _id: 'c1', orgId: 'org-1' } as never,
      { displayName: 'Engineering', members: [{ value: 'sl-1' }, { value: 'sl-2' }, { value: 'sl-3' }] },
      'https://auth.kwork.io.vn',
    );
    expect(grp.members).toHaveLength(3);
    expect(scimLinksFind).toHaveBeenCalledWith(
      expect.objectContaining({ orgId: 'org-1', $or: [{ _id: { $in: ['sl-1', 'sl-2', 'sl-3'] } }, { userId: { $in: ['sl-1', 'sl-2', 'sl-3'] } }] }),
      expect.anything(),
    );
  });

  it('verifies passive session without updating lastSeenAt, atomically sequences notification inbox inside a tx, and avoids caching empty settings on concurrent publish', async () => {
    // 1. SessionsService.require(..., { touch: false }) checks live session via findOne without calling updateOne
    const updateOne = vi.fn();
    const sessionDoc = {
      _id: 'ps-1', userId: 'u-1', browserDigest: 'bd', kind: 'full', amr: ['pwd'], acr: 'urn:k-sso:acr:password',
      grantIds: ['g-1'], sessionVersion: 1, credentialVersion: 1,
      createdAt: new Date(), lastSeenAt: new Date(), expiresAt: new Date(Date.now() + 3_600_000),
    };
    const grantExpires = new Date(Date.now() + 3_600_000);
    const sessDb = {
      collection: (name: string) => {
        if (name === 'portal_sessions') {
          return { findOne: vi.fn().mockResolvedValue(sessionDoc), updateOne };
        }
        if (name === 'client_policies') return { findOne: async () => ({ _id: 'cp-1', clientId: 'portal', status: 'active', requireMfa: false, version: 1 }) };
        if (name === 'revoked_grants') return { findOne: async () => null };
        if (name === 'oidc_objects') {
          return {
            findOne: async () => ({
              _id: 'g-1', accountId: 'u-1', accountVersion: 1, clientId: 'portal', clientVersion: 1,
              expiresAt: grantExpires, asOf: new Date(), payload: 'sealed-grant',
            }),
          };
        }
        throw new Error(`Unexpected collection ${name}`);
      },
    };
    const sessSvc = new SessionsService(
      sessDb as never,
      { active: async () => ({ _id: 'u-1', sessionVersion: 1, credentialVersion: 1 }), roles: async () => ['user'] } as never,
      { cookie: () => 'raw-token', get: async () => ({ binding: { _id: 'b-1', digest: 'bd', expiresAt: grantExpires } }) } as never,
      { digests: () => ['d'], equal: () => true, open: () => ({ accountId: 'u-1', clientId: 'portal' }) } as never,
      { get: (k: string) => (k === 'KSSO_PORTAL_CLIENT_ID' ? 'portal' : 3600) } as never,
    );
    await expect(sessSvc.require({} as never, false, { touch: false })).resolves.toMatchObject({ user: { _id: 'u-1' } });
    expect(updateOne).not.toHaveBeenCalled();

    // 1b. SSE background poll calls sessions.require(req, false, { touch: false }) and emits session_expired on 401 ApiError
    vi.useFakeTimers();
    try {
      const pollWrites: string[] = [];
      let pollEnded = false;
      const requireSpy = vi.fn().mockRejectedValue(new ApiError('unauthenticated', 'Expired', 401));
      const sseCtrl = new NotificationsController(
        {
          activeOrgIds: vi.fn().mockResolvedValue(new Set<string>()),
          subscribe: vi.fn().mockReturnValue(vi.fn()),
          unreadCount: vi.fn().mockResolvedValue({ unreadCount: 0, latestSequence: 10 }),
          fetchSinceSequence: vi.fn(),
        } as never,
        { require: requireSpy } as never,
      );
      const sseRes = {
        status: vi.fn(), setHeader: vi.fn(), flushHeaders: vi.fn(),
        write: vi.fn((chunk: string) => { pollWrites.push(chunk); }),
        end: vi.fn(() => { pollEnded = true; }),
        on: vi.fn(),
        get writableEnded() { return pollEnded; },
      };
      await sseCtrl.stream({ principal: { user: { _id: 'u-1' } }, on: vi.fn() } as never, sseRes as never, undefined, {});
      await vi.advanceTimersByTimeAsync(3100);
      expect(requireSpy).toHaveBeenCalledWith(expect.anything(), false, { touch: false });
      expect(pollWrites.join('')).toContain('event: session_expired');
      expect(pollEnded).toBe(true);
    } finally {
      vi.useRealTimers();
    }

    // 2. NotificationsService.dispatchOutboxEvent allocates sequence & inserts recipient inside ONE transaction
    const now = new Date('2026-11-25T10:00:00.000Z');
    const txSession = { id: 'tx-1' };
    const nextSequence = vi.fn().mockResolvedValue(42);
    const recipientInsert = vi.fn().mockResolvedValue({ insertedId: 'nr-1' });
    const notifDb = {
      primaryTime: vi.fn().mockResolvedValue(now),
      transaction: vi.fn(async <T,>(work: (s: unknown) => Promise<T>) => work(txSession)),
      nextSequence,
      collection: (name: string) => {
        if (name === 'notification_outbox') {
          return {
            findOne: async () => ({
              _id: 'n-1', eventId: 'ev-1', type: 'order.paid', category: 'billing', scope: 'personal',
              recipientUserIds: ['u-1'], title: { vi: 'a', en: 'a' }, body: { vi: 'b', en: 'b' },
              metadata: {}, status: 'pending', createdAt: now, purgeAt: new Date(now.getTime() + 86_400_000),
            }),
            updateOne: async () => ({ modifiedCount: 1 }),
          };
        }
        if (name === 'notifications') return { insertOne: async () => ({ insertedId: 'n-1' }) };
        if (name === 'notification_recipients') return { findOne: async () => null, insertOne: recipientInsert };
        throw new Error(`Unexpected collection ${name}`);
      },
    };
    const notifSvc = new NotificationsService(notifDb as never);
    expect(await notifSvc.dispatchOutboxEvent('ev-1')).toBe(1);
    expect(notifDb.transaction).toHaveBeenCalledTimes(1);
    expect(nextSequence).toHaveBeenCalledWith('notif-seq:u-1', txSession);
    expect(recipientInsert).toHaveBeenCalledWith(expect.objectContaining({ sequence: 42 }), { session: txSession });

    // 3. GeneralSettingsService.getPublished retries on concurrent publish instead of caching empty unconfigured DTO!
    const stateReads = vi.fn()
      .mockResolvedValueOnce({ _id: 'singleton', publishedVersion: 2 })
      .mockResolvedValueOnce({ _id: 'singleton', publishedVersion: 3 });
    const versionReads = vi.fn()
      .mockResolvedValueOnce(null) // v2 was just archived by concurrent publish!
      .mockResolvedValueOnce({
        _id: 'v3', version: 3, status: 'published',
        support: { email: 'support@kwork.io.vn', emailVerified: true, phoneE164: '+84901234567', phoneVerified: true, hours: { vi: 'a', en: 'b' }, timeZone: 'Asia/Ho_Chi_Minh' },
        business: { displayName: 'KWork', legalName: 'KWork Co', address: 'HCM', taxId: '0123' },
        publishedAt: now, createdAt: now, updatedAt: now, createdBy: 'a1', updatedBy: 'a1',
      });
    const gsSvc = new GeneralSettingsService(
      { collection: (n: string) => (n === 'general_settings_state' ? { findOne: stateReads } : { findOne: versionReads }) } as never,
      {} as never, {} as never,
    );
    const pub = await gsSvc.getPublished();
    expect(pub.status).toBe('published');
    expect(pub.version).toBe(3);
    expect(pub.commercialContactReady).toBe(true);
    expect(ApiError).toBeDefined();
  });
});

describe('Round-4 Review Regression Tests (Payout Conflict & Manual Dedupe, Refund-Pending Recovery, SePay Strict Validation, SSE Verify Latch, Uncached Archived Fallback, SCIM Batch Remove)', () => {
  it('blocks recordPayoutReturn on conflicted inbound movements and prevents reusing manual returnMovementReference', async () => {
    const now = new Date('2026-11-25T10:30:00.000Z');
    const postJournal = vi.fn().mockResolvedValue({ created: true });
    const mockAuth = { lock: vi.fn().mockResolvedValue({ user: { _id: 'fin-1' } }) };

    // 1. Conflicted inbound movement MUST NOT be credited by recordPayoutReturn
    const conflictDb = {
      transaction: async <T,>(work: (s: unknown) => Promise<T>) => work({}),
      lockState: vi.fn().mockResolvedValue(now),
      collection: (name: string) => {
        if (name === 'withdrawal_requests') {
          return {
            findOne: async () => ({
              _id: 'wd-1', withdrawalCode: 'WD-1', billingAccountId: 'ba-1',
              amountVnd: 100_000, feeVnd: 0, netVnd: 100_000, status: 'paid', version: 5,
            }),
          };
        }
        if (name === 'bank_movements') {
          return {
            findOne: async () => ({
              _id: 'mv-conf', provider: 'sepay', merchantId: 'm1', environment: 'production',
              bankAccountNormalized: '0123456789', direction: 'in', bankReference: 'FT-CONF',
              amountVnd: 100_000, allocationStatus: 'review_required', receiptBooked: true,
            }),
          };
        }
        if (name === 'payment_review_cases') {
          return { findOne: async () => ({ _id: 'rev-c', movementId: 'mv-conf', reason: 'movement_data_conflict', status: 'open' }) };
        }
        throw new Error(`Unexpected collection ${name}`);
      },
    };
    const wdConflict = new WithdrawalsService(
      conflictDb as never,
      { get: (k: string) => ({ KSSO_SEPAY_ENABLED: true, KSSO_SEPAY_MERCHANT_ID: 'm1', KSSO_SEPAY_ENV: 'production', KSSO_SEPAY_ACCOUNT_NUMBER: '0123456789' }[k] ?? '') } as never,
      {} as never, mockAuth as never, { record: vi.fn() } as never, {} as never, { postJournal } as never, { enqueue: vi.fn() } as never,
    );
    await expect(
      wdConflict.recordPayoutReturn({} as never, 'wd-1', { expectedVersion: 5, returnMovementReference: 'FT-CONF', reason: 'Bounced transfer' }),
    ).rejects.toMatchObject({ code: 'conflict_requires_audit' });
    expect(postJournal).not.toHaveBeenCalled();

    // 2. Manual path (SePay disabled) MUST block reusing the same returnMovementReference across two withdrawals!
    const manualDb = {
      transaction: async <T,>(work: (s: unknown) => Promise<T>) => work({}),
      lockState: vi.fn().mockResolvedValue(now),
      collection: (name: string) => {
        if (name === 'withdrawal_requests') {
          return {
            findOne: async (q: Record<string, unknown>) => {
              if (q.returnMovementReference === 'FT-MAN-DUP') return { _id: 'wd-prev', status: 'payout_returned', returnMovementReference: 'FT-MAN-DUP' };
              return { _id: 'wd-2', withdrawalCode: 'WD-2', billingAccountId: 'ba-2', amountVnd: 100_000, feeVnd: 0, netVnd: 100_000, status: 'paid', version: 3 };
            },
          };
        }
        if (name === 'bank_movements') return { findOne: async () => null };
        throw new Error(`Unexpected collection ${name}`);
      },
    };
    const wdManual = new WithdrawalsService(
      manualDb as never,
      { get: (k: string) => (k === 'KSSO_SEPAY_ENABLED' ? false : (k === 'KSSO_SEPAY_ENV' ? 'production' : '')) } as never,
      {} as never, mockAuth as never, { record: vi.fn() } as never, {} as never, { postJournal } as never, { enqueue: vi.fn() } as never,
    );
    await expect(
      wdManual.recordPayoutReturn({} as never, 'wd-2', { expectedVersion: 3, returnMovementReference: 'FT-MAN-DUP', reason: 'Duplicate manual return' }),
    ).rejects.toMatchObject({ code: 'return_reference_already_used' });
    expect(postJournal).not.toHaveBeenCalled();
  });

  it('restores refund_pending status after conflict audit, does not reopen adjudicated conflict on overlap resync, and routes duplicate subscription_new to review', async () => {
    const now = new Date('2026-11-25T10:30:00.000Z');
    const reviewCaseState: Record<string, unknown> = {
      _id: 'rev-rp', caseCode: 'REV-RP', movementId: 'mv-rp', amountVnd: 100_000,
      reason: 'underpaid', status: 'refund_pending',
    };
    const movementState = {
      _id: 'mv-rp', provider: 'sepay', merchantId: 'm1', environment: 'production',
      bankAccountNormalized: '0123456789', bankReference: 'FT-RP', missingBankReference: false,
      direction: 'in', amountVnd: 100_000, occurredAt: new Date('2026-11-25T03:00:00.000Z'),
      allocationStatus: 'refund_pending', receiptBooked: true,
    };
    const mockSettings = {
      get: (k: string) => ({
        KSSO_SEPAY_MERCHANT_ID: 'm1', KSSO_SEPAY_ENV: 'production',
        KSSO_SEPAY_PAYMENT_PREFIX: 'KSSO', KSSO_SEPAY_ACCOUNT_NUMBER: '0123456789',
      }[k] ?? ''),
    };
    const mockDb = {
      transaction: async <T,>(work: (s: unknown) => Promise<T>) => work({}),
      primaryTime: vi.fn().mockResolvedValue(now),
      lockState: vi.fn().mockResolvedValue(now),
      collection: (name: string) => {
        if (name === 'bank_movement_aliases') return { findOne: async () => null, insertOne: async () => ({}) };
        if (name === 'bank_movements') return { findOne: async () => movementState };
        if (name === 'payment_review_cases') {
          return {
            findOne: async () => reviewCaseState,
            updateOne: async (_q: unknown, u: { $set?: Record<string, unknown>; $unset?: Record<string, unknown>; $addToSet?: Record<string, string> }) => {
              Object.assign(reviewCaseState, u.$set);
              if (u.$unset) {
                for (const k of Object.keys(u.$unset)) delete reviewCaseState[k];
              }
              if (u.$addToSet?.resolvedConflictDigests) {
                const list = (reviewCaseState.resolvedConflictDigests as string[] | undefined) ?? [];
                if (!list.includes(u.$addToSet.resolvedConflictDigests)) list.push(u.$addToSet.resolvedConflictDigests);
                reviewCaseState.resolvedConflictDigests = list;
              }
              return { modifiedCount: 1 };
            },
          };
        }
        throw new Error(`Unexpected collection ${name}`);
      },
    };
    const sepay = new SepayService(
      mockDb as never, mockSettings as never, {} as never,
      { lock: vi.fn().mockResolvedValue({ user: { _id: 'fin-1' } }) } as never,
      { record: vi.fn() } as never, { postJournal: vi.fn() } as never, {} as never, { enqueue: vi.fn() } as never,
    );

    const conflictingPayload = {
      id: 'api-conflict-1', gateway: 'MB', transactionDate: '2026-11-25 10:00:00',
      accountNumber: '0123456789', content: 'diff amount', transferType: 'in' as const,
      transferAmount: 105_000, referenceCode: 'FT-RP',
    };

    // 1. Conflicting API row pauses refund_pending case and preserves previousStatus + previousReason + pendingConflictDigest
    const firstConflict = await sepay.ingestBankTransactionInTx({
      merchantId: 'm1', environment: 'production', sourceKind: 'api_v2_uuid', externalId: 'api-conflict-1',
      payload: conflictingPayload, session: {} as never,
    });
    expect(firstConflict.status).toBe('needs_review');
    expect(reviewCaseState.status).toBe('open');
    expect(reviewCaseState.reason).toBe('movement_data_conflict');
    expect(reviewCaseState.previousStatus).toBe('refund_pending');
    expect(reviewCaseState.previousReason).toBe('underpaid');

    // 2. Finance audits conflict -> restores refund_pending & underpaid (so approveRefund works!) and records resolvedConflictDigests
    const resolved = await sepay.resolveReviewCase({} as never, 'rev-rp', { action: 'resolve_conflict', note: 'Verified bank statement' });
    expect(resolved.status).toBe('refund_pending');
    expect(resolved.reason).toBe('underpaid');
    expect(reviewCaseState.status).toBe('refund_pending');
    expect(reviewCaseState.reason).toBe('underpaid');

    // 3. Next overlap sync reads the EXACT same conflicting API row -> MUST NOT reopen the adjudicated conflict!
    const resynced = await sepay.ingestBankTransactionInTx({
      merchantId: 'm1', environment: 'production', sourceKind: 'api_v2_uuid', externalId: 'api-conflict-1',
      payload: conflictingPayload, session: {} as never,
    });
    expect(resynced.status).toBe('refund_pending');
    expect(reviewCaseState.status).toBe('refund_pending');
    expect(reviewCaseState.reason).toBe('underpaid');

    // 4. Duplicate subscription_new order arriving after first order activated Pro routes cleanly to review (duplicate_payment)
    const openedCases: Array<Record<string, unknown>> = [];
    const dupNewDb = {
      primaryTime: vi.fn().mockResolvedValue(now),
      lockState: vi.fn().mockResolvedValue(now),
      collection: (name: string) => {
        if (name === 'bank_movement_aliases') return { findOne: async () => null, insertOne: async () => ({}) };
        if (name === 'bank_movements') return { findOne: async () => null, insertOne: async () => ({}), updateOne: async () => ({}) };
        if (name === 'payment_intents') return { findOne: async () => ({ _id: 'pi-new2', paymentCode: 'KSSONEW2222', billingAccountId: 'ba-1', orderId: 'ord-new-2', amountVnd: 199_000, status: 'pending', expiresAt: new Date(now.getTime() - 5_000) }) };
        if (name === 'billing_orders') return { findOne: async () => ({ _id: 'ord-new-2', billingAccountId: 'ba-1', kind: 'subscription_new', status: 'awaiting_payment', planCode: 'pro', billingCycle: 'monthly', qrAmountVnd: 199_000 }) };
        if (name === 'subscriptions') return { findOne: async () => ({ _id: 'sub-1', billingAccountId: 'ba-1', planCode: 'pro', billingCycle: 'monthly', status: 'active', currentPeriodEnd: new Date('2026-12-25T00:00:00.000Z') }) };
        if (name === 'payment_review_cases') return { findOne: async () => null, insertOne: async (d: Record<string, unknown>) => { openedCases.push(d); return { insertedId: d._id }; } };
        if (name === 'billing_accounts') return { findOne: async () => ({ _id: 'ba-1', ownerType: 'user', ownerId: 'u-1' }) };
        throw new Error(`Unexpected collection ${name}`);
      },
    };
    const settleSpy = vi.fn();
    const sepayDupNew = new SepayService(
      dupNewDb as never, mockSettings as never, {} as never, {} as never,
      { record: vi.fn() } as never, { postJournal: vi.fn().mockResolvedValue({ created: true }) } as never,
      { settleOrderInTx: settleSpy } as never, { enqueue: vi.fn() } as never,
    );
    const dupRes = await sepayDupNew.ingestBankTransactionInTx({
      merchantId: 'm1', environment: 'production', sourceKind: 'webhook_numeric_id', externalId: 'wh-new2',
      receivedAt: new Date(now.getTime() - 10_000),
      payload: { id: 'wh-new2', gateway: 'MB', transactionDate: '2026-11-25 10:30:00', accountNumber: '0123456789', content: 'KSSONEW2222', transferType: 'in', transferAmount: 199_000, referenceCode: 'FT-NEW2' },
      session: {} as never,
    });
    expect(dupRes.status).toBe('needs_review');
    expect(openedCases[0]?.reason).toBe('duplicate_payment');
    expect(settleSpy).not.toHaveBeenCalled();
  });

  it.each([
    ['production', 'merchant', 'allocated'],
    ['sandbox', 'merchant', 'needs_review'],
    ['production', 'another-merchant', 'needs_review'],
  ] as const)('matches a late statement to a timely receipt in %s for %s', async (environment, merchantId, expected) => {
    const expiresAt = new Date('2026-11-25T12:00:00Z');
    const receivedAt = new Date('2026-11-25T11:59:55Z');
    const now = new Date('2026-11-25T12:00:05Z');
    const receipt = { eventId: 'evt-1', bankReference: 'FT-123', account: '0123456789', receivedAt };
    const findReceipt = vi.fn(async (filter: { merchantId: string; environment: string }) =>
      filter.merchantId === 'merchant' && filter.environment === 'production' ? { receivedAt } : null);
    const settleOrderInTx = vi.fn();
    const openCase = vi.fn();
    const db = {
      primaryTime: async () => now, lockState: async () => now,
      collection: (name: string) => {
        switch (name) {
          case 'bank_movement_aliases':
          case 'bank_movements': return { findOne: async () => null, insertOne: vi.fn(), updateOne: vi.fn() };
          case 'payment_review_cases': return { findOne: async () => null, insertOne: openCase };
          case 'billing_accounts': return { findOne: async () => null };
          case 'payment_intents': return {
            findOne: async () => ({ _id: 'intent', orderId: 'order', billingAccountId: 'billing', amountVnd: 5000, status: 'pending', expiresAt }),
            updateOne: vi.fn(),
          };
          case 'billing_orders': return {
            findOne: async () => ({ _id: 'order', billingAccountId: 'billing', status: 'awaiting_payment', kind: 'wallet_topup', pendingWebhookReceipts: [receipt] }),
          };
          case 'payment_provider_events': return { findOne: findReceipt };
          default: throw new Error(`Unexpected collection ${name}`);
        }
      },
    };
    const settings = { get: (key: string) => key === 'KSSO_SEPAY_PAYMENT_PREFIX' ? 'KSSO' : receipt.account };
    const sepay = new SepayService(db as never, settings as never, {} as never, {} as never,
      { record: vi.fn() } as never, { postJournal: vi.fn() } as never, { settleOrderInTx } as never, {} as never);
    const result = await sepay.ingestBankTransactionInTx({
      merchantId, environment, sourceKind: 'api_v2_uuid', externalId: 'tx-1', session: {} as never,
      payload: {
        id: 'tx-1', gateway: 'MB', transactionDate: receivedAt.toISOString(), accountNumber: receipt.account,
        referenceCode: receipt.bankReference, content: 'KSSOABC123', transferType: 'in', transferAmount: 5000,
      },
    });
    expect(findReceipt).toHaveBeenCalledWith(expect.objectContaining({
      _id: { $in: [receipt.eventId] }, merchantId, environment, protectedOrderId: 'order',
      receivedAt: { $lt: expiresAt }, status: { $in: ['received', 'failed'] },
    }), expect.anything());
    expect(result.status).toBe(expected);
    expect(settleOrderInTx).toHaveBeenCalledTimes(expected === 'allocated' ? 1 : 0);
    if (expected === 'needs_review') expect(openCase).toHaveBeenCalledWith(expect.objectContaining({ reason: 'late_payment' }), expect.anything());
  });

  it('rejects HTTP 200 error payloads without advancing checkpoint, rejects fractional VND amounts, and quarantines missing account_number rows', async () => {
    const now = new Date('2026-11-25T10:30:00.000Z');
    const prevSync = new Date('2026-11-25T08:00:00.000Z');
    let cp: Record<string, unknown> = { _id: 'cp', lastSyncedAt: prevSync };
    const quarantined: Array<Record<string, unknown>> = [];
    const mockSettings = {
      get: (k: string) => ({
        KSSO_SEPAY_ENABLED: true, KSSO_SEPAY_API_TOKEN: 'tok', KSSO_SEPAY_API_BASE_URL: 'https://userapi.sepay.vn/v2',
        KSSO_SEPAY_MERCHANT_ID: 'm1', KSSO_SEPAY_ENV: 'production', KSSO_SEPAY_PAYMENT_PREFIX: 'KSSO', KSSO_SEPAY_ACCOUNT_NUMBER: '0123456789',
      }[k] ?? ''),
    };
    const mockDb = {
      primaryTime: vi.fn().mockResolvedValue(now),
      transaction: async <T,>(work: (s: unknown) => Promise<T>) => work({}),
      collection: (name: string) => {
        if (name === 'billing_sync_checkpoints') {
          return {
            findOne: async () => cp,
            updateOne: async (_q: unknown, u: { $set?: Record<string, unknown> }) => { cp = { ...cp, ...u.$set }; return { modifiedCount: 1 }; },
          };
        }
        if (name === 'payment_provider_events') {
          return { insertOne: async (doc: Record<string, unknown>) => { quarantined.push(doc); return { insertedId: doc._id }; } };
        }
        throw new Error(`Unexpected collection ${name}`);
      },
    };
    const sepay = new SepayService(
      mockDb as never, mockSettings as never, { seal: () => 'sealed' } as never, {} as never,
      { record: vi.fn() } as never, { postJournal: vi.fn() } as never, {} as never, { enqueue: vi.fn() } as never,
    );

    // 1. HTTP 200 with {"status":"error"} MUST throw and NOT advance lastSyncedAt!
    await expect(
      sepay.syncTransactionsApi({
        fetcher: (async () => new Response(JSON.stringify({ status: 'error', message: 'rate_limited' }), { status: 200 })) as typeof fetch,
      }),
    ).rejects.toMatchObject({ code: 'sepay_api_invalid_response' });
    expect(cp.lastSyncedAt).toBe(prevSync);

    // 2. Fractional VND (10000.7) and missing account_number+va MUST be quarantined as status:'quarantined', never truncated or backfilled!
    const res = await sepay.syncTransactionsApi({
      fetcher: (async () =>
        new Response(
          JSON.stringify({
            data: [
              { id: 'frac-1', account_number: '0123456789', amount_in: 10000.7, reference_number: 'FT-F1', transaction_date: '2026-11-25 10:00:00' },
              { id: 'no-acc-1', amount_in: 50000, reference_number: 'FT-NA1', transaction_date: '2026-11-25 10:00:00' },
            ],
            meta: { pagination: { current_page: 1, total_pages: 1, has_more: false } },
          }),
          { status: 200 },
        )) as typeof fetch,
    });
    expect(res.synced).toBe(0);
    expect(res.quarantined).toBe(2);
    expect(quarantined).toHaveLength(2);
    expect(quarantined.every((q) => q.status === 'quarantined')).toBe(true);
    expect(quarantined.map((q) => q.lastError)).toEqual(['invalid_api_row_amount', 'missing_api_row_account']);
  });

  it('latches SSE verifySession across coalesced drains, never caches archived settings on double-publish race, and batches SCIM group member removals', async () => {
    // 1. SSE: poll drainFromInbox(true) arriving while listener drainFromInbox(false) is in flight MUST verify session on next pass!
    vi.useFakeTimers();
    try {
      let releaseFirstDrain!: () => void;
      const firstDrainBlocker = new Promise<void>((resolve) => { releaseFirstDrain = resolve; });
      let subscribeCb!: () => void;
      let fetchCalls = 0;
      const writes: string[] = [];
      let ended = false;
      const requireSpy = vi.fn().mockRejectedValue(new ApiError('unauthenticated', 'Idle expired', 401));
      const ctrl = new NotificationsController(
        {
          activeOrgIds: vi.fn().mockResolvedValue(new Set<string>()),
          subscribe: vi.fn((_u: string, cb: () => void) => { subscribeCb = cb; return vi.fn(); }),
          unreadCount: vi.fn().mockResolvedValue({ unreadCount: 0, latestSequence: 1 }),
          fetchSinceSequence: vi.fn(async () => {
            fetchCalls += 1;
            if (fetchCalls === 1) await firstDrainBlocker;
            return { resyncRequired: false, events: [] };
          }),
        } as never,
        { require: requireSpy } as never,
      );
      const sseRes = {
        status: vi.fn(), setHeader: vi.fn(), flushHeaders: vi.fn(),
        write: vi.fn((c: string) => { writes.push(c); }),
        end: vi.fn(() => { ended = true; }),
        on: vi.fn(),
        get writableEnded() { return ended; },
      };
      await ctrl.stream({ principal: { user: { _id: 'u-1' } }, on: vi.fn() } as never, sseRes as never, undefined, {});
      // Trigger listener wakeup (verifySession=false) that blocks in fetchSinceSequence
      subscribeCb();
      await Promise.resolve();
      // While blocked, 3s poll fires drainFromInbox(true) -> MUST latch verifyQueued!
      await vi.advanceTimersByTimeAsync(3100);
      releaseFirstDrain();
      await vi.advanceTimersByTimeAsync(10);
      expect(requireSpy).toHaveBeenCalledWith(expect.anything(), false, { touch: false });
      expect(writes.join('')).toContain('event: session_expired');
      expect(ended).toBe(true);
    } finally {
      vi.useRealTimers();
    }

    // 2. GeneralSettings: archived fallback on double-publish race MUST NOT populate cache!
    const now = new Date('2026-11-25T10:30:00.000Z');
    const makeVer = (v: number, status: 'published' | 'archived', email: string) => ({
      _id: `v${v}`, version: v, status,
      support: { email, emailVerified: true, phoneE164: '+84901234567', phoneVerified: true, hours: { vi: 'a', en: 'b' }, timeZone: 'Asia/Ho_Chi_Minh' },
      business: { displayName: 'KWork', legalName: 'KWork Co', address: 'HCM', taxId: '0123' },
      publishedAt: now, createdAt: now, updatedAt: now, createdBy: 'a1', updatedBy: 'a1',
    });
    const stateMock = vi.fn()
      .mockResolvedValueOnce({ _id: 'singleton', publishedVersion: 2 })
      .mockResolvedValueOnce({ _id: 'singleton', publishedVersion: 3 })
      .mockResolvedValueOnce({ _id: 'singleton', publishedVersion: 4 });
    const verMock = vi.fn()
      .mockResolvedValueOnce(null) // v2 archived
      .mockResolvedValueOnce(null) // v3 also archived during double publish!
      .mockResolvedValueOnce(makeVer(3, 'archived', 'old-v3@kwork.io.vn')) // exactVersion fallback (UNCACHED!)
      .mockResolvedValueOnce(makeVer(4, 'published', 'live-v4@kwork.io.vn')); // next read MUST hit DB and return v4!
    const gsSvc = new GeneralSettingsService(
      { collection: (n: string) => (n === 'general_settings_state' ? { findOne: stateMock } : { findOne: verMock }) } as never,
      {} as never, {} as never,
    );
    const first = await gsSvc.getPublished();
    expect(first.version).toBe(3);
    const second = await gsSvc.getPublished();
    expect(second.version).toBe(4);
    expect(second.support.email).toBe('live-v4@kwork.io.vn');

    // 3. SCIM group PATCH remove members batches all IDs into ONE single $in find query (no sequential findOne!)
    const scimFindOne = vi.fn();
    const scimFind = vi.fn().mockReturnValue({
      toArray: async () => [
        { _id: 'sl-1', userId: 'u-1', displayName: 'One', userName: 'one@acme.example' },
        { _id: 'sl-2', userId: 'u-2', displayName: 'Two', userName: 'two@acme.example' },
      ],
    });
    let savedMembers: string[] = [];
    const scimDb = {
      transaction: async <T,>(work: (s: unknown) => Promise<T>) => work({}),
      lockState: vi.fn().mockResolvedValue(now),
      collection: (name: string) => {
        if (name === 'org_groups') {
          return {
            findOne: async () => ({
              _id: 'grp-1', orgId: 'org-1', displayName: 'Eng', memberUserIds: ['u-1', 'u-2', 'u-3'],
              assignedClientIds: [], version: 1, createdAt: now, updatedAt: now,
            }),
            findOneAndUpdate: async (_q: unknown, u: { $set: { memberUserIds: string[] } }) => {
              savedMembers = u.$set.memberUserIds;
              return {
                _id: 'grp-1', orgId: 'org-1', displayName: 'Eng', memberUserIds: savedMembers,
                assignedClientIds: [], version: 2, createdAt: now, updatedAt: now,
              };
            },
          };
        }
        if (name === 'scim_user_links') return { findOne: scimFindOne, find: scimFind };
        throw new Error(`Unexpected collection ${name}`);
      },
    };
    const scimSvc = new ScimService(scimDb as never, {} as never, { record: vi.fn() } as never, {} as never, {} as never, {} as never);
    await scimSvc.patchScimGroup(
      { _id: 'c1', orgId: 'org-1' } as never,
      'grp-1',
      { Operations: [{ op: 'remove', path: 'members', value: [{ value: 'sl-1' }, { value: 'sl-2' }, { value: 'sl-missing' }] }] },
      'https://auth.kwork.io.vn',
    );
    expect(scimFindOne).not.toHaveBeenCalled();
    expect(scimFind).toHaveBeenCalledWith(
      expect.objectContaining({
        orgId: 'org-1',
        deleted: { $ne: true },
        $or: [{ _id: { $in: ['sl-1', 'sl-2', 'sl-missing'] } }, { userId: { $in: ['sl-1', 'sl-2', 'sl-missing'] } }],
      }),
      expect.anything(),
    );
    expect(savedMembers).toEqual(['u-3']);
  });

  it('quarantines contradictory SePay v2 transfer_type/amount & missing/bad dates, filters by bank_account_id & local account, and links MANUAL payout return without double-booking', async () => {
    const now = new Date('2026-11-25T10:30:00.000Z');
    const requestedUrls: string[] = [];
    const quarantined: Array<Record<string, unknown>> = [];
    const postJournal = vi.fn().mockResolvedValue({ created: true });
    const movements: Array<Record<string, unknown>> = [
      {
        _id: 'mv-manual-ret',
        provider: 'sepay',
        merchantId: 'm1',
        environment: 'production',
        bankAccountNormalized: 'MANUAL',
        bankReference: 'FT-MAN-RET-1',
        missingBankReference: false,
        receiptBooked: false,
        direction: 'in',
        amountVnd: 150_000,
        occurredAt: new Date('2026-11-24T09:00:00.000Z'),
        allocationStatus: 'allocated',
        allocatedWithdrawalId: 'wd-manual-1',
      },
    ];
    const aliases: Array<Record<string, unknown>> = [];
    const mockSettings = {
      get: (k: string) => ({
        KSSO_SEPAY_ENABLED: true,
        KSSO_SEPAY_API_TOKEN: 'tok',
        KSSO_SEPAY_API_BASE_URL: 'https://userapi.sepay.vn/v2',
        KSSO_SEPAY_BANK_ACCOUNT_ID: 'acc-uuid-1234',
        KSSO_SEPAY_MERCHANT_ID: 'm1',
        KSSO_SEPAY_ENV: 'production',
        KSSO_SEPAY_PAYMENT_PREFIX: 'KSSO',
        KSSO_SEPAY_ACCOUNT_NUMBER: '0123456789',
      }[k] ?? ''),
    };
    const mockDb = {
      primaryTime: vi.fn().mockResolvedValue(now),
      transaction: async <T,>(work: (s: unknown) => Promise<T>) => work({}),
      lockState: vi.fn().mockResolvedValue(now),
      collection: (name: string) => {
        if (name === 'billing_sync_checkpoints') return { findOne: async () => null, updateOne: async () => ({ modifiedCount: 1 }) };
        if (name === 'payment_provider_events') {
          return { insertOne: async (d: Record<string, unknown>) => { quarantined.push(d); return { insertedId: d._id }; } };
        }
        if (name === 'bank_movement_aliases') {
          return {
            findOne: async (q: Record<string, unknown>) => aliases.find((a) => a.externalId === q.externalId) ?? null,
            insertOne: async (d: Record<string, unknown>) => { aliases.push(d); return { insertedId: d._id }; },
          };
        }
        if (name === 'bank_movements') {
          return {
            findOne: async (q: Record<string, unknown>) => {
              if (q._id) return movements.find((m) => m._id === q._id) ?? null;
              return movements.find(
                (m) => m.bankAccountNormalized === q.bankAccountNormalized && m.bankReference === q.bankReference && m.direction === q.direction,
              ) ?? null;
            },
            insertOne: async (d: Record<string, unknown>) => { movements.push(d); return { insertedId: d._id }; },
            updateOne: async (q: Record<string, unknown>, u: { $set?: Record<string, unknown> }) => {
              const found = movements.find((m) => m._id === q._id);
              if (found && u.$set) Object.assign(found, u.$set);
              return { modifiedCount: found ? 1 : 0 };
            },
          };
        }
        throw new Error(`Unexpected collection ${name}`);
      },
    };
    const sepay = new SepayService(
      mockDb as never, mockSettings as never, { seal: () => 'sealed' } as never, {} as never,
      { record: vi.fn() } as never, { postJournal } as never, {} as never, { enqueue: vi.fn() } as never,
    );

    const res = await sepay.syncTransactionsApi({
      fetcher: (async (url: string | URL) => {
        requestedUrls.push(String(url));
        return new Response(
          JSON.stringify({
            data: [
              // 1. Contradictory transfer_type: 'out' with BOTH amount_in and amount_out > 0 -> MUST quarantine, NOT post!
              { id: 'bad-dir', transfer_type: 'out', amount_in: 5000, amount_out: 7000, account_number: '0123456789', transaction_date: '2026-11-25 10:00:00', reference_number: 'FT-BD' },
              // 2. Missing transaction_date -> MUST quarantine instead of defaulting to now!
              { id: 'no-date', transfer_type: 'in', amount_in: 50_000, account_number: '0123456789', reference_number: 'FT-ND' },
              // 3. Invalid calendar date -> MUST quarantine!
              { id: 'bad-date', transfer_type: 'in', amount_in: 50_000, account_number: '0123456789', transaction_date: '2026-02-31 10:00:00', reference_number: 'FT-BDT' },
              // 4. Unrelated merchant bank account under shared API token -> MUST skip locally BEFORE postJournal!
              { id: 'other-acc', transfer_type: 'in', amount_in: 99_000, account_number: '9999999999', transaction_date: '2026-11-25 10:00:00', reference_number: 'FT-OTH' },
              // 5. Real statement row matching earlier offline MANUAL payout return -> upgrades bankAccountNormalized without creating 2nd movement or posting bank_receipt!
              { id: 'uuid-ret-1', transfer_type: 'in', amount_in: 150_000, account_number: '0123456789', transaction_date: '2026-11-25 09:00:00', reference_number: 'FT-MAN-RET-1' },
            ],
            meta: { pagination: { current_page: 1, total_pages: 1, has_more: false } },
          }),
          { status: 200 },
        );
      }) as typeof fetch,
    });

    expect(requestedUrls[0]).toContain('bank_account_id=acc-uuid-1234');
    expect(requestedUrls[0]).not.toContain('account_number=');
    expect(res.quarantined).toBe(3);
    expect(quarantined.map((q) => q.lastError)).toEqual(['invalid_api_row_direction', 'invalid_api_row_date', 'invalid_api_row_date']);
    expect(res.synced).toBe(1);
    expect(movements).toHaveLength(1);
    expect(movements[0]?.bankAccountNormalized).toBe('0123456789');
    expect(aliases).toHaveLength(1);
    expect(aliases[0]?.movementId).toBe('mv-manual-ret');
    expect(postJournal).not.toHaveBeenCalled();
  });

  it('blocks renewal past 3-day grace or effective scheduled cancel, and freezes renewal period across concurrent two-tab quotes', async () => {
    const now = new Date('2026-11-25T10:00:00.000Z');
    const expiredEnd = new Date('2026-11-21T00:00:00.000Z'); // 4+ days ago -> grace expired even before worker ran!
    expect(() =>
      assertSubscriptionOrderTransition(
        'subscription_renewal',
        'pro',
        'monthly',
        {
          _id: 's1', billingAccountId: 'ba-1', planCode: 'pro', billingCycle: 'monthly', planVersion: 'v1', status: 'past_due',
          currentPeriodStart: new Date('2026-10-21T00:00:00.000Z'), currentPeriodEnd: expiredEnd, anchorDayUtc: 21,
          gracePeriodEnd: new Date('2026-11-24T00:00:00.000Z'), autoRenewFromWallet: true, version: 2, createdAt: now, updatedAt: now,
        },
        now,
      ),
    ).toThrow(/grace/i);

    // Effective scheduled cancellation to Free MUST block late renewal settlement even before worker downgrades planCode!
    const scheduledCancelSub = {
      _id: 's2', billingAccountId: 'ba-1', planCode: 'pro' as const, billingCycle: 'monthly' as const, planVersion: 'v1', status: 'active' as const,
      currentPeriodStart: new Date('2026-10-25T00:00:00.000Z'), currentPeriodEnd: new Date('2026-11-25T08:00:00.000Z'), anchorDayUtc: 25,
      scheduledChange: { targetPlanCode: 'free' as const, targetBillingCycle: 'none' as const, effectiveAt: new Date('2026-11-25T08:00:00.000Z'), reason: 'cancel' as const, requestedAt: new Date('2026-11-20T00:00:00.000Z'), requestedBy: 'u1' },
      autoRenewFromWallet: false, version: 3, createdAt: now, updatedAt: now,
    };
    expect(() =>
      assertSubscriptionOrderSettleable(
        { kind: 'subscription_renewal', planCode: 'pro', billingCycle: 'monthly', sourcePeriodEnd: new Date('2026-11-25T08:00:00.000Z'), targetPeriodKey: 'pro:monthly:2026-11-25' },
        scheduledCancelSub,
        now,
      ),
    ).toThrow(/cancellation/i);

    // Two-tab renewal: Tab 2 calls createOrder WITHOUT expectedSubscriptionVersion after Tab 1 already renewed to 2027-01-01 -> MUST throw 409 subscription_period_changed!
    const createHoldSpy = vi.fn();
    const mockDb = {
      transaction: async <T,>(work: (s: unknown) => Promise<T>) => work({}),
      lockState: vi.fn().mockResolvedValue(now),
      collection: (name: string) => {
        if (name === 'billing_accounts') return { findOne: async () => ({ _id: 'ba-1', ownerType: 'user', ownerId: 'u-1', displayName: 'Me' }) };
        if (name === 'billing_orders') return { findOne: async () => null };
        if (name === 'billing_quotes') {
          return {
            findOne: async () => ({
              _id: 'q-tab2', billingAccountId: 'ba-1', kind: 'subscription_renewal', planVersion: 'v1',
              planCode: 'pro', billingCycle: 'monthly', sourcePeriodEnd: new Date('2026-12-01T00:00:00.000Z'),
              targetPeriodKey: 'pro:monthly:2026-12-01', subtotalVnd: 199_000, discountVnd: 0, taxVnd: 0, totalVnd: 199_000,
              walletAppliedVnd: 199_000, qrAmountVnd: 0, policyVersion: '2026-04-v1', expiresAt: new Date(now.getTime() + 600_000),
            }),
          };
        }
        if (name === 'subscriptions') {
          // Tab 1 already renewed currentPeriodEnd to 2027-01-01!
          return {
            findOne: async () => ({
              _id: 's1', billingAccountId: 'ba-1', planCode: 'pro', billingCycle: 'monthly', status: 'active',
              currentPeriodStart: new Date('2026-12-01T00:00:00.000Z'), currentPeriodEnd: new Date('2027-01-01T00:00:00.000Z'),
              autoRenew: true, version: 3, createdAt: now, updatedAt: now,
            }),
          };
        }
        throw new Error(`Unexpected collection ${name}`);
      },
    };
    const commerce = new CommerceService(
      mockDb as never,
      { get: (k: string) => (k === 'KSSO_BILLING_ENABLED' ? true : '') } as never,
      { lock: vi.fn().mockResolvedValue({ user: { _id: 'u-1' } }) } as never,
      { record: vi.fn() } as never,
      { getPublished: vi.fn().mockResolvedValue({ commercialContactReady: true }) } as never,
      {} as never,
      { createHold: createHoldSpy } as never,
      {} as never,
      {} as never,
    );
    await expect(
      commerce.createOrder({ user: { _id: 'u-1' } } as never, 'ba-1', {
        quoteId: 'q-tab2', idempotencyKey: 'idem-tab2', acceptedPolicyVersion: '2026-04-v1', confirmExpiringMauWindow: false,
      }),
    ).rejects.toMatchObject({ code: 'subscription_period_changed' });
    expect(createHoldSpy).not.toHaveBeenCalled();
  });

  it('blocks withdrawal paid & refund bank payout confirmation when backing movement has an open movement_data_conflict', async () => {
    const now = new Date('2026-11-25T10:00:00.000Z');
    const postJournal = vi.fn();

    // 1. reconcileWithdrawal MUST reject outbound movement with open movement_data_conflict before posting withdrawal_paid!
    const wdDb = {
      transaction: async <T,>(work: (s: unknown) => Promise<T>) => work({}),
      lockState: vi.fn().mockResolvedValue(now),
      collection: (name: string) => {
        if (name === 'withdrawal_requests') {
          return {
            findOne: async () => ({
              _id: 'wd-1', withdrawalCode: 'WD-1', billingAccountId: 'ba-1', amountVnd: 200_000, feeVnd: 0, netVnd: 200_000,
              status: 'reconciling', bankReference: 'FT-OUT-1', actualPaidVnd: 200_000, version: 4,
            }),
          };
        }
        if (name === 'bank_movements') {
          return {
            findOne: async () => ({
              _id: 'mv-out-1', provider: 'sepay', merchantId: 'm1', environment: 'production',
              bankAccountNormalized: '0123456789', direction: 'out', bankReference: 'FT-OUT-1',
              amountVnd: 200_000, allocationStatus: 'review_required',
            }),
          };
        }
        if (name === 'payment_review_cases') {
          return { findOne: async () => ({ _id: 'rev-c1', movementId: 'mv-out-1', reason: 'movement_data_conflict', status: 'open' }) };
        }
        throw new Error(`Unexpected collection ${name}`);
      },
    };
    const wdSvc = new WithdrawalsService(
      wdDb as never,
      { get: (k: string) => ({ KSSO_SEPAY_ENABLED: true, KSSO_SEPAY_MERCHANT_ID: 'm1', KSSO_SEPAY_ENV: 'production', KSSO_SEPAY_ACCOUNT_NUMBER: '0123456789' }[k] ?? '') } as never,
      {} as never,
      { lock: vi.fn().mockResolvedValue({ user: { _id: 'fin-2' } }) } as never,
      { record: vi.fn() } as never, {} as never, { postJournal } as never, { enqueue: vi.fn() } as never,
    );
    await expect(
      wdSvc.reconcileWithdrawal({} as never, 'wd-1', {
        expectedVersion: 4, outcome: 'paid', bankReference: 'FT-OUT-1', evidence: 'Statement checked',
      }),
    ).rejects.toMatchObject({ code: 'conflict_requires_audit' });
    expect(postJournal).not.toHaveBeenCalled();

    // 2. confirmBankRefundPayout MUST block when conflict opened after approval and NEVER overwrite review case to resolved_refunded!
    const reviewUpdateSpy = vi.fn();
    const refDb = {
      transaction: async <T,>(work: (s: unknown) => Promise<T>) => work({}),
      primaryTime: vi.fn().mockResolvedValue(now),
      lockState: vi.fn().mockResolvedValue(now),
      collection: (name: string) => {
        if (name === 'refund_cases') {
          return {
            findOne: async () => ({
              _id: 'rc-1', caseCode: 'RFD-1', billingAccountId: 'ba-1', kind: 'unallocated_payment',
              movementId: 'mv-in-1', paymentReviewCaseId: 'rev-c2', bankRefundVnd: 100_000,
              approvedBy: 'fin-1', status: 'approved', version: 2,
            }),
          };
        }
        if (name === 'bank_movements') {
          return { findOne: async () => ({ _id: 'mv-in-1', amountVnd: 100_000, reservedRefundAmountVnd: 100_000, refundedAmountVnd: 0 }) };
        }
        if (name === 'payment_review_cases') {
          return {
            findOne: async () => ({ _id: 'rev-c2', movementId: 'mv-in-1', reason: 'movement_data_conflict', status: 'open' }),
            updateOne: reviewUpdateSpy,
          };
        }
        throw new Error(`Unexpected collection ${name}`);
      },
    };
    const refSvc = new RefundsService(
      refDb as never,
      { lock: vi.fn().mockResolvedValue({ user: { _id: 'fin-2' } }) } as never,
      { record: vi.fn() } as never, {} as never, { postJournal } as never, {} as never, { enqueue: vi.fn() } as never,
    );
    await expect(
      refSvc.confirmBankRefundPayout({} as never, 'rc-1', {
        expectedVersion: 2, bankReference: 'FT-RFD-1', note: 'Transferred back',
      }),
    ).rejects.toMatchObject({ code: 'conflict_requires_audit' });
    expect(postJournal).not.toHaveBeenCalled();
    expect(reviewUpdateSpy).not.toHaveBeenCalled();
  });

  it('uses tx-safe notification upsert, advances SSE cursor after resync, and marks archived fallback settings HTTP Cache-Control: no-store', async () => {
    const now = new Date('2026-11-25T10:30:00.000Z');

    // 1. NotificationsService.enqueue uses updateOne($setOnInsert, upsert:true) instead of insertOne so duplicates never abort MongoDB tx!
    const updateOneSpy = vi.fn().mockResolvedValue({ matchedCount: 1, upsertedCount: 0 });
    const insertOneSpy = vi.fn();
    const notifSvc = new NotificationsService({
      primaryTime: vi.fn().mockResolvedValue(now),
      collection: () => ({ updateOne: updateOneSpy, insertOne: insertOneSpy }),
      observeCommit: vi.fn(),
    } as never);
    const evId = await notifSvc.enqueue(
      {
        eventId: 'dup-renewal-cap:sub-1:2026-11',
        type: 'billing.renewal_price_cap',
        category: 'billing',
        scope: 'personal',
        recipientUserIds: ['u-1'],
        title: { vi: 'Thay đổi giá', en: 'Price change' },
        body: { vi: 'Cần xác nhận', en: 'Action required' },
      },
      { inTransaction: () => true } as never,
    );
    expect(evId).toBe('dup-renewal-cap:sub-1:2026-11');
    expect(insertOneSpy).not.toHaveBeenCalled();
    expect(updateOneSpy).toHaveBeenCalledWith(
      { eventId: 'dup-renewal-cap:sub-1:2026-11' },
      expect.objectContaining({ $setOnInsert: expect.objectContaining({ eventId: 'dup-renewal-cap:sub-1:2026-11' }) }),
      expect.objectContaining({ upsert: true }),
    );

    // 2. SSE stream advances lastSequence after resyncRequired so subsequent 3s polls stop repeating resync!
    vi.useFakeTimers();
    try {
      const fetchCalls: number[] = [];
      const writes: string[] = [];
      let ended = false;
      const ctrl = new NotificationsController(
        {
          activeOrgIds: vi.fn().mockResolvedValue(new Set<string>()),
          subscribe: vi.fn(() => vi.fn()),
          unreadCount: vi.fn().mockResolvedValue({ unreadCount: 2, latestSequence: 42 }),
          fetchSinceSequence: vi.fn(async (_u: string, afterSeq: number) => {
            fetchCalls.push(afterSeq);
            if (afterSeq < 42) return { resyncRequired: true, events: [] };
            return { resyncRequired: false, events: [] };
          }),
        } as never,
        { require: vi.fn().mockResolvedValue({ user: { _id: 'u-1' } }) } as never,
      );
      const sseRes = {
        status: vi.fn(), setHeader: vi.fn(), flushHeaders: vi.fn(),
        write: vi.fn((c: string) => { writes.push(c); }),
        end: vi.fn(() => { ended = true; }),
        on: vi.fn(),
        get writableEnded() { return ended; },
      };
      let closeHandler: (() => void) | undefined;
      await ctrl.stream(
        { principal: { user: { _id: 'u-1' } }, on: vi.fn((ev: string, cb: () => void) => { if (ev === 'close') closeHandler = cb; }) } as never,
        sseRes as never,
        '5',
        {},
      );
      expect(writes.join('')).toContain('id: 42\nevent: resync\ndata: {"reason":"cursor_expired","latestSequence":42}');
      // Next 3s poll MUST query with updated sequence 42 and NOT emit a second resync!
      await vi.advanceTimersByTimeAsync(3100);
      expect(fetchCalls).toEqual([5, 42]);
      expect(writes.join('').match(/event: resync/g)?.length).toBe(1);
      closeHandler?.();
    } finally {
      vi.useRealTimers();
    }

    // 3. PublicGeneralSettingsController sets Cache-Control: no-store (and omits ETag) when serving archived double-publish fallback!
    const makeVer = (v: number, status: 'published' | 'archived', email: string) => ({
      _id: `v${v}`, version: v, status,
      support: { email, emailVerified: true, phoneE164: '+84901234567', phoneVerified: true, hours: { vi: 'a', en: 'b' }, timeZone: 'Asia/Ho_Chi_Minh' },
      business: { displayName: 'KWork', legalName: 'KWork Co', address: 'HCM', taxId: '0123' },
      publishedAt: now, createdAt: now, updatedAt: now, createdBy: 'a1', updatedBy: 'a1',
    });
    const stateFindOne = vi.fn()
      .mockResolvedValueOnce({ _id: 'singleton', publishedVersion: 2 })
      .mockResolvedValueOnce({ _id: 'singleton', publishedVersion: 3 });
    const verFindOne = vi.fn()
      .mockResolvedValueOnce(null)
      .mockResolvedValueOnce(null)
      .mockResolvedValueOnce(makeVer(3, 'archived', 'old-v3@kwork.io.vn'));
    const gsSvc = new GeneralSettingsService(
      {
        collection: (n: string) => (
          n === 'general_settings_state'
            ? { findOne: stateFindOne }
            : { findOne: verFindOne }
        ),
      } as never,
      {} as never, {} as never,
    );
    const publicCtrl = new PublicGeneralSettingsController(gsSvc);
    const headers: Record<string, string> = {};
    const statusSpy = vi.fn().mockReturnValue({ json: vi.fn(), end: vi.fn() });
    await publicCtrl.getPublicGeneral(undefined, {
      setHeader: (k: string, v: string) => { headers[k] = v; },
      removeHeader: (k: string) => { delete headers[k]; },
      status: statusSpy,
      end: vi.fn(),
    } as never);
    expect(headers['Cache-Control']).toBe('no-store');
    expect(headers.ETag).toBeUndefined();
  });

  it('downgrades active subscription past 3-day grace before wallet auto-renew and honors scheduled downgrade/cancel during early renewal', async () => {
    const now = new Date('2026-11-25T10:00:00.000Z');
    const expiredEnd = new Date('2026-11-20T00:00:00.000Z'); // 5 days ago -> grace expired while worker was down (status still 'active'!)

    // 1. Worker offline > 3 days: active sub past grace MUST downgrade to Free BEFORE creating wallet hold or calling settleOrderInTx!
    const createHoldSpy = vi.fn();
    const subUpdates: Array<{ filter: Record<string, unknown>; update: Record<string, unknown> }> = [];
    let dueSubBatch = 0;
    const workerDb = {
      primaryTime: vi.fn().mockResolvedValue(now),
      transaction: async <T,>(work: (s: unknown) => Promise<T>) => work({}),
      lockState: vi.fn().mockResolvedValue(now),
      collection: (name: string) => {
        if (name === 'billing_orders') return { find: () => ({ limit: () => ({ toArray: async () => [] }) }) };
        if (name === 'subscriptions') {
          return {
            find: () => ({
              sort: () => ({
                limit: () => ({
                  toArray: async () => {
                    dueSubBatch += 1;
                    if (dueSubBatch > 1) return [];
                    return [
                      {
                        _id: 'sub-stale-active', billingAccountId: 'ba-1', planCode: 'pro', billingCycle: 'monthly', planVersion: 'v1',
                        status: 'active', currentPeriodStart: new Date('2026-10-20T00:00:00.000Z'), currentPeriodEnd: expiredEnd,
                        anchorDayUtc: 20, autoRenewFromWallet: true, approvedRenewalPriceVnd: 199_000, version: 2, createdAt: now, updatedAt: now,
                      },
                      {
                        _id: 'sub-next-ok', billingAccountId: 'ba-2', planCode: 'pro', billingCycle: 'monthly', planVersion: 'v1',
                        status: 'active', currentPeriodStart: new Date('2026-10-20T00:00:00.000Z'), currentPeriodEnd: expiredEnd,
                        anchorDayUtc: 20, autoRenewFromWallet: true, approvedRenewalPriceVnd: 199_000, version: 2, createdAt: now, updatedAt: now,
                      },
                    ];
                  },
                }),
              }),
            }),
            findOne: async (q: { _id: string }) => ({
              _id: q._id, billingAccountId: q._id === 'sub-stale-active' ? 'ba-1' : 'ba-2',
              planCode: 'pro', billingCycle: 'monthly', planVersion: 'v1', status: 'active',
              currentPeriodStart: new Date('2026-10-20T00:00:00.000Z'), currentPeriodEnd: expiredEnd,
              anchorDayUtc: 20, autoRenewFromWallet: true, approvedRenewalPriceVnd: 199_000, version: 2, createdAt: now, updatedAt: now,
            }),
            updateOne: async (filter: Record<string, unknown>, update: Record<string, unknown>) => {
              subUpdates.push({ filter, update });
              return { modifiedCount: 1 };
            },
          };
        }
        if (name === 'billing_accounts') return { findOne: async (q: { _id: string }) => ({ _id: q._id, ownerType: 'user', ownerId: 'u-1', displayName: 'Acc' }) };
        if (name === 'usage_windows') return { deleteMany: async () => ({ deletedCount: 0 }) };
        throw new Error(`Unexpected collection ${name}`);
      },
    };
    const commerce = new CommerceService(
      workerDb as never, { get: () => '' } as never, {} as never, { record: vi.fn() } as never,
      {} as never, { getPublishedCatalog: vi.fn().mockResolvedValue(defaultCatalogSnapshot()) } as never,
      { createHold: createHoldSpy, getWallet: vi.fn().mockResolvedValue({ availableVnd: 500_000, frozen: false }) } as never,
      { enqueue: vi.fn() } as never, { enqueue: vi.fn() } as never,
    );
    const maint = await commerce.runLifecycleMaintenance();
    expect(maint.downgradedToFree).toBe(2);
    expect(maint.renewed).toBe(0);
    expect(createHoldSpy).not.toHaveBeenCalled();
    expect(subUpdates).toHaveLength(2);
    expect(subUpdates[0]?.update.$set).toMatchObject({ planCode: 'free', billingCycle: 'none' });

    // 2. Early renewal BEFORE currentPeriodEnd MUST honor scheduled downgrade (business -> pro) and scheduled cancel (-> free)!
    const futureEnd = new Date('2026-12-01T00:00:00.000Z');
    const scheduledDowngradeSub = {
      _id: 's-down', billingAccountId: 'ba-1', planCode: 'business' as const, billingCycle: 'monthly' as const, planVersion: 'v1',
      status: 'active' as const, currentPeriodStart: new Date('2026-11-01T00:00:00.000Z'), currentPeriodEnd: futureEnd, anchorDayUtc: 1,
      scheduledChange: { targetPlanCode: 'pro' as const, targetBillingCycle: 'monthly' as const, effectiveAt: futureEnd, reason: 'downgrade' as const, requestedBy: 'u-1', requestedAt: now },
      autoRenewFromWallet: false, version: 2, createdAt: now, updatedAt: now,
    };
    expect(() => assertSubscriptionOrderTransition('subscription_renewal', 'business', 'monthly', scheduledDowngradeSub, now)).toThrow(/scheduled plan/i);
    expect(() => assertSubscriptionOrderTransition('subscription_renewal', 'pro', 'monthly', scheduledDowngradeSub, now)).not.toThrow();

    const scheduledCancelBeforeEndSub = {
      ...scheduledDowngradeSub,
      scheduledChange: { targetPlanCode: 'free' as const, targetBillingCycle: 'none' as const, effectiveAt: futureEnd, reason: 'cancel' as const, requestedBy: 'u-1', requestedAt: now },
    };
    expect(() => assertSubscriptionOrderTransition('subscription_renewal', 'business', 'monthly', scheduledCancelBeforeEndSub, now)).toThrow(/cancellation/i);
  });

  it('releases outbound movement review_required on resolve_conflict so withdrawal can reconcile, and blocks QR order_refund payout when order movement has conflict', async () => {
    const now = new Date('2026-11-25T10:00:00.000Z');

    // 1. resolve_conflict on an unallocated outbound movement restores allocationStatus -> 'unallocated', then reconcileWithdrawal succeeds!
    const mvState: Record<string, unknown> = {
      _id: 'mv-out-9', provider: 'sepay', merchantId: 'm1', environment: 'production',
      bankAccountNormalized: '0123456789', direction: 'out', bankReference: 'FT-OUT-9',
      amountVnd: 200_000, allocationStatus: 'review_required',
    };
    const revState: Record<string, unknown> = {
      _id: 'rev-out-9', caseCode: 'REV-O9', movementId: 'mv-out-9', amountVnd: 200_000,
      reason: 'movement_data_conflict', status: 'open', pendingConflictDigest: 'dig-9',
    };
    const postJournal = vi.fn().mockResolvedValue({ created: true });
    const sharedDb = {
      transaction: async <T,>(work: (s: unknown) => Promise<T>) => work({}),
      primaryTime: vi.fn().mockResolvedValue(now),
      lockState: vi.fn().mockResolvedValue(now),
      collection: (name: string) => {
        if (name === 'payment_review_cases') {
          return {
            findOne: async (q: Record<string, unknown>) => {
              if (q._id === 'rev-out-9' && q.status === 'open') return revState.status === 'open' ? revState : null;
              if (q.movementId === 'mv-out-9' && q.status === 'open') return revState.status === 'open' ? revState : null;
              return null;
            },
            updateOne: async (_q: unknown, u: { $set?: Record<string, unknown> }) => {
              if (u.$set) Object.assign(revState, u.$set);
              return { modifiedCount: 1 };
            },
          };
        }
        if (name === 'bank_movements') {
          return {
            findOne: async () => mvState,
            updateOne: async (_q: unknown, u: { $set?: Record<string, unknown> }) => {
              if (u.$set) Object.assign(mvState, u.$set);
              return { modifiedCount: 1 };
            },
          };
        }
        if (name === 'withdrawal_requests') {
          return {
            findOne: async () => ({
              _id: 'wd-9', withdrawalCode: 'WD-9', billingAccountId: 'ba-1', amountVnd: 200_000, feeVnd: 0, netVnd: 200_000,
              status: 'reconciling', bankReference: 'FT-OUT-9', actualPaidVnd: 200_000, version: 4, timeline: [],
            }),
            findOneAndUpdate: async () => ({
              _id: 'wd-9', withdrawalCode: 'WD-9', billingAccountId: 'ba-1', amountVnd: 200_000, feeVnd: 0, netVnd: 200_000,
              status: 'paid', bankReference: 'FT-OUT-9', actualPaidVnd: 200_000, version: 5, timeline: [], createdAt: now, updatedAt: now,
            }),
          };
        }
        if (name === 'billing_accounts') return { findOne: async () => ({ _id: 'ba-1', ownerType: 'user', ownerId: 'u-1' }) };
        throw new Error(`Unexpected collection ${name}`);
      },
    };
    const sepay = new SepayService(
      sharedDb as never, { get: () => '' } as never, {} as never,
      { lock: vi.fn().mockResolvedValue({ user: { _id: 'fin-1' } }) } as never,
      { record: vi.fn() } as never, { postJournal } as never, {} as never, { enqueue: vi.fn() } as never,
    );
    const resolved = await sepay.resolveReviewCase({} as never, 'rev-out-9', { action: 'resolve_conflict', note: 'Verified bank transfer' });
    expect(resolved.status).toBe('resolved_conflict');
    expect(mvState.allocationStatus).toBe('unallocated');

    const wdSvc = new WithdrawalsService(
      sharedDb as never,
      { get: (k: string) => ({ KSSO_SEPAY_ENABLED: true, KSSO_SEPAY_MERCHANT_ID: 'm1', KSSO_SEPAY_ENV: 'production', KSSO_SEPAY_ACCOUNT_NUMBER: '0123456789' }[k] ?? '') } as never,
      {} as never,
      { lock: vi.fn().mockResolvedValue({ user: { _id: 'fin-2' } }) } as never,
      { record: vi.fn() } as never, {} as never, { postJournal } as never, { enqueue: vi.fn() } as never,
    );
    const reconciled = await wdSvc.reconcileWithdrawal({} as never, 'wd-9', {
      expectedVersion: 4, outcome: 'paid', bankReference: 'FT-OUT-9', evidence: 'Matched after conflict audit',
    });
    expect(reconciled.status).toBe('paid');
    expect(mvState.allocationStatus).toBe('allocated');
    expect(postJournal).toHaveBeenCalledWith(expect.objectContaining({ kind: 'withdrawal_paid', movementId: 'mv-out-9' }), expect.anything());

    // 2. QR-paid order_refund (orderId set, movementId NOT set) MUST inspect payment_intents.matchedMovementId via indexed orderId lookup and block on conflict!
    const refPostJournal = vi.fn();
    const lockedKeys: string[] = [];
    let matchedMovementId: string | undefined = 'mv-qr-ord-1';
    const legacyPayment = vi.fn().mockResolvedValue({ movementId: 'mv-qr-ord-1' });
    const qrRefDb = {
      transaction: async <T,>(work: (s: unknown) => Promise<T>) => work({}),
      primaryTime: vi.fn().mockResolvedValue(now),
      lockState: vi.fn(async (k: string) => { lockedKeys.push(k); return now; }),
      collection: (name: string) => {
        if (name === 'refund_cases') {
          return {
            findOne: async () => ({
              _id: 'rc-qr-order', caseCode: 'RFD-QR', billingAccountId: 'ba-1', kind: 'order_refund',
              orderId: 'ord-qr-1', bankRefundVnd: 199_000, approvedBy: 'fin-1', status: 'approved', version: 2,
            }),
          };
        }
        if (name === 'payment_intents') {
          return {
            findOne: async (q: Record<string, unknown>) => (q.orderId === 'ord-qr-1' ? { matchedMovementId } : null),
          };
        }
        if (name === 'ledger_journals') return { findOne: legacyPayment };
        if (name === 'payment_review_cases') {
          return {
            findOne: async (q: Record<string, unknown>) => {
              // Verify ONLY indexed fields (movementId / _id) are queried — NEVER unindexed orderId!
              const orClauses = (q.$or as Array<Record<string, unknown>> | undefined) ?? [];
              expect(orClauses.every((c) => 'movementId' in c || '_id' in c)).toBe(true);
              return { _id: 'rev-qr-c', movementId: 'mv-qr-ord-1', reason: 'movement_data_conflict', status: 'open' };
            },
          };
        }
        throw new Error(`Unexpected collection ${name}`);
      },
    };
    const refSvc = new RefundsService(
      qrRefDb as never,
      { lock: vi.fn().mockResolvedValue({ user: { _id: 'fin-2' } }) } as never,
      { record: vi.fn() } as never, {} as never, { postJournal: refPostJournal } as never, {} as never, { enqueue: vi.fn() } as never,
    );
    await expect(
      refSvc.confirmBankRefundPayout({} as never, 'rc-qr-order', {
        expectedVersion: 2, bankReference: 'FT-RFD-QR', note: 'Bank wire sent',
      }),
    ).rejects.toMatchObject({ code: 'conflict_requires_audit' });
    expect(lockedKeys).toContain('movement:mv-qr-ord-1');
    matchedMovementId = undefined;
    lockedKeys.length = 0;
    await expect(refSvc.confirmBankRefundPayout({} as never, 'rc-qr-order', {
      expectedVersion: 2, bankReference: 'FT-RFD-QR', note: 'Legacy manual allocation',
    })).rejects.toMatchObject({ code: 'conflict_requires_audit' });
    expect(legacyPayment).toHaveBeenCalledWith({
      sourceKey: { $in: ['order:ord-qr-1:qr', 'order:ord-qr-1:topup'] }, billingAccountId: 'ba-1',
    }, expect.anything());
    expect(lockedKeys).toContain('movement:mv-qr-ord-1');
    legacyPayment.mockResolvedValue(null);
    await expect(refSvc.confirmBankRefundPayout({} as never, 'rc-qr-order', {
      expectedVersion: 2, bankReference: 'FT-RFD-QR', note: 'Missing source movement',
    })).rejects.toMatchObject({ code: 'payment_movement_missing' });
    expect(refPostJournal).not.toHaveBeenCalled();
  });

  it('quarantines ambiguous SePay amounts/directions & invalid offset dates, checks MANUAL date drift before binding, avoids double SSE activeOrgIds, and omits Express ETag on fallback settings over real HTTP', async () => {
    const now = new Date('2026-11-25T10:30:00.000Z');

    // 1. Strict calendar validation for offset timestamps
    expect(parseSepayTransactionDateStrict('2026-02-31T10:00:00+07:00')).toBeNull();
    expect(parseSepayTransactionDateStrict('2026-11-25T10:00:00+07:00')?.toISOString()).toBe('2026-11-25T03:00:00.000Z');
    expect(parseSepayTransactionDateStrict('2026-11-25T03:00:00Z')?.toISOString()).toBe('2026-11-25T03:00:00.000Z');

    // 2. SePay v2 quarantines amount_in!=transferAmount, directionless transferAmount-only, and invalid offset date;
    //    AND checks date drift BEFORE overwriting MANUAL movement!
    const quarantined: Array<Record<string, unknown>> = [];
    const openedReviews: Array<Record<string, unknown>> = [];
    const manualMovement: Record<string, unknown> = {
      _id: 'mv-man-drift', provider: 'sepay', merchantId: 'm1', environment: 'production',
      bankAccountNormalized: 'MANUAL', bankReference: 'FT-DRIFT', missingBankReference: false,
      direction: 'in', amountVnd: 100_000, occurredAt: new Date('2026-11-20T00:00:00.000Z'), // 5 days drift!
      allocationStatus: 'allocated', allocatedWithdrawalId: 'wd-old',
    };
    const sepayDb = {
      lockState: vi.fn().mockResolvedValue(now),
      primaryTime: vi.fn().mockResolvedValue(now),
      transaction: async <T,>(work: (s: unknown) => Promise<T>) => work({}),
      collection: (name: string) => {
        if (name === 'billing_sync_checkpoints') return { findOne: async () => null, updateOne: async () => ({ modifiedCount: 1 }) };
        if (name === 'payment_provider_events') return { insertOne: async (d: Record<string, unknown>) => { quarantined.push(d); return { insertedId: d._id }; } };
        if (name === 'bank_movement_aliases') return { findOne: async () => null, insertOne: async () => ({}) };
        if (name === 'bank_movements') {
          return {
            findOne: async (q: Record<string, unknown>) => (q._id === manualMovement._id || (q.bankAccountNormalized === 'MANUAL' && q.bankReference === 'FT-DRIFT') ? manualMovement : null),
            updateOne: async (_q: unknown, u: { $set?: Record<string, unknown> }) => { if (u.$set) Object.assign(manualMovement, u.$set); return { modifiedCount: 1 }; },
          };
        }
        if (name === 'payment_review_cases') {
          return {
            findOne: async () => null,
            insertOne: async (d: Record<string, unknown>) => { openedReviews.push(d); return { insertedId: d._id }; },
          };
        }
        throw new Error(`Unexpected collection ${name}`);
      },
    };
    const sepay = new SepayService(
      sepayDb as never,
      {
        get: (k: string) => ({
          KSSO_SEPAY_ENABLED: true, KSSO_SEPAY_API_TOKEN: 'tok', KSSO_SEPAY_API_BASE_URL: 'https://userapi.sepay.vn/v2',
          KSSO_SEPAY_MERCHANT_ID: 'm1', KSSO_SEPAY_ENV: 'production', KSSO_SEPAY_PAYMENT_PREFIX: 'KSSO', KSSO_SEPAY_ACCOUNT_NUMBER: '0123456789',
        }[k] ?? ''),
      } as never,
      { seal: () => 'sealed' } as never, {} as never, { record: vi.fn() } as never,
      { postJournal: vi.fn() } as never, {} as never, { enqueue: vi.fn() } as never,
    );
    const syncRes = await sepay.syncTransactionsApi({
      fetcher: (async () =>
        new Response(
          JSON.stringify({
            data: [
              { id: 'amt-mismatch', amount_in: 5000, transferAmount: 7000, account_number: '0123456789', transaction_date: '2026-11-25 10:00:00', reference_number: 'FT-1' },
              { id: 'no-dir', transferAmount: 2000, account_number: '0123456789', transaction_date: '2026-11-25 10:00:00', reference_number: 'FT-2' },
              { id: 'bad-offset-date', amount_in: 5000, account_number: '0123456789', transaction_date: '2026-02-31T10:00:00+07:00', reference_number: 'FT-3' },
              { id: 'drift-manual', amount_in: 100_000, account_number: '0123456789', transaction_date: '2026-11-25 10:00:00', reference_number: 'FT-DRIFT' },
            ],
            meta: { pagination: { current_page: 1, total_pages: 1, has_more: false } },
          }),
          { status: 200 },
        )) as typeof fetch,
    });
    expect(syncRes.quarantined).toBe(3);
    expect(quarantined.map((q) => q.lastError)).toEqual(['invalid_api_row_amount', 'invalid_api_row_direction', 'invalid_api_row_date']);
    expect(sepayDb.lockState).toHaveBeenCalledWith('movement:mv-man-drift', expect.anything());
    expect(manualMovement.bankAccountNormalized).toBe('MANUAL'); // NOT silently overwritten when date drifted > 24h!
    expect(openedReviews[0]?.reason).toBe('movement_data_conflict');

    // 3. Notifications SSE passes preloaded allowedOrgIds so activeOrgIds is queried ONCE per poll (not twice!)
    const orgFindSpy = vi.fn().mockReturnValue({ toArray: async () => [{ orgId: 'org-1' }] });
    const notifService = new NotificationsService({
      collection: (name: string) => {
        if (name === 'org_memberships') return { find: orgFindSpy };
        if (name === 'notification_recipients') return { find: () => ({ sort: () => ({ limit: () => ({ toArray: async () => [] }) }) }) };
        throw new Error(`Unexpected collection ${name}`);
      },
    } as never);
    const active = await notifService.activeOrgIds('u-1');
    await notifService.fetchSinceSequence('u-1', 10, 50, active);
    expect(orgFindSpy).toHaveBeenCalledTimes(1);

    // 4. Real Express HTTP pipeline check: fallback (cacheable=false) MUST NOT emit an Express auto weak ETag and MUST NEVER return 304!
    const fallbackDto = {
      version: 3, status: 'published' as const, publishedAt: now.toISOString(), effectiveAt: null,
      commercialContactReady: true,
      support: { email: 'old-v3@kwork.io.vn', mailto: 'mailto:old-v3@kwork.io.vn', phoneE164: '+84901234567', phoneDisplay: '0901 234 567', tel: 'tel:+84901234567', hours: { vi: 'a', en: 'b' }, timeZone: 'Asia/Ho_Chi_Minh' },
      business: { displayName: 'KWork', legalName: 'KWork Co', address: 'HCM', taxId: '0123' },
      etag: '"gs-v3-fallback"',
    };
    const liveDto = { ...fallbackDto, version: 4, etag: '"gs-v4-live"' };
    const getPublishedForHttp = vi.fn()
      .mockResolvedValueOnce({ dto: fallbackDto, cacheable: false })
      .mockResolvedValueOnce({ dto: fallbackDto, cacheable: false })
      .mockResolvedValueOnce({ dto: liveDto, cacheable: true })
      .mockResolvedValueOnce({ dto: liveDto, cacheable: true });
    const publicCtrl = new PublicGeneralSettingsController({ getPublishedForHttp } as never);
    const app = express();
    app.get('/control-json', (_req, res) => { res.status(200).json(fallbackDto); });
    app.get('/api/v1/public/settings/general', (req, res) => {
      void publicCtrl.getPublicGeneral(req.header('if-none-match'), res);
    });
    const invokeExpress = (path: string, reqHeaders: Record<string, string> = {}) =>
      new Promise<{ status: number; headers: Record<string, string | string[] | undefined>; bodyText: string }>((resolve, reject) => {
        const chunks: Buffer[] = [];
        const sock = new Duplex({
          read() {},
          write(chunk, _enc, cb) { chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)); cb(); },
        });
        const req = new IncomingMessage(sock as never);
        req.method = 'GET';
        req.url = path;
        req.headers = { host: 'localhost', ...reqHeaders };
        const res = new ServerResponse(req);
        res.assignSocket(sock as never);
        res.on('finish', () => {
          const raw = Buffer.concat(chunks).toString('utf8');
          const sep = raw.indexOf('\r\n\r\n');
          resolve({
            status: res.statusCode,
            headers: Object.fromEntries(Object.entries(res.getHeaders()).map(([k, v]) => [k.toLowerCase(), Array.isArray(v) ? v.map(String) : v !== undefined ? String(v) : undefined])),
            bodyText: sep >= 0 ? raw.slice(sep + 4) : '',
          });
        });
        res.on('error', reject);
        app(req as never, res as never);
      });

    // Sanity check: default Express res.json() DOES auto-generate a weak ETag
    const control = await invokeExpress('/control-json');
    expect(control.headers.etag).toMatch(/^W\//);

    // Fallback (cacheable=false): NO ETag, Cache-Control: no-store, and NEVER 304 even with If-None-Match!
    const res1 = await invokeExpress('/api/v1/public/settings/general');
    expect(res1.status).toBe(200);
    expect(res1.headers['cache-control']).toBe('no-store');
    expect(res1.headers.etag).toBeUndefined();
    expect(JSON.parse(res1.bodyText).version).toBe(3);

    const res2 = await invokeExpress('/api/v1/public/settings/general', { 'if-none-match': String(control.headers.etag) });
    expect(res2.status).toBe(200);
    expect(res2.headers['cache-control']).toBe('no-store');
    expect(res2.headers.etag).toBeUndefined();
    expect(JSON.parse(res2.bodyText).support.email).toBe('old-v3@kwork.io.vn');

    // Cacheable (cacheable=true): emits ETag + max-age=300 and honors 304 on matching If-None-Match!
    const res3 = await invokeExpress('/api/v1/public/settings/general');
    expect(res3.status).toBe(200);
    expect(res3.headers.etag).toBe('"gs-v4-live"');
    expect(res3.headers['cache-control']).toBe('public, max-age=300, must-revalidate');
    const res4 = await invokeExpress('/api/v1/public/settings/general', { 'if-none-match': '"gs-v4-live"' });
    expect(res4.status).toBe(304);
  });

  it('preserves Business entitlements during early downgrade renewal via pendingRenewal, activates on effective date, and emits valid /account actionPath', async () => {
    const nov25 = new Date('2026-11-25T10:00:00.000Z');
    const dec01 = new Date('2026-12-01T00:00:00.000Z');
    const jan01 = new Date('2027-01-01T00:00:00.000Z');
    const subDoc: Record<string, unknown> = {
      _id: 'sub-biz-1', billingAccountId: 'ba-org', planCode: 'business', billingCycle: 'monthly', planVersion: 'v1',
      status: 'active', anchorDayUtc: 1, currentPeriodStart: new Date('2026-11-01T00:00:00.000Z'), currentPeriodEnd: dec01,
      scheduledChange: { targetPlanCode: 'pro', targetBillingCycle: 'monthly', effectiveAt: dec01, reason: 'downgrade', requestedBy: 'u-1', requestedAt: nov25 },
      autoRenewFromWallet: false, version: 2, createdAt: nov25, updatedAt: nov25,
    };
    const enqueuedNotifs: Array<Record<string, unknown>> = [];
    let currentTime = nov25;
    let dueSubBatch = 0;

    const mockDb = {
      primaryTime: vi.fn(async () => currentTime),
      transaction: async <T,>(work: (s: unknown) => Promise<T>) => work({}),
      lockState: vi.fn(async () => currentTime),
      collection: (name: string) => {
        if (name === 'billing_orders') {
          return {
            findOne: async () => ({
              _id: 'ord-early-pro', orderCode: 'ORD-20261125-PRO', billingAccountId: 'ba-org', kind: 'subscription_renewal',
              status: 'awaiting_payment', planCode: 'pro', billingCycle: 'monthly', planVersion: 'v1',
              sourcePeriodEnd: dec01, targetPeriodKey: 'pro:monthly:2026-12-01',
              subtotalVnd: 199_000, discountVnd: 0, taxVnd: 0, totalVnd: 199_000, walletAppliedVnd: 199_000, qrAmountVnd: 0,
              walletHoldId: 'hold-1', policyVersion: '2026-04-v1', settingsSnapshot: { supportEmail: 's@kwork.io.vn' },
              createdBy: 'u-1', version: 1, createdAt: nov25, updatedAt: nov25, expiresAt: dec01,
            }),
            findOneAndUpdate: async () => ({
              _id: 'ord-early-pro', orderCode: 'ORD-20261125-PRO', billingAccountId: 'ba-org', kind: 'subscription_renewal',
              status: 'paid', totalVnd: 199_000, policyVersion: '2026-04-v1', settingsSnapshot: { supportEmail: 's@kwork.io.vn' },
              createdBy: 'u-1', paidAt: nov25, receiptNumber: 'RCPT-1', version: 2,
            }),
            find: () => ({ limit: () => ({ toArray: async () => [] }) }),
          };
        }
        if (name === 'billing_accounts') return { findOne: async () => ({ _id: 'ba-org', ownerType: 'user', ownerId: 'u-1', displayName: 'Biz Org', legacyFloors: {} }) };
        if (name === 'subscriptions') {
          return {
            findOne: async () => subDoc,
            find: () => ({
              sort: () => ({
                limit: () => ({
                  toArray: async () => {
                    dueSubBatch += 1;
                    return dueSubBatch === 1 ? [subDoc] : [];
                  },
                }),
              }),
            }),
            updateOne: async (_q: unknown, u: { $set?: Record<string, unknown>; $unset?: Record<string, unknown> }) => {
              if (u.$set) Object.assign(subDoc, u.$set);
              if (u.$unset) {
                for (const k of Object.keys(u.$unset)) delete subDoc[k];
              }
              return { modifiedCount: 1 };
            },
          };
        }
        if (name === 'users') return { findOne: async () => ({ _id: 'u-1', email: 'u1@example.com' }) };
        if (name === 'plan_catalog_versions') return { findOne: async () => null };
        if (name === 'addon_grants' || name === 'quota_reservations') return { find: () => ({ toArray: async () => [] }) };
        if (name === 'org_memberships' || name === 'org_invitations' || name === 'client_policies') return { countDocuments: async () => 0 };
        if (name === 'usage_windows') return { deleteMany: async () => ({ deletedCount: 0 }) };
        throw new Error(`Unexpected collection ${name}`);
      },
    };

    const quotaSvc = new QuotaService(mockDb as never, { get: () => 'enforce' } as never, { record: vi.fn() } as never, { enqueue: vi.fn() } as never, {} as never);
    const commerce = new CommerceService(
      mockDb as never, { get: () => '' } as never, {} as never, { record: vi.fn() } as never,
      {} as never, quotaSvc,
      { captureHold: vi.fn().mockResolvedValue(undefined), postJournal: vi.fn().mockResolvedValue({ created: true }) } as never,
      { enqueue: vi.fn(async (ev: Record<string, unknown>) => { enqueuedNotifs.push(ev); return 'ev'; }) } as never,
      { enqueue: vi.fn().mockResolvedValue('m') } as never,
    );

    // 1. Pay early on Nov 25 -> MUST keep planCode='business' and store pendingRenewal for Dec 1!
    await commerce.settleOrderInTx({
      order: { _id: 'ord-early-pro', billingAccountId: 'ba-org' } as never,
      actor: 'u-1',
      session: {} as never,
    });
    expect(subDoc.planCode).toBe('business');
    expect(subDoc.currentPeriodEnd).toEqual(dec01);
    expect(subDoc.scheduledChange).toBeUndefined();
    expect(subDoc.pendingRenewal).toMatchObject({ planCode: 'pro', billingCycle: 'monthly', periodStart: dec01, periodEnd: jan01 });
    expect(enqueuedNotifs[0]?.actionPath).toBe('/account/billing?account=ba-org&order=ord-early-pro');

    expect(subscriptionAt(subDoc as never, jan01)).toMatchObject({
      planCode: 'pro', status: 'past_due', gracePeriodEnd: new Date('2027-01-04T00:00:00Z'),
    });
    expect(subscriptionAt(subDoc as never, new Date('2027-01-04T00:00:00Z'))).toMatchObject({
      planCode: 'free', currentPeriodEnd: null, autoRenewFromWallet: false,
    });
    const activated = subscriptionAt(subDoc as never, dec01);
    expect(activated.pendingRenewal).toBeUndefined();
    expect(subscriptionAt(activated, jan01)).toMatchObject({
      planCode: 'pro', status: 'past_due', gracePeriodEnd: new Date('2027-01-04T00:00:00Z'),
    });
    const graceDeadline = new Date('2027-01-04T00:00:00Z');
    const afterGrace = subscriptionAt(activated, graceDeadline);
    expect(afterGrace).toMatchObject({
      planCode: 'free', status: 'active', currentPeriodStart: graceDeadline, currentPeriodEnd: null,
      autoRenewFromWallet: false,
    });
    expect(subscriptionAt(afterGrace, graceDeadline)).toBe(afterGrace);
    expect(activated.planCode).toBe('pro');

    // 2. On Nov 26 (still inside paid Business period), QuotaService grants full Business capacity (NOT Pro)!
    const nov26Status = await quotaSvc.getBucketStatus(
      { _id: 'ba-org', ownerType: 'user', ownerId: 'u-1', displayName: 'Biz Org', legacyFloors: {}, version: 1, createdAt: nov25, updatedAt: nov25 },
      subDoc as never,
      'oidc.clients',
      new Date('2026-11-26T00:00:00.000Z'),
    );
    const bizPlan = defaultCatalogSnapshot().plans.find((p) => p.code === 'business')!;
    const proPlan = defaultCatalogSnapshot().plans.find((p) => p.code === 'pro')!;
    expect(nov26Status.planBase).toBe(bizPlan.quotas['oidc.clients']);

    // Duplicate early renewal before Dec 1 MUST be rejected!
    expect(() => assertSubscriptionOrderTransition('subscription_renewal', 'pro', 'monthly', subDoc as never, new Date('2026-11-26T00:00:00.000Z'))).toThrow(/already been paid/i);

    // 3. At Dec 01, QuotaService immediately reflects Pro AND runLifecycleMaintenance promotes pendingRenewal to active Pro!
    currentTime = dec01;
    const dec01Status = await quotaSvc.getBucketStatus(
      { _id: 'ba-org', ownerType: 'user', ownerId: 'u-1', displayName: 'Biz Org', legacyFloors: {}, version: 1, createdAt: nov25, updatedAt: nov25 },
      subDoc as never,
      'oidc.clients',
      dec01,
    );
    expect(dec01Status.planBase).toBe(proPlan.quotas['oidc.clients']);

    // A cancellation requested after prepayment applies at the end of the prepaid period.
    subDoc.scheduledChange = { effectiveAt: jan01, requestedAt: nov25, targetPlanCode: 'free', targetBillingCycle: 'none' };
    const view = await commerce.getSubscriptionView('u-1', 'ba-org');
    expect(view.subscription).toMatchObject({
      planCode: 'pro', currentPeriodStart: dec01.toISOString(), currentPeriodEnd: jan01.toISOString(), pendingRenewal: null,
    });
    expect(subDoc.planCode).toBe('business');
    const maint = await commerce.runLifecycleMaintenance();
    expect(maint.renewed).toBe(1);
    expect(subDoc.planCode).toBe('pro');
    expect(subDoc.currentPeriodStart).toEqual(dec01);
    expect(subDoc.currentPeriodEnd).toEqual(jan01);
    expect(subDoc.scheduledChange).toMatchObject({ effectiveAt: jan01 });
    expect(subDoc.pendingRenewal).toBeUndefined();
  });

  it('serializes movement_data_conflict under movement:<id> lock, ACKs webhooks asynchronously without blocking, quarantines invalid webhook dates & conflicting transfer_type/transferType, keeps 100%-reserved refund_pending, restricts dismiss_duplicate, and matches payment_intent on allocate_to_order', async () => {
    const now = new Date('2026-11-25T10:30:00.000Z');

    // 1. ingestBankTransactionInTx acquires `movement:<id>` lock before checking/opening movement_data_conflict!
    const lockedKeys: string[] = [];
    const conflictDb = {
      primaryTime: vi.fn().mockResolvedValue(now),
      lockState: vi.fn(async (k: string) => { lockedKeys.push(k); return now; }),
      collection: (name: string) => {
        if (name === 'bank_movement_aliases') return { findOne: async () => null };
        if (name === 'bank_movements') {
          return {
            findOne: async () => ({
              _id: 'mv-lock-1', provider: 'sepay', merchantId: 'm1', environment: 'production',
              bankAccountNormalized: '0123456789', bankReference: 'FT-LK', missingBankReference: false,
              direction: 'in', amountVnd: 199_000, occurredAt: new Date('2026-11-25T03:00:00.000Z'),
              allocationStatus: 'allocated', allocatedOrderId: 'ord-1',
            }),
            updateOne: async () => ({ modifiedCount: 0 }),
          };
        }
        if (name === 'payment_review_cases') return { findOne: async () => null, insertOne: async () => ({}) };
        throw new Error(`Unexpected collection ${name}`);
      },
    };
    const sepayLock = new SepayService(
      conflictDb as never, { get: () => 'KSSO' } as never, {} as never, {} as never,
      { record: vi.fn() } as never, { postJournal: vi.fn() } as never, {} as never, { enqueue: vi.fn() } as never,
    );
    const conflictRes = await sepayLock.ingestBankTransactionInTx({
      merchantId: 'm1', environment: 'production', sourceKind: 'api_v2_uuid', externalId: 'uuid-lk',
      payload: {
        id: 'uuid-lk', gateway: 'MB', transactionDate: '2026-11-25 10:00:00',
        accountNumber: '0123456789', content: 'diff', transferType: 'in', transferAmount: 205_000, referenceCode: 'FT-LK',
      },
      session: {} as never,
    });
    expect(conflictRes.status).toBe('needs_review');
    expect(lockedKeys).toContain('movement:mv-lock-1');

    // Invalid transactionDate passed directly to ingestBankTransactionInTx MUST throw 422 (never fall back to now)!
    await expect(
      sepayLock.ingestBankTransactionInTx({
        merchantId: 'm1', environment: 'production', sourceKind: 'webhook_numeric_id', externalId: 'wh-bad-dt',
        payload: {
          id: 'wh-bad-dt', gateway: 'MB', transactionDate: '2026-02-31 10:00:00',
          accountNumber: '0123456789', content: 'bad date', transferType: 'in', transferAmount: 50_000, referenceCode: 'FT-BD',
        },
        session: {} as never,
      }),
    ).rejects.toMatchObject({ code: 'invalid_transaction_date' });

    // 2. handleWebhook acknowledges the durable insert and leaves processing to the worker,
    //    AND quarantines invalid webhook transactionDate instead of substituting `now`!
    const storedEvents: Array<Record<string, unknown>> = [];
    const whDb = {
      primaryTime: vi.fn().mockResolvedValue(now),
      transaction: async <T,>(work: (session: unknown) => Promise<T>) => work({}),
      collection: (name: string) => {
        if (name === 'payment_intents') return {
          findOne: async () => ({ orderId: 'ord-777', accountNumber: '0123456789' }),
        };
        if (name === 'billing_orders') return { updateOne: vi.fn().mockResolvedValue({ modifiedCount: 1 }) };
        if (name === 'payment_provider_events') {
          return {
            findOne: async ({ externalEventId }: { externalEventId: string }) => storedEvents.find(event => event.externalEventId === externalEventId),
            insertOne: async (doc: Record<string, unknown>) => {
              if (storedEvents.some(event => event.externalEventId === doc.externalEventId)) throw Object.assign(new Error('Duplicate event'), { code: 11000 });
              storedEvents.push(doc);
              return { insertedId: doc._id };
            },
            updateOne: async () => ({ modifiedCount: 1 }),
          };
        }
        throw new Error(`Unexpected collection ${name}`);
      },
    };
    const whSettings = {
      get: (k: string) => ({
        KSSO_SEPAY_PAYMENT_PREFIX: 'KSSO', KSSO_SEPAY_ENABLED: true, KSSO_SEPAY_WEBHOOK_SECRET: 'sec-1', KSSO_SEPAY_MERCHANT_ID: 'm1', KSSO_SEPAY_ENV: 'production',
      }[k] ?? ''),
    };
    const sepayWh = new SepayService(
      whDb as never, whSettings as never, { seal: () => 'sealed' } as never, {} as never,
      { record: vi.fn() } as never, { postJournal: vi.fn() } as never, {} as never, { enqueue: vi.fn() } as never,
    );
    const validBody = {
      id: 777, gateway: 'MB', transactionDate: '2026-11-25 10:00:00', accountNumber: '0123456789',
      content: 'KSSOABC123', transferType: 'in', transferAmount: 100_000, referenceCode: 'FT-777',
    };
    const ack = await sepayWh.handleWebhook({
      rawBody: Buffer.from(JSON.stringify(validBody)),
      parsedBody: validBody,
      authorizationHeader: 'Apikey sec-1',
    });
    expect(ack.success).toBe(true);
    expect(ack.duplicate).toBe(false);
    expect(storedEvents[0]?.status).toBe('received');
    expect(storedEvents[0]?.protectedOrderId).toBe('ord-777');

    const badDateBody = { ...validBody, id: 778, transactionDate: '2026-02-31 10:00:00' };
    const badAck = await sepayWh.handleWebhook({
      rawBody: Buffer.from(JSON.stringify(badDateBody)),
      parsedBody: badDateBody,
      authorizationHeader: 'Apikey sec-1',
    });
    expect(badAck.success).toBe(true);
    expect(storedEvents[1]?.status).toBe('quarantined');
    expect(storedEvents[1]?.lastError).toBe('invalid_webhook_date');


    const correctedBody = { ...validBody, id: 778 };
    const resend = () => sepayWh.handleWebhook({
      rawBody: Buffer.from(JSON.stringify(correctedBody)), parsedBody: correctedBody, authorizationHeader: 'Apikey sec-1',
    });
    const correction = await resend();
    expect(correction.duplicate).toBe(false);
    expect(storedEvents[2]).toMatchObject({ originalEventId: badAck.eventId, status: 'quarantined', lastError: 'webhook_payload_conflict' });
    expect(await resend()).toEqual({ success: true, duplicate: true, eventId: correction.eventId });
    expect(storedEvents).toHaveLength(3);

    // 3. Contradictory transfer_type vs transferType quarantined in syncTransactionsApi
    const apiQuarantined: Array<Record<string, unknown>> = [];
    const apiDb = {
      primaryTime: vi.fn().mockResolvedValue(now),
      collection: (name: string) => {
        if (name === 'billing_sync_checkpoints') return { findOne: async () => null, updateOne: async () => ({ modifiedCount: 1 }) };
        if (name === 'payment_provider_events') return { insertOne: async (d: Record<string, unknown>) => { apiQuarantined.push(d); return { insertedId: d._id }; } };
        throw new Error(`Unexpected collection ${name}`);
      },
    };
    const sepayApi = new SepayService(
      apiDb as never,
      { get: (k: string) => ({ KSSO_SEPAY_ENABLED: true, KSSO_SEPAY_API_TOKEN: 'tok', KSSO_SEPAY_API_BASE_URL: 'https://userapi.sepay.vn/v2', KSSO_SEPAY_MERCHANT_ID: 'm1', KSSO_SEPAY_ENV: 'production' }[k] ?? '') } as never,
      { seal: () => 'sealed' } as never, {} as never, { record: vi.fn() } as never, {} as never, {} as never, {} as never,
    );
    const dirConflictSync = await sepayApi.syncTransactionsApi({
      fetcher: (async () =>
        new Response(
          JSON.stringify({
            data: [{ id: 'dual-dir', transfer_type: 'in', transferType: 'out', transferAmount: 5000, account_number: '0123456789', transaction_date: '2026-11-25 10:00:00' }],
            meta: { pagination: { current_page: 1, total_pages: 1, has_more: false } },
          }),
          { status: 200 },
        )) as typeof fetch,
    });
    expect(dirConflictSync.quarantined).toBe(1);
    expect(apiQuarantined[0]?.lastError).toBe('invalid_api_row_direction');

    // 4. resolve_conflict keeps refund_pending when reservedRefundAmountVnd === amountVnd (100% reserved, 0 refunded);
    //    dismiss_duplicate rejects outbound movement; allocate_to_order marks payment_intents matched!
    const intentUpdates: Array<Record<string, unknown>> = [];
    let activeCaseMock: Record<string, unknown> = {
      _id: 'rev-100res', caseCode: 'REV-100', movementId: 'mv-100', amountVnd: 100_000,
      reason: 'movement_data_conflict', previousReason: 'underpaid', previousStatus: 'refund_pending', status: 'open',
    };
    let activeMvMock: Record<string, unknown> = {
      _id: 'mv-100', direction: 'in', amountVnd: 100_000, reservedRefundAmountVnd: 100_000, refundedAmountVnd: 0,
      allocationStatus: 'refund_pending', receiptBooked: true,
    };
    const revDb = {
      transaction: async <T,>(work: (s: unknown) => Promise<T>) => work({}),
      primaryTime: vi.fn().mockResolvedValue(now),
      lockState: vi.fn().mockResolvedValue(now),
      collection: (name: string) => {
        if (name === 'payment_review_cases') return { findOne: async () => activeCaseMock, updateOne: async () => ({ modifiedCount: 1 }) };
        if (name === 'bank_movements') return { findOne: async () => activeMvMock, updateOne: async () => ({ modifiedCount: 1 }) };
        if (name === 'billing_orders') return { findOne: async () => ({ _id: 'ord-man', status: 'awaiting_payment', qrAmountVnd: 100_000, paymentIntentId: 'pi-man-1' }) };
        if (name === 'payment_intents') return { updateOne: async (q: unknown, u: Record<string, unknown>) => { intentUpdates.push({ q, u }); return { modifiedCount: 1 }; } };
        throw new Error(`Unexpected collection ${name}`);
      },
    };
    const sepayRev = new SepayService(
      revDb as never, { get: () => '' } as never, {} as never,
      { lock: vi.fn().mockResolvedValue({ user: { _id: 'fin-1' } }) } as never,
      { record: vi.fn() } as never, { postJournal: vi.fn() } as never,
      { settleOrderInTx: vi.fn().mockResolvedValue({}) } as never, { enqueue: vi.fn() } as never,
    );

    const res100 = await sepayRev.resolveReviewCase({} as never, 'rev-100res', { action: 'resolve_conflict', note: 'Verified' });
    expect(res100.status).toBe('refund_pending');
    expect(res100.reason).toBe('underpaid');

    // Outbound movement MUST be rejected by dismiss_duplicate!
    activeCaseMock = { _id: 'rev-out', caseCode: 'REV-O', movementId: 'mv-out', amountVnd: 100_000, reason: 'movement_data_conflict', status: 'open' };
    activeMvMock = { _id: 'mv-out', direction: 'out', missingBankReference: false, receiptBooked: false, allocationStatus: 'review_required', amountVnd: 100_000 };
    await expect(
      sepayRev.resolveReviewCase({} as never, 'rev-out', { action: 'dismiss_duplicate', note: 'Try dismiss outbound' }),
    ).rejects.toMatchObject({ code: 'invalid_state' });

    // allocate_to_order MUST mark payment_intents as matched with matchedMovementId!
    activeCaseMock = { _id: 'rev-alloc', caseCode: 'REV-A', movementId: 'mv-in-alloc', orderId: 'ord-man', amountVnd: 100_000, reason: 'late_payment', status: 'open' };
    activeMvMock = { _id: 'mv-in-alloc', direction: 'in', receiptBooked: true, allocationStatus: 'review_required', amountVnd: 100_000 };
    const allocRes = await sepayRev.resolveReviewCase({} as never, 'rev-alloc', { action: 'allocate_to_order', orderId: 'ord-man', note: 'Approve late QR payment' });
    expect(allocRes.status).toBe('resolved_allocated');
    expect(intentUpdates[0]?.u).toMatchObject({ $set: { status: 'matched', matchedMovementId: 'mv-in-alloc' } });
  });

});
