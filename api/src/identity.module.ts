import { Module } from '@nestjs/common';
import { GrantAuditRecoveryService } from './audit/grant-audit-recovery.service.js';
import { UsersService } from './users/users.service.js';
import { AccountService } from './users/account.service.js';
import { AdminService } from './users/admin.service.js';
import { AdminConsoleService } from './users/admin-console.service.js';
import { CredentialsService } from './credentials/credentials.service.js';
import { ActionTokensService } from './credentials/action-tokens.service.js';
import { ResetRequestsService } from './credentials/reset-requests.service.js';
import { PasswordService } from './credentials/password.service.js';
import { TotpService } from './mfa/totp.service.js';
import { RecoveryCodesService } from './mfa/recovery-codes.service.js';
import { WebauthnService } from './mfa/webauthn.service.js';
import { SessionsService } from './portal/sessions.service.js';
import { PortalService } from './portal/portal.service.js';
import { ClientsService } from './clients/clients.service.js';
import { ClientAccessService } from './clients/client-access.service.js';
import { ProviderService } from './oidc/provider.service.js';
import { MongoAdapterService } from './oidc/mongo-adapter.service.js';
import { AccountGrantsService } from './oidc/account-grants.js';
import { RevocationService } from './oidc/revocation.service.js';
import { InteractionsService } from './interactions/interactions.service.js';
import { AuthorizationService } from './authorization/authorization.service.js';
import { OutboxService } from './mail/mail.service.js';
import { HealthService } from './health/health.service.js';
import { OpenApiService } from './common/openapi.service.js';
import { PublicController } from './credentials/public.controller.js';
import { InteractionsController } from './interactions/interactions.controller.js';
import { PortalController } from './portal/portal.controller.js';
import { AccountController } from './users/account.controller.js';
import { AdminController } from './users/admin.controller.js';
import { PersonalClientsController } from './clients/personal-clients.controller.js';
import { WorkspacesController } from './clients/workspaces.controller.js';
import { ClientsController } from './clients/clients.controller.js';
import { HealthController } from './health/health.controller.js';
import { OpenApiController } from './common/openapi.controller.js';
import { GoogleService } from './federation/google.service.js';
import { GoogleController } from './federation/google.controller.js';
import { McpOAuthService } from './mcp/mcp-oauth.service.js';
import { McpTokensService } from './mcp/mcp-tokens.service.js';
import { McpProtocolService } from './mcp/mcp-protocol.service.js';
import { McpAdminController, McpPersonalController, McpProtocolController } from './mcp/mcp.controller.js';
import { TelegramBotService } from './telegram/telegram-bot.service.js';
import { TelegramAdminController, TelegramWebhookController } from './telegram/telegram.controller.js';
import { AiAssistantService } from './ai/ai-assistant.service.js';
import { AiAdminController, AiPublicController } from './ai/ai.controller.js';
import { GeneralSettingsService } from './settings/general-settings.service.js';
import {
  InternalGeneralSettingsController,
  PublicGeneralSettingsController,
} from './settings/general-settings.controller.js';
import { PublicSeoController } from './seo/seo.controller.js';
import { NotificationsService } from './notifications/notifications.service.js';
import { NotificationsController } from './notifications/notifications.controller.js';
import { QuotaService } from './billing/quota.service.js';
import { LedgerService } from './billing/ledger.service.js';
import { CommerceService } from './billing/commerce.service.js';
import { SepayService } from './billing/sepay.service.js';
import { RefundsService } from './billing/refunds.service.js';
import { WithdrawalsService } from './billing/withdrawals.service.js';
import { PlatformMaintenanceService } from './billing/platform-maintenance.service.js';
import {
  BillingAccountController,
  InternalBillingController,
  PublicCommerceController,
  SepayWebhookController,
} from './billing/billing.controller.js';
import { OrganizationsService } from './organizations/organizations.service.js';
import { OrganizationsController } from './organizations/organizations.controller.js';
import { EnterpriseIdpService } from './organizations/enterprise-idp.service.js';
import { EnterpriseIdpController } from './organizations/enterprise-idp.controller.js';
import { ScimService } from './organizations/scim.service.js';
import { ScimController } from './organizations/scim.controller.js';

@Module({
  providers: [
    UsersService, AccountService, AccountGrantsService, AdminService, AdminConsoleService,
    CredentialsService, ActionTokensService, ResetRequestsService, PasswordService,
    TotpService, RecoveryCodesService, WebauthnService, SessionsService, PortalService,
    ClientsService, ClientAccessService, ProviderService, MongoAdapterService,
    RevocationService, GrantAuditRecoveryService, InteractionsService, AuthorizationService,
    OutboxService, HealthService, OpenApiService, GoogleService,
    McpTokensService, McpOAuthService, McpProtocolService, AiAssistantService, TelegramBotService,
    GeneralSettingsService, NotificationsService, QuotaService, LedgerService,
    CommerceService, SepayService, RefundsService, WithdrawalsService, PlatformMaintenanceService,
    OrganizationsService, EnterpriseIdpService, ScimService,
  ],
  controllers: [
    PublicController, InteractionsController, PortalController, AccountController, AdminController,
    ClientsController, PersonalClientsController, WorkspacesController, HealthController, OpenApiController,
    GoogleController, McpProtocolController, McpPersonalController, McpAdminController,
    AiPublicController, AiAdminController, TelegramWebhookController, TelegramAdminController,
    PublicGeneralSettingsController, InternalGeneralSettingsController, PublicSeoController,
    NotificationsController, OrganizationsController, EnterpriseIdpController, ScimController,
    PublicCommerceController, SepayWebhookController, BillingAccountController, InternalBillingController,
  ],
  exports: [SessionsService, ProviderService, OpenApiService, GeneralSettingsService, NotificationsService, QuotaService],
})
export class IdentityModule {}
