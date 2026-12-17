# Portal screen and workflow guide

Start with the task you want to complete. Paths in this guide are browser URLs. A segment such as `:orgId` stands for the identifier of an existing record.

[Sign-in](#sign-in-and-consent) · [Recovery](#recovering-access) · [Account](#personal-account) · [App registration](#registering-an-oidc-application) · [Organizations](#organization-workspaces) · [Billing](#checkout-wallet-and-payouts) · [MCP and AI](#mcp-and-the-assistant) · [Internal operations](#internal-operations)

## Public pages and account links

| Screen | What a visitor can do | What happens next |
| --- | --- | --- |
| `/` | Explore K-SSO, open documentation, choose a language or theme and enter the portal. | The main account action reflects the session. A restricted session gets a recovery link. |
| `/features` | Read the published overview of K-SSO capabilities. | Follow the public navigation to an integration guide or pricing. |
| `/pricing` | Switch monthly/yearly pricing, compare plan quotas and eligible add-ons. | A purchase link carries the offer into billing. Contact-only offers use the published contact information. |
| `/guides/oidc`, `/guides/quotas` | Read integration guidance or learn how usage limits work. | The API supplies localized sections for the selected guide. |
| `/policies/purchase`, `/policies/refunds`, `/policies/wallet` | Review the terms for purchases, refund handling or wallet use. | The page displays the published policy version when available. |
| `/contact` | Look up support email, phone, opening hours and business details. | Use the email or telephone link when that contact channel is published. |
| `/invite` | Open a personal account invitation and set a password. | Submit once, then start sign-in. Organization invitation tokens are redeemed in the organization directory. |
| `/verify-email` | Confirm verification or an email change from the emailed link. | The confirmation uses the purpose supplied with the token. Refreshing after the token is removed requires reopening the link. |
| `/signed-out`, `/error` | Start another sign-in or leave an interrupted request. | The error page displays a recognized reason and a safe reference ID when available. An unknown browser route gets the not-found view. |

Public articles use the backend’s content for the current path. Pricing also reads the catalog attached to the article. The UI chooses the English or Vietnamese fields and uses published support details for contact actions. [Public pages](../src/features/public-info) · [Public account forms](../src/features/public-actions/pages)

## Sign-in and consent

![Sign-in diagram showing the interaction, identity provider, optional factor, recovery branch and application callback](assets/flows/sign-in.svg)

1. Open `/login` for the portal, or choose sign-in inside a connected application. The login page reads the available methods. Continuing starts a full-browser redirect to the issuer.
2. At `/interaction/:uid`, the screen loads the requesting client and the current stage. At the identity step, enter a password, continue with Google, or choose an available organization provider or work email. Google account creation depends on the issuer’s signup policy.
3. When a second factor is required, enter a TOTP code or use an eligible registered security key. Required enrollment shows a local QR and a manual key. Confirm with the authenticator, then save the one-time recovery codes before continuing.
4. When consent is requested, review the client, requested scopes and return origin when supplied. Approval and denial both resume the provider interaction. Cancellation also returns control to the provider.
5. On success, the application receives the result at its registered callback. For portal sign-in the backend handles the code exchange and session cookie. The portal checks the session before opening the destination.

If a saved session satisfies the request, the issuer can skip steps. If context loading fails, use the retry action. If an interaction expires, restart from the application that requested sign-in. [Interaction page](../src/features/interactions/pages/InteractionPage.tsx) · [Step components](../src/features/interactions/components) · [Portal session](../src/platform/session/session.api.ts)

## Recovering access

![Two recovery paths. A password reset starts with email. Lost-factor recovery replaces TOTP after a password and saved recovery code.](assets/flows/recovery.svg)

| Situation | Action | Completion |
| --- | --- | --- |
| Forgotten password | At `/forgot-password`, submit your email address. The confirmation is the same for known and unknown addresses. | Open the message at `/reset-password`, submit the new password, then sign in again. |
| Lost authenticator, saved recovery code available | After password verification, choose the recovery-code option at the MFA step. | A restricted session opens `/account/recovery`. Enroll replacement TOTP, confirm a code, save the new recovery codes and acknowledge them before signing in again. |
| No usable second factor or recovery code | Support can open a reviewed recovery case from the user record, with a reference to identity evidence. | Staff track approvals, the waiting period and expiry in the recovery queue. [Staff workflow](#identity-support-and-audit) |

Email action screens take the token into component memory and remove it from the address bar. The user submits the form to consume it. A full session opening the restricted recovery route goes to account security. A recovery session opening a normal dashboard goes back to factor replacement. [Recovery page](../src/features/account/pages/AccountRecoveryPage.tsx) · [Route guard](../src/app/guards/ProtectedRoute.tsx) · [Email token handling](../src/platform/security/url-token.ts)

## Personal account

| Screen | Actions and results |
| --- | --- |
| `/account` | Review identity and verification status, edit the display name and request an email change. Complete the latter from the new mailbox. Page through connected applications to see clients you have used for sign-in. |
| `/account/security` | Set or change the password according to the available identity, link or unlink Google, inspect MFA factors, enroll or remove TOTP, register named WebAuthn keys and remove individual keys. Regenerating recovery codes replaces the previous set. Save the displayed codes. |
| `/account/sessions` | Review devices, current-session marker and activity timestamps. Page through the list and confirm revocation of an individual session or all sessions. Revoking the current session opens the signed-out screen. |
| `/account/notifications` | Filter the inbox by scope, organization, category or unread state. Open a message for details, follow its local destination, mark a message read or mark through a sequence. The bell in the shared dashboard shows recent notifications. |

Connected applications on the profile represent grants. **My Applications** lists the OIDC registrations that you own. Session state, an application grant and an owned client are three different records. [Account pages](../src/features/account/pages) · [Notifications and live updates](../src/features/notifications)

The personal, organization and internal dashboards share a sidebar, breadcrumbs, command menu, locale and theme controls. The organization switcher changes the active organization. The notification hub refreshes unread counts on live events, reconnection and tab visibility changes. [Portal layout](../src/app/layouts/PortalLayout.tsx) · [Notification hub](../src/features/notifications/NotificationHub.tsx)

## Registering an OIDC application

![OIDC client registration showing direct save, same-tab step-up, the one-time secret and client quickstart](assets/flows/app-registration.svg)

1. Open `/account/applications`. Select or create a workspace to group clients, or stay in the all-applications view for an independent registration.
2. Enter a unique client ID, display name, exact allowed callback and optional post-logout URIs. Select scopes, the token-endpoint authentication method and the MFA policy. Personal registrations use explicit consent.
3. Save the configuration. If K-SSO asks for fresh verification, finish it with the same account in the same tab. The tab keeps a validated draft for up to 15 minutes. A matching completion resumes the pending save once. After cancellation or expiry, review the form before submitting again.
4. On creation, copy the one-time secret to the integrating application’s server. Open `/account/applications/:clientId` for the issuer, discovery URL and integration examples. Use the registered callback in the application.
5. In the detail view, inspect users and grants, revoke a user’s access, review activity, edit settings and manage security. Rotating the secret requires updating the integrating server. After an edit conflict, reload the latest configuration before saving.

Staff use `/internal/clients` and `/internal/clients/:clientId` with `clients:write` to manage registrations. The internal and personal views share components and use different API namespaces. Organization clients have a separate editor in their organization. [Client screens](../src/features/applications) · [Draft validation](../src/features/applications/client-save-draft.ts)

## Organization workspaces

Open `/orgs` to see your organizations, create one with a display name and slug, or join using an invitation token. Select an organization before changing membership, app configuration or billing. The portal uses the role returned for that organization. [Directory and membership screens](../src/features/organizations/OrganizationsPage.tsx)

| Route | What you can do |
| --- | --- |
| `/orgs/:orgId` | Inspect the organization, your role, plan and available summaries. Open the relevant member, identity or financial workspace. |
| `/orgs/:orgId/members` | Page through members, invite a person, edit membership roles and assigned clients, and remove a member where permitted. Owners and member admins see management controls. Invitation visibility also depends on role. |
| `/orgs/:orgId/apps` | Inspect clients visible to this organization user. An owner can create a registration. Owners and eligible app admins can edit clients available to them, manage status and rotate credentials. |
| `/orgs/:orgId/sso` | Manage domains and identity-provider drafts. Verify domain ownership, test an OIDC connection and activate its verified configuration. |
| `/orgs/:orgId/scim` | Inspect connectors, create a bearer credential or revoke a connector. The screen provides the organization-specific SCIM URL for the external directory. |
| `/orgs/:orgId/audit` | Owners and auditors can inspect organization events and filter visible rows by action or actor. |
| `/orgs/:orgId/billing`, `/orgs/:orgId/wallet` | Open the selected organization’s subscription, quotas, orders or wallet. Account capabilities determine the actions offered. |
| `/orgs/:orgId/settings` | Copy the organization ID, slug and billing account ID. Owners can change the display name. |
| `/account/orgs`, `/account/orgs/:orgId` | Legacy links redirect to the organization portal. Existing member, app and identity tab links map to their corresponding sections. |

### Enterprise sign-in and provisioning

![Parallel organization workflows for verifying an OIDC provider and connecting an external directory through SCIM](assets/flows/enterprise.svg)

**For sign-in**, add the company domain and publish the requested DNS proof. Verify it in the portal. Create an OIDC provider draft with its issuer, client credentials, domain routing and membership choices. Complete the test redirect and activate the verified draft. A failed test returns a status message so the owner can correct the draft. The UI also accepts SAML metadata as a draft. The interactive verification flow is implemented for OIDC.

**For provisioning**, create a named SCIM connector as the owner. Select scopes for the operations the directory needs, such as provisioning users or groups. Copy the bearer token when issued and the base URL `/scim/v2/:orgId` into the external directory. An owner can revoke the connector. Owners and auditors can inspect connector metadata and organization audit activity. [Organization identity screens](../src/features/organizations/OrgIdentity.tsx) · [Organization app editor](../src/features/organizations/OrgApplications.tsx)

## Checkout, wallet and payouts

![Checkout branches after quote confirmation into a wallet-covered order or a pending bank transfer](assets/flows/checkout.svg)

| Task | Where to start | What to do and what to expect |
| --- | --- | --- |
| Choose who pays | `/account/billing` or the organization billing route | A public plan or add-on link can open an account picker. Check the account name before requesting a quote. |
| Compare usage and capacity | Billing overview | Inspect plan, cycle, usage buckets, limits and eligible offers. An add-on offer carries the relevant SKU into checkout. |
| Buy, renew or upgrade | Checkout | Choose an eligible plan, cycle, quota add-on or wallet top-up. For a new subscription, enter an applicable coupon. Review any wallet contribution, quoted amount, expiry and policy acknowledgement, then place the order. An expired quote needs refreshing. |
| Pay and track | Orders | For a pending transfer, copy the exact VND amount, beneficiary details and transfer reference, or use VietQR when available. Refresh status after transferring. Inspect the order detail or cancel an eligible unpaid order. |
| Manage the next cycle | Subscription settings | Review wallet auto-renewal and its approved price. Depending on the plan, schedule a cycle switch, downgrade or return to Free at period end. |
| Manage money and beneficiaries | `/account/wallet` or the organization wallet route | Review available and held funds and ledger entries, top up, add or remove a beneficiary, request a withdrawal and track its review. Cancel an eligible request from its detail. |
| Request a refund | Order or wallet workflow | Choose the relevant purchase or unallocated transfer, enter the requested information, then follow the case status. Staff review these requests in the finance queue. |

A transfer instruction is still a pending order. Use the status returned by K-SSO to confirm settlement and then check the affected balance, quota or subscription. [Checkout](../src/features/billing/Checkout.tsx) · [Order tracking](../src/features/billing/OrderHistory.tsx) · [Wallet tools](../src/features/billing/WalletTools.tsx)

## MCP and the assistant

![MCP browser consent with separate approval and denial paths leading back to the requesting AI client](assets/flows/mcp-consent.svg)

| Screen | Actions and scope |
| --- | --- |
| `/account/mcp` | Name a personal access token, select allowed scopes and copy the issued credential. Inspect or revoke issued tokens, browse supported tools and resources, try the playground, read client configuration examples and review MCP activity. Personal tools operate on the holder’s account and personal apps. |
| `/account/mcp/authorize` | An AI client supplies a `request_id`. Sign in with a full session, inspect the client and choose allowed scopes. Approve at least one scope or deny the request. The browser follows the decision’s redirect. If the identifier is missing, start the connection again from the client. |
| `/internal/mcp` | Staff use the internal token inventory, tool catalog, playground, client configuration and audit views. Available scopes and operations depend on the caller’s internal permissions. |
| Assistant widget | Where the widget is available, open it to ask about the current screen. It checks service availability, sends the conversation and route context, streams the response and lets the reader stop generation or copy code. Availability and quotas come from the service. |

[Consent screen](../src/features/admin/pages/McpAuthorizePage.tsx) · [MCP console](../src/features/admin/pages/AdminMcpPage.tsx) · [Assistant widget](../src/features/ai/AiChatWidget.tsx)

## Internal operations

### Identity support and audit

The route guard checks the portal session and the permission for the screen. The API checks each subsequent action. A staff member who can inspect a record may need a different permission or a fresh MFA session to change it. [Route permissions](../src/app/App.tsx) · [Staff screens](../src/features/admin/pages)

| Route | Entry condition | Staff workflow |
| --- | --- | --- |
| `/internal` | Internal access | Review the operations overview and follow links available for the account’s role. |
| `/internal/users` | `users:read` | Find a person by exact email, filter by status and open their record. Available actions include invitations, email verification, role changes, suspension and opening recovery with evidence. |
| `/internal/users/:userId` | `users:read` | Inspect overview, sessions, connected apps, roles and activity. Authorized staff can revoke a session or grant, start password reset, change roles or status and open recovery. |
| `/internal/invitations` | `users:read` | Review and filter account invitations. With invitation permissions, send, resend or revoke an invitation and inspect its status. |
| `/internal/sessions` | `users:read` | Review the cross-user session inventory, filter records and revoke an eligible session with `users:suspend`. |
| `/internal/clients`, `/internal/clients/:clientId` | `clients:write` | Register clients, inspect grants and activity, edit callback and consent settings, disable or enable clients and rotate secrets. |
| `/internal/recoveries` | `recovery:request` | Inspect the requester, evidence reference and expiry. The second approval starts a 24-hour hold. A reviewer with `recovery:approve` can then complete an eligible case, removing the previous factors and queuing a password-reset email. Authorized requesters can cancel a pending or approved case. Eligible super admins have a separate emergency override. |
| `/internal/policies` | Internal access | Read the published role-to-permission mapping and the authentication, session and recovery policies used for access decisions. |
| `/internal/audit` | `audit:read` | Filter records by actor, action and UTC range. Inspect diagnostics and export the current filtered page as JSON. Use its cursor to continue a larger export. |

### Finance and integrations

| Screen | Staff workflow |
| --- | --- |
| `/internal/billing` | With `billing:read`, open withdrawals, refunds and payment exceptions. Case status and permissions determine whether staff can verify, approve, reject, submit a bank reference, reconcile or record a returned payout. |
| Finance operations and beneficiaries | Authorized reviewers verify pending beneficiary accounts with evidence. Reconciliation staff can synchronize SePay movements, inspect conflicts, reconcile wallets and run maintenance from the operations tab. |
| Finance campaigns | `/internal/billing?tab=campaigns` opens the promotions workspace for eligible staff. Configure coupons and promotional banners with schedule and placement, then review their status. |
| `/internal/telegram` | Inspect bot configuration, commands and activity. Eligible super admins verify a bot token, bind the account and allowed chats, configure delivery, send a test message and rotate the webhook secret. The screen also handles initial elevation when the server reports eligibility. |
| `/internal/ai` | Review provider configuration, model and connection tests, usage for users and anonymous subjects, request logs and knowledge-base information. Server capabilities govern configuration edits and subject limits or blocks. |

[Finance actions and permissions](../src/features/billing/finance-workflows.ts) · [Campaigns](../src/features/billing/Campaigns.tsx) · [Telegram administration](../src/features/admin/pages/AdminTelegramPage.tsx) · [AI administration](../src/features/admin/pages/AdminAiPage.tsx)

### Publishing support details

![A versioned support contact draft moves through verification and publication to the public contact page](assets/flows/publish-settings.svg)

At `/internal/settings/general`, a reader with `general_settings:read` can compare the live version with the draft and inspect version history. Editors save the business name, address, tax ID, support channels, time zone and hours in both languages. Changing a contact channel requires renewed verification before publication.

Record evidence for the email address and phone number. Once both are verified and the draft is saved, a publisher with `general_settings:publish` can confirm the version. Check `/contact` for the public result. To restore an earlier version, select it from history and provide the rollback reason. [Settings editor](../src/features/settings/GeneralSettingsPage.tsx) · [Public contact view](../src/features/public-info/PublicArticlePage.tsx)
