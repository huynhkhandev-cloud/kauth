import { Body, Controller, Delete, Get, Headers, HttpCode, Param, Patch, Post, Put, Query, Req, Res } from '@nestjs/common';
import { randomUUID } from 'node:crypto';
import { ApiOkResponse, ApiTags } from '@nestjs/swagger';
import type { Request, Response } from 'express';
import { z } from 'zod';
import { Access, Public, type AuthenticatedRequest } from '../authorization/access.guard.js';
import { ApiInput, ApiPagination, emptyBody } from '../common/api-input.js';
import { ApiError } from '../common/errors.js';
import { idSchema, paginationSchema, SchemaPipe } from '../common/validation.js';
import { financePageSchema, type FinancePageQuery } from './finance-page.js';
import { SessionsService } from '../portal/sessions.service.js';
import {
  CommerceService,
  createCouponInputSchema,
  createOrderInputSchema,
  createQuoteInputSchema,
  renewalPreferenceInputSchema,
  saveBannerInputSchema,
  scheduleChangeInputSchema,
} from './commerce.service.js';
import { LedgerService } from './ledger.service.js';
import { QuotaService } from './quota.service.js';
import {
  approveRefundInputSchema,
  confirmRefundPayoutInputSchema,
  createRefundInputSchema,
  RefundsService,
  rejectRefundInputSchema,
} from './refunds.service.js';
import { resolveReviewCaseInputSchema, SepayService } from './sepay.service.js';
import {
  createWithdrawalInputSchema,
  payoutReturnInputSchema,
  reconcileWithdrawalInputSchema,
  registerBankAccountInputSchema,
  rejectWithdrawalInputSchema,
  submitTransferReferenceInputSchema,
  verifyBankAccountInputSchema,
  WITHDRAWAL_POLICY_V1,
  WithdrawalsService,
  withdrawalVersionInputSchema,
} from './withdrawals.service.js';

const accountHistoryPage = financePageSchema.pick({ id: true, cursor: true, limit: true });
const reviewPages = financePageSchema.extend({
  status: z.enum(['open', 'refund_pending', 'resolved_allocated', 'resolved_wallet_credited', 'resolved_refunded', 'resolved_conflict', 'resolved_dismissed']).optional(),
});
const refundPages = financePageSchema.extend({
  status: z.enum(['submitted', 'verifying', 'approved', 'rejected', 'preparing_payout', 'refunded', 'needs_reconciliation']).optional(),
});
const withdrawalPages = financePageSchema.extend({
  status: z.enum(['submitted', 'under_review', 'cancelled', 'rejected', 'approved', 'transferring', 'reconciling', 'paid', 'failed', 'payout_returned']).optional(),
});

const quotaMeter = z.enum(['oidc.clients', 'personal.workspaces', 'identity.mau', 'org.members', 'enterprise.sso_connections', 'directory.scim_sources']);

const publicBannersQuerySchema = z.object({
  placement: z.enum(['home', 'pricing', 'dashboard']).optional(),
  locale: z.enum(['vi', 'en']).default('vi'),
  planCode: z.enum(['free', 'pro', 'business', 'enterprise']).optional(),
}).strict();

const dismissBannerInputSchema = z.object({
  version: z.number().int().positive(),
}).strict();

/* ============ PUBLIC PLANS & BANNERS (DOCS 20 & 21) ============ */
@ApiTags('Public pricing & banners')
@Public()
@Controller('api/v1/public')
export class PublicCommerceController {
  constructor(
    private readonly commerce: CommerceService,
    private readonly sessions: SessionsService,
  ) {}

  @Get('plans')
  @ApiOkResponse({ description: 'Published VND plan catalog, quota limits, and quota add-ons.' })
  async plans(@Res() res: Response) {
    const data = await this.commerce.getPublicPlans();
    res.setHeader('Cache-Control', 'public, max-age=300, must-revalidate');
    res.status(200).json(data);
  }

  @Get('banners')
  @ApiOkResponse({ description: 'Published active promotional banners filtered by placement, locale, user dismissals, frequency cap, and coupon availability.' })
  async banners(
    @Req() req: Request,
    @Query(new SchemaPipe(publicBannersQuerySchema)) query: z.infer<typeof publicBannersQuerySchema>,
    @Res() res: Response,
  ) {
    // Identify authenticated user (or browser visitor cookie) so banner dismissals & daily frequency caps are respected (docs/21)
    let actorKey: string | undefined;
    let signedIn = false;
    try {
      const principal = await this.sessions.require(req, false, { touch: false });
      signedIn = true;
      actorKey = principal.user._id;
    } catch (error) {
      if (!(error instanceof ApiError) || ![401,403].includes(error.getStatus())) throw error;
      const cookieHeader = req.headers.cookie ?? '';
      const match = /(?:^|;\s*)k_sso_visitor=([A-Za-z0-9_-]{8,64})/.exec(cookieHeader);
      const visitor = match?.[1] ?? randomUUID();
      actorKey = 'visitor:' + visitor;
      if (!match) res.cookie('k_sso_visitor', visitor, { httpOnly: true, sameSite: 'lax', secure: req.secure, path: '/api/v1/public/banners' });
    }
    const planCode = signedIn && actorKey ? await this.commerce.personalBannerPlan(actorKey) : 'free';
    const data = await this.commerce.getPublicBanners({ ...query, planCode, actorKey });
    res.setHeader('Cache-Control', 'private, no-store');
    res.status(200).json({ ...data, signedIn, viewerId: signedIn ? actorKey : null });
  }
}

/* ============ SEPAY WEBHOOK INTAKE (DOCS 21) ============ */
@ApiTags('SePay Webhook')
@Public()
@Controller('api/v1/payments/sepay')
export class SepayWebhookController {
  constructor(private readonly sepay: SepayService) {}

  @Post('webhook')
  @HttpCode(201)
  async webhook(
    @Req() req: Request & { rawBody?: Buffer },
    @Headers('authorization') authorization: string | undefined,
    @Headers('x-sepay-signature') signature: string | undefined,
    @Headers('x-sepay-timestamp') timestamp: string | undefined,
    @Body() body: unknown,
  ) {
    const rawBody = req.rawBody ?? Buffer.from(JSON.stringify(body ?? {}), 'utf8');
    return this.sepay.handleWebhook({
      rawBody,
      parsedBody: body,
      authorizationHeader: authorization,
      signatureHeader: signature,
      timestampHeader: timestamp,
    });
  }
}

/* ============ USER / ORG BILLING ACCOUNTS, WALLET, ORDERS, REFUNDS & WITHDRAWALS ============ */
@ApiTags('Billing, Wallet & Withdrawals')
@Access()
@Controller('api/v1')
export class BillingAccountController {
  constructor(
    private readonly commerce: CommerceService,
    private readonly quotas: QuotaService,
    private readonly ledger: LedgerService,
    private readonly refunds: RefundsService,
    private readonly withdrawals: WithdrawalsService,
  ) {}

  @Get('me/billing/accounts')
  listMyAccounts(@Req() req: AuthenticatedRequest) {
    return this.commerce.listAccessibleBillingAccounts(req.principal.user._id, req.principal.user.name || req.principal.user.email);
  }

  @Post('me/banners/:id/dismiss')
  @HttpCode(200)
  @ApiInput(dismissBannerInputSchema)
  dismissBanner(
    @Req() req: AuthenticatedRequest,
    @Param('id', new SchemaPipe(idSchema)) id: string,
    @Body(new SchemaPipe(dismissBannerInputSchema)) body: z.infer<typeof dismissBannerInputSchema>,
  ) {
    return this.commerce.dismissBanner(req.principal.user._id, id, body.version);
  }

  @Get('billing/accounts/:id/subscription')
  @Access({ passive: true })
  subscription(@Req() req: AuthenticatedRequest, @Param('id', new SchemaPipe(idSchema)) id: string) {
    return this.commerce.getSubscriptionView(req.principal.user._id, id);
  }

  @Patch('billing/accounts/:id/subscription/renewal-preference')
  @ApiInput(renewalPreferenceInputSchema)
  renewalPreference(
    @Req() req: AuthenticatedRequest,
    @Param('id', new SchemaPipe(idSchema)) id: string,
    @Body(new SchemaPipe(renewalPreferenceInputSchema)) body: z.infer<typeof renewalPreferenceInputSchema>,
  ) {
    return this.commerce.updateRenewalPreference(req.principal, id, body);
  }

  @Post('billing/accounts/:id/subscription/schedule-change')
  @HttpCode(200)
  @ApiInput(scheduleChangeInputSchema)
  scheduleChange(
    @Req() req: AuthenticatedRequest,
    @Param('id', new SchemaPipe(idSchema)) id: string,
    @Body(new SchemaPipe(scheduleChangeInputSchema)) body: z.infer<typeof scheduleChangeInputSchema>,
  ) {
    return this.commerce.schedulePlanChange(req.principal, id, body);
  }

  @Get('billing/accounts/:id/review-cases/:caseId')
  @Access({ passive: true })
  paymentReview(
    @Req() req: AuthenticatedRequest,
    @Param('id', new SchemaPipe(idSchema)) id: string,
    @Param('caseId', new SchemaPipe(idSchema)) caseId: string,
  ) {
    return this.commerce.getPaymentReview(req.principal.user._id, id, caseId);
  }

  @Get('billing/accounts/:id/usage')
  @Access({ passive: true })
  async usage(@Req() req: AuthenticatedRequest, @Param('id', new SchemaPipe(idSchema)) id: string) {
    await this.commerce.authorizeBillingAccount(id, req.principal.user._id, 'read');
    return this.quotas.getAllBucketStatuses(id);
  }

  @Get('billing/accounts/:id/usage/:bucket/offers')
  @Access({ passive: true })
  quotaOffers(
    @Req() req: AuthenticatedRequest,
    @Param('id', new SchemaPipe(idSchema)) id: string,
    @Param('bucket', new SchemaPipe(quotaMeter)) bucket: z.infer<typeof quotaMeter>,
  ) {
    return this.commerce.quotaOffers(id, req.principal.user._id, bucket);
  }

  @Get('billing/accounts/:id/wallet')
  @Access({ passive: true })
  wallet(@Req() req: AuthenticatedRequest, @Param('id', new SchemaPipe(idSchema)) id: string) {
    return this.commerce.getWalletView(req.principal.user._id, id);
  }

  @Get('billing/accounts/:id/wallet/entries')
  @Access({ passive: true })
  @ApiPagination()
  async walletEntries(
    @Req() req: AuthenticatedRequest,
    @Param('id', new SchemaPipe(idSchema)) id: string,
    @Query(new SchemaPipe(paginationSchema)) query: z.infer<typeof paginationSchema>,
  ) {
    await this.commerce.authorizeBillingAccount(id, req.principal.user._id, 'read');
    return this.ledger.listEntries(id, query.limit, query.cursor);
  }

  @Post('billing/accounts/:id/quotes')
  @ApiInput(createQuoteInputSchema)
  createQuote(
    @Req() req: AuthenticatedRequest,
    @Param('id', new SchemaPipe(idSchema)) id: string,
    @Body(new SchemaPipe(createQuoteInputSchema)) body: z.infer<typeof createQuoteInputSchema>,
  ) {
    return this.commerce.createQuote(req.principal, id, body);
  }

  @Post('billing/accounts/:id/orders')
  @ApiInput(createOrderInputSchema)
  createOrder(
    @Req() req: AuthenticatedRequest,
    @Param('id', new SchemaPipe(idSchema)) id: string,
    @Body(new SchemaPipe(createOrderInputSchema)) body: z.infer<typeof createOrderInputSchema>,
  ) {
    return this.commerce.createOrder(req.principal, id, body);
  }

  @Post('billing/accounts/:id/topups')
  @ApiInput(createQuoteInputSchema)
  createTopupQuote(
    @Req() req: AuthenticatedRequest,
    @Param('id', new SchemaPipe(idSchema)) id: string,
    @Body(new SchemaPipe(createQuoteInputSchema)) body: z.infer<typeof createQuoteInputSchema>,
  ) {
    return this.commerce.createQuote(req.principal, id, { ...body, kind: 'wallet_topup', walletAmountVnd: 0 });
  }

  @Get('billing/accounts/:id/orders')
  @Access({ passive: true })
  @ApiPagination()
  listOrders(
    @Req() req: AuthenticatedRequest,
    @Param('id', new SchemaPipe(idSchema)) id: string,
    @Query(new SchemaPipe(paginationSchema)) query: z.infer<typeof paginationSchema>,
  ) {
    return this.commerce.listOrders(req.principal.user._id, id, query);
  }

  @Get('billing/accounts/:id/orders/:orderId')
  @Access({ passive: true })
  getOrder(
    @Req() req: AuthenticatedRequest,
    @Param('id', new SchemaPipe(idSchema)) id: string,
    @Param('orderId', new SchemaPipe(idSchema)) orderId: string,
  ) {
    return this.commerce.getOrderDetail(req.principal.user._id, id, orderId);
  }

  @Get('billing/accounts/:id/orders/:orderId/qr.png')
  @Access({ passive: true })
  async orderQrImage(
    @Req() req: AuthenticatedRequest,
    @Param('id', new SchemaPipe(idSchema)) id: string,
    @Param('orderId', new SchemaPipe(idSchema)) orderId: string,
    @Res() res: Response,
  ) {
    res.setHeader('Cache-Control', 'private, no-store');
    const image = await this.commerce.getOrderQrImage(req.principal.user._id, id, orderId);
    res.type('image/png').end(image);
  }

  @Post('billing/accounts/:id/orders/:orderId/cancel')
  @HttpCode(200)
  @ApiInput(emptyBody)
  cancelOrder(
    @Req() req: AuthenticatedRequest,
    @Param('id', new SchemaPipe(idSchema)) id: string,
    @Param('orderId', new SchemaPipe(idSchema)) orderId: string,
    @Body(new SchemaPipe(emptyBody)) _body: z.infer<typeof emptyBody>,
  ) {
    return this.commerce.cancelOrder(req.principal, id, orderId);
  }

  @Get('billing/accounts/:id/refunds')
  @Access({ passive: true })
  listRefunds(@Req() req: AuthenticatedRequest, @Param('id', new SchemaPipe(idSchema)) id: string,
    @Query(new SchemaPipe(accountHistoryPage)) query: z.infer<typeof accountHistoryPage>) {
    return this.refunds.listAccountRefunds(req.principal.user._id, id, query);
  }

  @Post('billing/accounts/:id/refunds')
  @ApiInput(createRefundInputSchema)
  createRefund(
    @Req() req: AuthenticatedRequest,
    @Param('id', new SchemaPipe(idSchema)) id: string,
    @Body(new SchemaPipe(createRefundInputSchema)) body: z.infer<typeof createRefundInputSchema>,
  ) {
    return this.refunds.submitRefund(req.principal, id, body);
  }

  /* ============ BANK ACCOUNTS & WITHDRAWALS ============ */
  @Get('billing/accounts/:id/bank-accounts')
  @Access({ passive: true })
  listBankAccounts(@Req() req: AuthenticatedRequest, @Param('id', new SchemaPipe(idSchema)) id: string) {
    return this.withdrawals.listBankAccounts(req.principal.user._id, id);
  }

  @Post('billing/accounts/:id/bank-accounts')
  @Access({ fresh: true, mfa: true })
  @ApiInput(registerBankAccountInputSchema)
  registerBankAccount(
    @Req() req: AuthenticatedRequest,
    @Param('id', new SchemaPipe(idSchema)) id: string,
    @Body(new SchemaPipe(registerBankAccountInputSchema)) body: z.infer<typeof registerBankAccountInputSchema>,
  ) {
    return this.withdrawals.registerBankAccount(req.principal, id, body);
  }

  @Delete('billing/accounts/:id/bank-accounts/:bankAccountId')
  @HttpCode(200)
  @Access({ fresh: true, mfa: true })
  @ApiInput(emptyBody)
  revokeBankAccount(
    @Req() req: AuthenticatedRequest,
    @Param('id', new SchemaPipe(idSchema)) id: string,
    @Param('bankAccountId', new SchemaPipe(idSchema)) bankAccountId: string,
    @Body(new SchemaPipe(emptyBody)) _body: z.infer<typeof emptyBody>,
  ) {
    return this.withdrawals.revokeBankAccount(req.principal, id, bankAccountId);
  }

  @Get('billing/accounts/:id/withdrawals/policy')
  @Access({ passive: true })
  async withdrawalPolicy(@Req() req: AuthenticatedRequest, @Param('id', new SchemaPipe(idSchema)) id: string) {
    await this.commerce.authorizeBillingAccount(id, req.principal.user._id, 'read');
    return WITHDRAWAL_POLICY_V1;
  }

  @Get('billing/accounts/:id/withdrawals')
  @Access({ passive: true })
  listWithdrawals(@Req() req: AuthenticatedRequest, @Param('id', new SchemaPipe(idSchema)) id: string,
    @Query(new SchemaPipe(accountHistoryPage)) query: z.infer<typeof accountHistoryPage>) {
    return this.withdrawals.listAccountWithdrawals(req.principal.user._id, id, query);
  }

  @Get('billing/accounts/:id/withdrawals/:withdrawalId')
  getWithdrawal(
    @Req() req: AuthenticatedRequest,
    @Param('id', new SchemaPipe(idSchema)) id: string,
    @Param('withdrawalId', new SchemaPipe(idSchema)) withdrawalId: string,
  ) {
    return this.withdrawals.getAccountWithdrawal(req.principal.user._id, id, withdrawalId);
  }

  @Post('billing/accounts/:id/withdrawals')
  @Access({ fresh: true, mfa: true })
  @ApiInput(createWithdrawalInputSchema)
  submitWithdrawal(
    @Req() req: AuthenticatedRequest,
    @Param('id', new SchemaPipe(idSchema)) id: string,
    @Body(new SchemaPipe(createWithdrawalInputSchema)) body: z.infer<typeof createWithdrawalInputSchema>,
  ) {
    return this.withdrawals.submitWithdrawal(req.principal, id, body);
  }

  @Post('billing/accounts/:id/withdrawals/:withdrawalId/cancel')
  @HttpCode(200)
  @ApiInput(emptyBody)
  cancelWithdrawal(
    @Req() req: AuthenticatedRequest,
    @Param('id', new SchemaPipe(idSchema)) id: string,
    @Param('withdrawalId', new SchemaPipe(idSchema)) withdrawalId: string,
    @Body(new SchemaPipe(emptyBody)) _body: z.infer<typeof emptyBody>,
  ) {
    return this.withdrawals.cancelByOwner(req.principal, id, withdrawalId);
  }
}

/* ============ INTERNAL FINANCE, RECONCILIATION, COUPONS & BANNERS CONSOLE ============ */
@ApiTags('Internal Finance & Billing')
@Controller('api/v1/internal/billing')
export class InternalBillingController {
  constructor(
    private readonly commerce: CommerceService,
    private readonly sepay: SepayService,
    private readonly ledger: LedgerService,
    private readonly refunds: RefundsService,
    private readonly withdrawals: WithdrawalsService,
  ) {}

  @Get('coupons')
  @Access({ permission: 'billing:read' })
  listCoupons() {
    return this.commerce.listCoupons();
  }

  @Post('coupons')
  @Access({ permission: 'billing:catalog', fresh: true })
  @ApiInput(createCouponInputSchema)
  createCoupon(
    @Req() req: AuthenticatedRequest,
    @Body(new SchemaPipe(createCouponInputSchema)) body: z.infer<typeof createCouponInputSchema>,
  ) {
    return this.commerce.createCoupon(req.principal, body);
  }

  @Get('banners')
  @Access({ permission: 'billing:read' })
  listBanners() {
    return this.commerce.listAdminBanners();
  }

  @Post('banners')
  @Access({ permission: 'billing:banners', fresh: true })
  @ApiInput(saveBannerInputSchema)
  createBanner(
    @Req() req: AuthenticatedRequest,
    @Body(new SchemaPipe(saveBannerInputSchema)) body: z.infer<typeof saveBannerInputSchema>,
  ) {
    return this.commerce.saveBanner(req.principal, body);
  }

  @Put('banners/:id')
  @Access({ permission: 'billing:banners', fresh: true })
  @ApiInput(saveBannerInputSchema)
  updateBanner(
    @Req() req: AuthenticatedRequest,
    @Param('id', new SchemaPipe(idSchema)) id: string,
    @Body(new SchemaPipe(saveBannerInputSchema)) body: z.infer<typeof saveBannerInputSchema>,
  ) {
    return this.commerce.saveBanner(req.principal, body, id);
  }

  @Get('review-cases')
  @Access({ permission: 'billing:read' })
  listReviewCases(@Query(new SchemaPipe(reviewPages)) query: z.infer<typeof reviewPages>) {
    return this.sepay.listReviewCases(query.status, query);
  }

  @Post('review-cases/:caseId/resolve')
  @HttpCode(200)
  @Access({ permission: 'billing:reconcile', fresh: true })
  @ApiInput(resolveReviewCaseInputSchema)
  resolveReviewCase(
    @Req() req: AuthenticatedRequest,
    @Param('caseId', new SchemaPipe(idSchema)) caseId: string,
    @Body(new SchemaPipe(resolveReviewCaseInputSchema)) body: z.infer<typeof resolveReviewCaseInputSchema>,
  ) {
    return this.sepay.resolveReviewCase(req.principal, caseId, body);
  }

  @Post('wallets/:billingAccountId/reconcile')
  @HttpCode(200)
  @Access({ permission: 'billing:reconcile' })
  @ApiInput(emptyBody)
  reconcileWallet(
    @Req() req: AuthenticatedRequest,
    @Param('billingAccountId', new SchemaPipe(idSchema)) billingAccountId: string,
    @Body(new SchemaPipe(emptyBody)) _body: z.infer<typeof emptyBody>,
  ) {
    return this.ledger.reconcileWallet(billingAccountId, req.principal.user._id);
  }

  @Post('lifecycle/run')
  @HttpCode(200)
  @Access({ permission: 'billing:reconcile' })
  @ApiInput(emptyBody)
  runLifecycle(@Body(new SchemaPipe(emptyBody)) _body: z.infer<typeof emptyBody>) {
    return this.commerce.runLifecycleMaintenance();
  }

  @Get('sepay/webhook-conflicts')
  @Access({ permission: 'billing:reconcile', fresh: true })
  webhookConflicts(@Query(new SchemaPipe(paginationSchema)) query: z.infer<typeof paginationSchema>) {
    return this.sepay.listWebhookConflicts(query.limit, query.cursor);
  }

  @Get('sepay/webhook-conflicts/:id')
  @Access({ permission: 'billing:reconcile', fresh: true })
  webhookConflictEvidence(@Param('id', new SchemaPipe(idSchema)) id: string) {
    return this.sepay.webhookConflictEvidence(id);
  }

  @Post('sepay/process-pending')
  @HttpCode(200)
  @Access({ permission: 'billing:reconcile' })
  @ApiInput(emptyBody)
  processPendingSepay(@Body(new SchemaPipe(emptyBody)) _body: z.infer<typeof emptyBody>) {
    return this.sepay.processPendingWebhookEvents();
  }

  @Post('sepay/sync')
  @HttpCode(200)
  @Access({ permission: 'billing:reconcile' })
  @ApiInput(emptyBody)
  syncSepayTransactions(@Body(new SchemaPipe(emptyBody)) _body: z.infer<typeof emptyBody>) {
    return this.sepay.syncTransactionsApi();
  }

  /* ============ REFUNDS ADMIN ============ */
  @Get('refunds')
  @Access({ permission: 'billing:read' })
  listRefunds(@Query(new SchemaPipe(refundPages)) query: z.infer<typeof refundPages>) {
    return this.refunds.listAdminRefunds(query.status, query);
  }

  @Post('refunds/:refundId/verify')
  @HttpCode(200)
  @Access({ permission: 'billing:review' })
  @ApiInput(emptyBody)
  verifyRefund(
    @Req() req: AuthenticatedRequest,
    @Param('refundId', new SchemaPipe(idSchema)) refundId: string,
    @Body(new SchemaPipe(emptyBody)) _body: z.infer<typeof emptyBody>,
  ) {
    return this.refunds.startVerification(req.principal, refundId);
  }

  @Post('refunds/:refundId/approve')
  @HttpCode(200)
  @Access({ permission: 'billing:approve_refund', fresh: true })
  @ApiInput(approveRefundInputSchema)
  approveRefund(
    @Req() req: AuthenticatedRequest,
    @Param('refundId', new SchemaPipe(idSchema)) refundId: string,
    @Body(new SchemaPipe(approveRefundInputSchema)) body: z.infer<typeof approveRefundInputSchema>,
  ) {
    return this.refunds.approveRefund(req.principal, refundId, body);
  }

  @Post('refunds/:refundId/reject')
  @HttpCode(200)
  @Access({ permission: 'billing:approve_refund', fresh: true })
  @ApiInput(rejectRefundInputSchema)
  rejectRefund(
    @Req() req: AuthenticatedRequest,
    @Param('refundId', new SchemaPipe(idSchema)) refundId: string,
    @Body(new SchemaPipe(rejectRefundInputSchema)) body: z.infer<typeof rejectRefundInputSchema>,
  ) {
    return this.refunds.rejectRefund(req.principal, refundId, body);
  }

  @Post('refunds/:refundId/confirm-payout')
  @HttpCode(200)
  @Access({ permission: 'billing:reconcile', fresh: true })
  @ApiInput(confirmRefundPayoutInputSchema)
  confirmRefundPayout(
    @Req() req: AuthenticatedRequest,
    @Param('refundId', new SchemaPipe(idSchema)) refundId: string,
    @Body(new SchemaPipe(confirmRefundPayoutInputSchema)) body: z.infer<typeof confirmRefundPayoutInputSchema>,
  ) {
    return this.refunds.confirmBankRefundPayout(req.principal, refundId, body);
  }

  /* ============ BANK ACCOUNT VERIFICATION & WITHDRAWALS ADMIN ============ */
  @Get('bank-accounts/pending')
  @Access({ permission: 'withdrawals:review' })
  pendingBankAccounts(@Query(new SchemaPipe(financePageSchema)) query: FinancePageQuery) {
    return this.withdrawals.listPendingBankAccounts(query);
  }

  @Post('bank-accounts/:bankAccountId/verify')
  @HttpCode(200)
  @Access({ permission: 'withdrawals:review', fresh: true })
  @ApiInput(verifyBankAccountInputSchema)
  verifyBankAccount(
    @Req() req: AuthenticatedRequest,
    @Param('bankAccountId', new SchemaPipe(idSchema)) bankAccountId: string,
    @Body(new SchemaPipe(verifyBankAccountInputSchema)) body: z.infer<typeof verifyBankAccountInputSchema>,
  ) {
    return this.withdrawals.verifyBankAccountAdmin(req.principal, bankAccountId, body);
  }

  @Get('withdrawals')
  @Access({ permission: 'billing:read' })
  listWithdrawals(@Query(new SchemaPipe(withdrawalPages)) query: z.infer<typeof withdrawalPages>) {
    return this.withdrawals.listAdminWithdrawals(query.status, query);
  }

  @Post('withdrawals/:withdrawalId/review')
  @HttpCode(200)
  @Access({ permission: 'withdrawals:review' })
  @ApiInput(withdrawalVersionInputSchema)
  reviewWithdrawal(
    @Req() req: AuthenticatedRequest,
    @Param('withdrawalId', new SchemaPipe(idSchema)) withdrawalId: string,
    @Body(new SchemaPipe(withdrawalVersionInputSchema)) body: z.infer<typeof withdrawalVersionInputSchema>,
  ) {
    return this.withdrawals.claimReview(req.principal, withdrawalId, body);
  }

  @Post('withdrawals/:withdrawalId/approve')
  @HttpCode(200)
  @Access({ permission: 'withdrawals:approve', fresh: true })
  @ApiInput(withdrawalVersionInputSchema)
  approveWithdrawal(
    @Req() req: AuthenticatedRequest,
    @Param('withdrawalId', new SchemaPipe(idSchema)) withdrawalId: string,
    @Body(new SchemaPipe(withdrawalVersionInputSchema)) body: z.infer<typeof withdrawalVersionInputSchema>,
  ) {
    return this.withdrawals.approveWithdrawal(req.principal, withdrawalId, body);
  }

  @Post('withdrawals/:withdrawalId/reject')
  @HttpCode(200)
  @Access({ permission: 'withdrawals:review', fresh: true })
  @ApiInput(rejectWithdrawalInputSchema)
  rejectWithdrawal(
    @Req() req: AuthenticatedRequest,
    @Param('withdrawalId', new SchemaPipe(idSchema)) withdrawalId: string,
    @Body(new SchemaPipe(rejectWithdrawalInputSchema)) body: z.infer<typeof rejectWithdrawalInputSchema>,
  ) {
    return this.withdrawals.rejectWithdrawal(req.principal, withdrawalId, body);
  }

  @Post('withdrawals/:withdrawalId/begin-transfer')
  @HttpCode(200)
  @Access({ permission: 'withdrawals:pay', fresh: true })
  @ApiInput(withdrawalVersionInputSchema)
  beginTransfer(
    @Req() req: AuthenticatedRequest,
    @Param('withdrawalId', new SchemaPipe(idSchema)) withdrawalId: string,
    @Body(new SchemaPipe(withdrawalVersionInputSchema)) body: z.infer<typeof withdrawalVersionInputSchema>,
  ) {
    return this.withdrawals.beginTransfer(req.principal, withdrawalId, body);
  }

  @Get('withdrawals/:withdrawalId/transfer-details')
  @Access({ permission: 'withdrawals:pay', fresh: true })
  getTransferDetails(
    @Req() req: AuthenticatedRequest,
    @Param('withdrawalId', new SchemaPipe(idSchema)) withdrawalId: string,
  ) {
    return this.withdrawals.getClaimedTransferDetails(req.principal, withdrawalId);
  }

  @Post('withdrawals/:withdrawalId/submit-reference')
  @HttpCode(200)
  @Access({ permission: 'withdrawals:pay', fresh: true })
  @ApiInput(submitTransferReferenceInputSchema)
  submitTransferReference(
    @Req() req: AuthenticatedRequest,
    @Param('withdrawalId', new SchemaPipe(idSchema)) withdrawalId: string,
    @Body(new SchemaPipe(submitTransferReferenceInputSchema)) body: z.infer<typeof submitTransferReferenceInputSchema>,
  ) {
    return this.withdrawals.submitTransferReference(req.principal, withdrawalId, body);
  }

  @Post('withdrawals/:withdrawalId/reconcile')
  @HttpCode(200)
  @Access({ permission: 'withdrawals:reconcile', fresh: true })
  @ApiInput(reconcileWithdrawalInputSchema)
  reconcileWithdrawal(
    @Req() req: AuthenticatedRequest,
    @Param('withdrawalId', new SchemaPipe(idSchema)) withdrawalId: string,
    @Body(new SchemaPipe(reconcileWithdrawalInputSchema)) body: z.infer<typeof reconcileWithdrawalInputSchema>,
  ) {
    return this.withdrawals.reconcileWithdrawal(req.principal, withdrawalId, body);
  }

  @Post('withdrawals/:withdrawalId/return')
  @HttpCode(200)
  @Access({ permission: 'withdrawals:reconcile', fresh: true })
  @ApiInput(payoutReturnInputSchema)
  returnPayout(
    @Req() req: AuthenticatedRequest,
    @Param('withdrawalId', new SchemaPipe(idSchema)) withdrawalId: string,
    @Body(new SchemaPipe(payoutReturnInputSchema)) body: z.infer<typeof payoutReturnInputSchema>,
  ) {
    return this.withdrawals.recordPayoutReturn(req.principal, withdrawalId, body);
  }
}
