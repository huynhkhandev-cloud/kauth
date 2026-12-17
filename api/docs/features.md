# K-SSO feature reference

Use this guide to trace a user action to the HTTP endpoint or background process that implements it. Each route table links to its controller. For request fields, response schemas and error codes used by the running API, open `/api/v1/internal/openapi.json` with an authorized portal session. [Developer guide](../README.md#developer-guide) · [Operations guide](operations.md)

[Identity and accounts](#identity-and-accounts) · [Applications and directories](#applications-and-directories) · [Administration and audit](#administration-and-audit) · [Billing and finance](#billing-and-finance) · [Messaging and integrations](#messaging-and-integrations) · [Public information and operations](#public-information-and-operations)

**Reading the access column.** A permission name implies a portal session. **MFA** means the guard requires an MFA-authenticated session. **Fresh** adds a recent-authentication check. **Recovery allowed** admits the restricted recovery session for that operation. **Handler** means the global portal-session guard delegates access to the endpoint, which may require an interaction cookie, a connector token, OAuth credentials or a verified webhook. Each section explains those additional checks. Service-level ownership and organization checks still apply. [Access guard and role mapping](../src/authorization/access.guard.ts)

## Identity and accounts

The issuer authenticates the user, tracks the authorization interaction and binds grants to the client. The portal then manages its own application session. A user can revoke a portal session and separately manage a client’s access.

### OpenID Connect issuer

The provider is mounted at `/oidc` outside the Nest controller router. It supports the authorization code flow with PKCE S256. Registered redirect URIs, the client’s consent policy and the requested assurance determine which steps the user sees. The supported scopes include `openid`, `profile`, `email` and `offline_access`. Refresh-token issuance also depends on client and grant policy. [Provider](../src/oidc/provider.service.ts) · [Protocol validation](../src/oidc/protocol-http.ts)

| Endpoint | Caller and result |
| --- | --- |
| `/oidc/.well-known/openid-configuration` | Applications discover the issuer, supported capabilities and endpoint URLs. |
| `/.well-known/oauth-authorization-server/oidc` | OAuth clients discover the authorization server at its path-aware metadata alias. |
| `/oidc/auth` | A registered application starts authorization through the browser. The provider creates or resumes the interaction. |
| `/oidc/token` | The client exchanges a code with its verifier, or uses an eligible refresh token. The result depends on the grant and approved scopes. |
| `/oidc/me` | A client presents an access token to obtain the user claims released for its scopes. |
| `/oidc/jwks` | Verifiers retrieve public keys, then select a signing key by its identifier to verify an ID token. |
| `/oidc/token/introspection` | An authenticated client inspects a token issued to that client. |
| `/oidc/token/revocation` | An authenticated client asks the issuer to revoke its token. |
| `/oidc/session/end` | A relying party starts provider logout. The browser can confirm sign-out and return to a registered destination. |

### Interactive sign-in and consent

The portal UI loads the current interaction by UID and renders the step returned by the server. The provider and interaction service bind the operation to the original browser and client. [Interaction state machine](../src/interactions/interactions.service.ts) [Controller](../src/interactions/interactions.controller.ts)

| Method and path | Access | Effect |
| --- | --- | --- |
| `POST /interaction/:uid/google/start` | Handler | Start Google sign-in for this interaction and obtain the upstream redirect. |
| `GET /interaction/:uid/google/complete` | Handler | Resume the interaction after the Google callback. |
| `POST /interaction/:uid/enterprise/discover` | Handler | Discover eligible organization identity providers for the submitted identity. |
| `POST /interaction/:uid/enterprise/start` | Handler | Start the selected enterprise sign-in flow. |
| `GET /interaction/:uid/enterprise/complete` | Handler | Resume the original interaction after enterprise authentication. |
| `GET /interaction/:uid/context` | Handler | Read the current client, required stage and available authentication methods. |
| `POST /interaction/:uid/password` | Handler | Verify the password and return the next required step. |
| `POST /interaction/:uid/totp/enroll` | Handler | Begin required TOTP enrollment and return the setup material. |
| `POST /interaction/:uid/totp/confirm` | Handler | Verify the first TOTP code and complete the pending enrollment. |
| `POST /interaction/:uid/totp/verify` | Handler | Verify an enrolled TOTP factor for this sign-in. |
| `POST /interaction/:uid/recovery` | Handler | Consume a recovery code and enter the restricted factor-recovery flow when applicable. |
| `POST /interaction/:uid/consent` | Handler | Record approval or denial of the client’s consent request. |
| `POST /interaction/:uid/abort` | Handler | Cancel the interaction and return control to the provider. |
| `POST /interaction/:uid/webauthn/options` | Handler | Generate a WebAuthn authentication challenge for the interaction. |
| `POST /interaction/:uid/webauthn/verify` | Handler | Verify the signed assertion and advance the sign-in. |

### Invitations, password reset and email verification

These browser flows use CSRF protection. Action links carry a single-use token. Forgot-password requests return the same acknowledgement for eligible and unknown accounts. [Credential service](../src/credentials/credentials.service.ts) [Controller](../src/credentials/public.controller.ts)

| Method and path | Access | Effect |
| --- | --- | --- |
| `GET /api/v1/security/csrf` | Handler | Obtain the CSRF token for subsequent browser mutations. |
| `POST /api/v1/invitations/accept` | Handler | Consume an invitation token and establish the invited user’s password. |
| `POST /api/v1/password/forgot` | Handler | Accept a reset request and defer eligibility and email delivery. |
| `POST /api/v1/password/reset` | Handler | Consume a reset token and set the new password. |
| `POST /api/v1/email/verify` | Handler | Consume an email action token for the specified verification purpose. |

### Google federation and account linking

Google sign-in and first-time signup have separate configuration flags. The callback resolves accounts by issuer and subject. An existing email collision requires explicit linking from the existing account. [Controller](../src/federation/google.controller.ts)

| Method and path | Access | Effect |
| --- | --- | --- |
| `GET /api/v1/auth/methods` | Handler | Discover the sign-in methods enabled for this installation. |
| `GET /api/v1/auth/google/callback` | Handler | Validate Google’s callback and resume the saved login or linking flow. |
| `GET /api/v1/me/identities` | Session | List external identities linked to the current account. |
| `POST /api/v1/me/identities/google` | Session | Initiate an explicit Google link for the signed-in account. |
| `DELETE /api/v1/me/identities/google` | Session | Remove the account’s Google link subject to account security checks. |

### Portal login and sessions

The portal is a confidential OIDC client. It keeps browser sign-in state server-side and can request step-up authentication before returning the user to the saved destination. [Controller](../src/portal/portal.controller.ts)

| Method and path | Access | Effect |
| --- | --- | --- |
| `GET /api/v1/portal/auth/start` | Handler | Start login or reauthentication and redirect to the authorization endpoint. |
| `GET /api/v1/portal/auth/callback` | Handler | Consume the callback, establish the portal session and redirect to the saved destination. |
| `GET /api/v1/portal/session` | Session + recovery allowed | Read the signed-in identity, permissions and recovery or authentication state. |
| `POST /api/v1/portal/logout` | Session + recovery allowed | End the portal session according to the requested logout scope. |

### Profile, security factors and devices

Account operations act on the current user. Sensitive changes have additional service-level authorization checks. A recovery session can enroll and confirm a replacement factor. [Account service](../src/users/account.service.ts) [Controller](../src/users/account.controller.ts)

| Method and path | Access | Effect |
| --- | --- | --- |
| `GET /api/v1/me` | Session | Read the current account’s profile and verification state. |
| `GET /api/v1/me/applications` | Session | Page through applications with a current OIDC grant for this account. |
| `PATCH /api/v1/me` | Session | Update the profile fields accepted by the account schema. |
| `POST /api/v1/me/password` | Session | Change the local password using the required authentication evidence. |
| `POST /api/v1/me/email-change` | Session | Request an email change and send verification to the proposed address. |
| `GET /api/v1/me/mfa` | Session | Inspect the account’s enrolled factors and MFA posture. |
| `POST /api/v1/me/mfa/totp/enroll` | Session + recovery allowed | Start TOTP enrollment and obtain the setup secret for the current attempt. |
| `POST /api/v1/me/mfa/totp/confirm` | Session + recovery allowed | Confirm the TOTP setup and obtain the resulting recovery material. |
| `DELETE /api/v1/me/mfa/totp` | Session | Remove the enrolled TOTP factor when account policy permits it. |
| `POST /api/v1/me/recovery-codes` | Session | Generate a replacement set of recovery codes and display them once. |
| `GET /api/v1/me/sessions` | Session | List active portal sessions with device and expiry information. |
| `DELETE /api/v1/me/sessions` | Session | Revoke all portal sessions belonging to the account. |
| `DELETE /api/v1/me/sessions/:id` | Session | Revoke the selected account session. |
| `POST /api/v1/me/mfa/webauthn/options` | Session | Create registration options for a new WebAuthn security key. |
| `POST /api/v1/me/mfa/webauthn/confirm` | Session | Verify the registration response and persist the new credential. |
| `DELETE /api/v1/me/mfa/webauthn/:id` | Session | Remove the selected WebAuthn credential from the account. |

## Applications and directories

An end user can own OIDC clients or organize them into workspaces. Organization clients belong to a tenant. System administrators operate a separate client directory. These are distinct ownership and permission boundaries.

### Personal workspaces

Workspaces group a user’s registered applications. A personal client can also exist independently of a workspace. [Controller](../src/clients/workspaces.controller.ts)

| Method and path | Access | Effect |
| --- | --- | --- |
| `GET /api/v1/me/workspaces` | Session | List the current user’s workspaces with pagination. |
| `POST /api/v1/me/workspaces` | Session | Create a workspace for the current user. |

### Personal OIDC applications

The caller manages their own applications. The list can be narrowed by workspace. Client policy and secret changes affect subsequently accepted grants and tokens. [Controller](../src/clients/personal-clients.controller.ts)

| Method and path | Access | Effect |
| --- | --- | --- |
| `GET /api/v1/me/clients` | Session | List client registrations visible in this directory. |
| `GET /api/v1/me/clients/:id` | Session | Read the client’s registration metadata and policies. |
| `GET /api/v1/me/clients/:id/summary` | Session | Read a client-level summary of application usage and access. |
| `GET /api/v1/me/clients/:id/users` | Session | Page through users associated with the client. |
| `DELETE /api/v1/me/clients/:id/users/:userId` | Session | Revoke one user’s access to this application. |
| `POST /api/v1/me/clients/:id/revoke-all` | Session | Revoke all user access for the selected application. |
| `GET /api/v1/me/clients/:id/activity` | Session | Inspect the application’s paginated activity history. |
| `POST /api/v1/me/clients` | Session | Register a client with its redirect URIs and authentication policy. |
| `PUT /api/v1/me/clients/:id` | Session | Update client metadata and policy using the submitted version. |
| `PATCH /api/v1/me/clients/:id/status` | Session | Enable or disable the client. |
| `POST /api/v1/me/clients/:id/secret` | Session | Rotate the client secret and return the new secret for one-time display. |

### Administrative OIDC registrations

Operators manage clients through the internal directory. Write operations require the applicable client permission and recent authentication. [Client access service](../src/clients/client-access.service.ts) [Controller](../src/clients/clients.controller.ts)

| Method and path | Access | Effect |
| --- | --- | --- |
| `GET /api/v1/internal/clients` | `clients:write` + MFA | List client registrations visible in this directory. |
| `GET /api/v1/internal/clients/:id` | `clients:write` + MFA | Read the client’s registration metadata and policies. |
| `GET /api/v1/internal/clients/:id/summary` | `clients:write` + MFA | Read a client-level summary of application usage and access. |
| `GET /api/v1/internal/clients/:id/users` | `clients:write` + MFA | Page through users associated with the client. |
| `DELETE /api/v1/internal/clients/:id/users/:userId` | `clients:write` + MFA + Fresh | Revoke one user’s access to this application. |
| `POST /api/v1/internal/clients/:id/revoke-all` | `clients:write` + MFA + Fresh | Revoke all user access for the selected application. |
| `GET /api/v1/internal/clients/:id/activity` | `clients:write` + MFA | Inspect the application’s paginated activity history. |
| `POST /api/v1/internal/clients` | `clients:write` + MFA + Fresh | Register a client with its redirect URIs and authentication policy. |
| `PUT /api/v1/internal/clients/:id` | `clients:write` + MFA + Fresh | Update client metadata and policy using the submitted version. |
| `PATCH /api/v1/internal/clients/:id/status` | `clients:write` + MFA + Fresh | Enable or disable the client. |
| `POST /api/v1/internal/clients/:id/secret` | `clients:write` + MFA + Fresh | Rotate the client secret and return the new secret for one-time display. |

### Organization membership, domains and identity connections

The service checks organization membership and role for the selected tenant. Domain verification uses DNS TXT proof. Enable an enterprise OIDC connection after successful verification. SAML configuration can be saved as a draft, but SAML verification and activation are currently unsupported. [Organization service](../src/organizations/organizations.service.ts) [Controller](../src/organizations/organizations.controller.ts)

| Method and path | Access | Effect |
| --- | --- | --- |
| `GET /api/v1/me/organizations` | Session | List organizations to which the current user belongs. |
| `POST /api/v1/me/organizations` | Session + MFA | Create an organization and establish its initial ownership. |
| `POST /api/v1/org-invitations/accept` | Session | Accept a pending organization invitation using its token. |
| `GET /api/v1/orgs/:orgId` | Session | Read details of an organization visible to the caller. |
| `PATCH /api/v1/orgs/:orgId` | Session + MFA + Fresh | Update organization settings with the required membership role. |
| `GET /api/v1/orgs/:orgId/members` | Session | List members of the organization. |
| `PATCH /api/v1/orgs/:orgId/members/:memberId` | Session + MFA + Fresh | Change a member’s role or other supported membership attributes. |
| `DELETE /api/v1/orgs/:orgId/members/:memberId` | Session + MFA + Fresh | Remove a member subject to the organization’s last-owner rules. |
| `GET /api/v1/orgs/:orgId/invitations` | Session | List invitations and their current state. |
| `POST /api/v1/orgs/:orgId/invitations` | Session + MFA + Fresh | Invite a user to join with the selected organization role. |
| `DELETE /api/v1/orgs/:orgId/invitations/:invitationId` | Session + MFA + Fresh | Revoke an outstanding organization invitation. |
| `GET /api/v1/orgs/:orgId/clients` | Session | List OIDC clients registered to the organization. |
| `GET /api/v1/orgs/:orgId/clients/:clientId` | Session | Inspect an organization client’s metadata. |
| `POST /api/v1/orgs/:orgId/clients` | Session + MFA + Fresh | Register an OIDC application under the organization. |
| `PUT /api/v1/orgs/:orgId/clients/:clientId` | Session + MFA + Fresh | Update an organization application’s metadata and policy. |
| `PATCH /api/v1/orgs/:orgId/clients/:clientId/status` | Session + MFA + Fresh | Enable or disable an organization application. |
| `POST /api/v1/orgs/:orgId/clients/:clientId/secret` | Session + MFA + Fresh | Rotate the organization client’s secret and return the new value once. |
| `GET /api/v1/orgs/:orgId/domains` | Session | List domain claims and verification status. |
| `POST /api/v1/orgs/:orgId/domains` | Session + MFA + Fresh | Register a domain claim and obtain the ownership challenge. |
| `POST /api/v1/orgs/:orgId/domains/:domainId/verify` | Session + MFA + Fresh | Verify the DNS TXT record and update the domain’s verification state. |
| `GET /api/v1/orgs/:orgId/idp-connections` | Session | List enterprise identity-provider connections. |
| `POST /api/v1/orgs/:orgId/idp-connections` | Session + MFA + Fresh | Save a new enterprise connection configuration. |
| `PUT /api/v1/orgs/:orgId/idp-connections/:connectionId` | Session + MFA + Fresh | Edit a connection’s provider details and configuration. |
| `POST /api/v1/orgs/:orgId/idp-connections/:connectionId/verify` | Session + MFA + Fresh | Initiate the upstream verification flow for an eligible OIDC connection. |
| `POST /api/v1/orgs/:orgId/idp-connections/:connectionId/activate` | Session + MFA + Fresh | Make a verified provider connection available for organization sign-in. |
| `POST /api/v1/orgs/:orgId/idp-connections/:connectionId/disable` | Session + MFA + Fresh | Disable the connection for future enterprise sign-ins. |
| `GET /api/v1/orgs/:orgId/scim-connectors` | Session | List the organization’s SCIM connectors. |
| `POST /api/v1/orgs/:orgId/scim-connectors` | Session + MFA + Fresh | Issue an organization-scoped directory connector and its bearer token. |
| `DELETE /api/v1/orgs/:orgId/scim-connectors/:connectorId` | Session + MFA + Fresh | Revoke a directory connector’s access. |
| `GET /api/v1/orgs/:orgId/audit/events` | Session | Read audit events for this organization. |

### Enterprise identity callback

The enterprise service maintains the originating organization, connection and transaction. It completes provider verification or resumes the user interaction for sign-in. [Controller](../src/organizations/enterprise-idp.controller.ts)

| Method and path | Access | Effect |
| --- | --- | --- |
| `GET /api/v1/auth/enterprise/callback` | Handler | Handle the upstream identity provider callback and redirect to the saved flow. |

### SCIM directory provisioning

The directory client sends an organization-scoped connector bearer token. The service checks connector scopes and resource ownership. Paged lists, supported filters and version checks let a directory synchronize incrementally. [SCIM service](../src/organizations/scim.service.ts) [Controller](../src/organizations/scim.controller.ts)

| Method and path | Access | Effect |
| --- | --- | --- |
| `GET /scim/v2/:orgId/ServiceProviderConfig` | Handler | Discover supported SCIM capabilities and authentication scheme. |
| `GET /scim/v2/:orgId/ResourceTypes` | Handler | Discover the User and Group resource types. |
| `GET /scim/v2/:orgId/Schemas` | Handler | Retrieve the schemas that describe supported resources. |
| `GET /scim/v2/:orgId/Users` | Handler | List provisioned SCIM users with supported filters and pagination. |
| `GET /scim/v2/:orgId/Users/:id` | Handler | Read a single user resource within the connector’s organization. |
| `POST /scim/v2/:orgId/Users` | Handler | Create a SCIM user and the corresponding organization link. |
| `PATCH /scim/v2/:orgId/Users/:id` | Handler | Apply supported changes to the user resource, including active state. |
| `DELETE /scim/v2/:orgId/Users/:id` | Handler | Deprovision the organization’s SCIM user link and membership access. |
| `GET /scim/v2/:orgId/Groups` | Handler | List SCIM groups visible to the connector. |
| `GET /scim/v2/:orgId/Groups/:id` | Handler | Read a group and its membership representation. |
| `POST /scim/v2/:orgId/Groups` | Handler | Create a directory group. |
| `PUT /scim/v2/:orgId/Groups/:id` | Handler | Replace the group’s supported attributes and membership. |
| `PATCH /scim/v2/:orgId/Groups/:id` | Handler | Apply supported partial group or membership changes. |
| `DELETE /scim/v2/:orgId/Groups/:id` | Handler | Remove the directory group from this organization. |

## Administration and audit

Portal roles accumulate permissions. Support can inspect users and request recovery. Security administrators can approve recovery and manage roles. Client, settings, marketing and finance roles govern their own domains. Non-profile administrative permissions require MFA. [Role mapping](../src/authorization/access.guard.ts)

### User lifecycle, reviewed recovery and audit

Operators can inspect accounts before deciding whether to revoke a session, request recovery or suspend a user. Ordinary manual recovery requires two independent security-administrator approvals and enforces a 24-hour hold before ordinary completion. Emergency completion is a distinct super-admin operation. [Administration service](../src/users/admin.service.ts) [Controller](../src/users/admin.controller.ts)

| Method and path | Access | Effect |
| --- | --- | --- |
| `GET /api/v1/internal/overview` | Session + MFA | Read the operator dashboard with account, session and activity summaries. |
| `GET /api/v1/internal/policies` | Session + MFA | Inspect the installation’s identity and access policies. |
| `GET /api/v1/internal/super-admin/status` | Session + MFA | Check the current super-admin bootstrap or assignment status. |
| `POST /api/v1/internal/super-admin/bootstrap` | `roles:write` + MFA + Fresh | Bootstrap super-admin access when the service’s eligibility checks pass. |
| `GET /api/v1/internal/users` | `users:read` + MFA | Search and paginate the user directory. |
| `GET /api/v1/internal/users/:id` | `users:read` + MFA | Inspect a user’s identity, applications, factors and session details. |
| `DELETE /api/v1/internal/users/:id/sessions` | `users:suspend` + MFA + Fresh | Revoke all portal sessions for the selected user. |
| `DELETE /api/v1/internal/users/:id/sessions/:sessionId` | `users:suspend` + MFA + Fresh | Revoke a particular session for that user. |
| `DELETE /api/v1/internal/users/:id/applications/:clientId` | `users:suspend` + MFA + Fresh | Revoke the user’s grant for a specific application. |
| `POST /api/v1/internal/users/:id/password-reset` | `users:suspend` + MFA + Fresh | Trigger the eligible user’s password reset workflow. |
| `POST /api/v1/internal/users/invitations` | `users:invite` + MFA + Fresh | Issue a platform invitation with the selected roles. |
| `GET /api/v1/internal/invitations` | `users:read` + MFA | List invitations and delivery or acceptance state. |
| `DELETE /api/v1/internal/invitations/:id` | `users:invite` + MFA + Fresh | Cancel an outstanding platform invitation. |
| `POST /api/v1/internal/invitations/:id/resend` | `users:invite` + MFA + Fresh | Reissue delivery for an eligible invitation. |
| `GET /api/v1/internal/sessions` | `users:read` + MFA | Search or paginate the system-wide session directory. |
| `DELETE /api/v1/internal/sessions/:id` | `users:suspend` + MFA + Fresh | Revoke a session from the global directory. |
| `POST /api/v1/internal/users/:id/email-verification` | `users:invite` + MFA + Fresh | Dispatch email verification for the selected account. |
| `PATCH /api/v1/internal/users/:id/status` | `users:suspend` + MFA + Fresh | Suspend or reactivate a user. |
| `PUT /api/v1/internal/roles/:userId/:role` | `roles:write` + MFA + Fresh | Grant a platform role to the selected user. |
| `DELETE /api/v1/internal/roles/:userId/:role` | `roles:write` + MFA + Fresh | Remove a platform role from the selected user. |
| `POST /api/v1/internal/users/:id/recovery` | `recovery:request` + MFA + Fresh | Open a reviewed factor-recovery case with its evidence reference. |
| `GET /api/v1/internal/recoveries` | `recovery:request` + MFA | List recovery cases and their review state. |
| `POST /api/v1/internal/recoveries/:id/approvals` | `recovery:approve` + MFA + Fresh | Record an eligible independent administrator’s approval. |
| `DELETE /api/v1/internal/recoveries/:id` | `recovery:request` + MFA + Fresh | Cancel an eligible recovery case. |
| `POST /api/v1/internal/recoveries/:id/complete` | `recovery:approve` + MFA + Fresh | Complete an approved case after its hold and current-state checks pass. |
| `POST /api/v1/internal/recoveries/:id/emergency-complete` | `system:super_admin` + MFA + Fresh | Use the separate emergency completion path for an eligible case. |
| `GET /api/v1/internal/audit` | `audit:read` + MFA | Filter and paginate recorded audit events. |
| `GET /api/v1/internal/audit/export` | `audit:read` + MFA | Export audit events for the selected filter and page. |

## Billing and finance

Billing accounts belong to a person or an organization. The account determines which wallet, purchase history, quota and offers a customer sees. A plan or add-on purchase starts with a quote. Creating an order reserves the applicable wallet contribution and records the remaining transfer amount. Payment matching, settlement and later refunds each have their own records. [Commerce](../src/billing/commerce.service.ts) · [Ledger](../src/billing/ledger.service.ts) · [Quota policy](../src/billing/quota.service.ts)

The bundled catalog includes Free, Pro, Business and Enterprise plans. Prices, billing cycles, quota buckets and eligible add-ons come from the published catalog. Clients should read the catalog and quote response before displaying a final amount. [Catalog and proration rules](../src/billing/catalog.ts)

### Catalog and promotional placements

Public pages can show current VND prices, included limits and promotions. Placement, locale, dismissal and coupon eligibility influence which banners a visitor sees. [Controller](../src/billing/billing.controller.ts)

| Method and path | Access | Effect |
| --- | --- | --- |
| `GET /api/v1/public/plans` | Handler | Read the published plan catalog, quota limits and purchasable add-ons. |
| `GET /api/v1/public/banners` | Handler | Read active promotional banners for the requested placement and locale. |

### Subscription, checkout, wallet and payouts

The service checks access to the specified billing account. A quote records the commercial terms and expiry. A wallet top-up funds the account, while an order purchases the quoted item. Withdrawals use a beneficiary and an account-specific policy. [Withdrawals](../src/billing/withdrawals.service.ts) · [Refunds](../src/billing/refunds.service.ts) [Controller](../src/billing/billing.controller.ts)

| Method and path | Access | Effect |
| --- | --- | --- |
| `GET /api/v1/me/billing/accounts` | Session | List the billing accounts the signed-in user can access. |
| `POST /api/v1/me/banners/:id/dismiss` | Session | Record the viewer’s dismissal of a promotional banner. |
| `GET /api/v1/billing/accounts/:id/subscription` | Session | Read the account’s effective subscription and renewal state. |
| `PATCH /api/v1/billing/accounts/:id/subscription/renewal-preference` | Session | Change the subscription’s automatic renewal preference. |
| `POST /api/v1/billing/accounts/:id/subscription/schedule-change` | Session | Schedule an eligible subscription change. |
| `GET /api/v1/billing/accounts/:id/review-cases/:caseId` | Session | Inspect a payment review case associated with this account. |
| `GET /api/v1/billing/accounts/:id/usage` | Session | Read usage and limits for the account’s quota buckets. |
| `GET /api/v1/billing/accounts/:id/usage/:bucket/offers` | Session | Get upgrade or add-on offers for one quota bucket. |
| `GET /api/v1/billing/accounts/:id/wallet` | Session | Read the wallet balance and available funds. |
| `GET /api/v1/billing/accounts/:id/wallet/entries` | Session | Page through ledger entries for the wallet. |
| `POST /api/v1/billing/accounts/:id/quotes` | Session | Price a purchase and calculate coupon, wallet contribution and transfer amounts. |
| `POST /api/v1/billing/accounts/:id/orders` | Session | Create an order from a quote and obtain its payment instructions. |
| `POST /api/v1/billing/accounts/:id/topups` | Session | Request a quote specifically for adding funds to the wallet. |
| `GET /api/v1/billing/accounts/:id/orders` | Session | List account orders with their current payment state. |
| `GET /api/v1/billing/accounts/:id/orders/:orderId` | Session | Read an order, amounts and settlement or receipt details. |
| `GET /api/v1/billing/accounts/:id/orders/:orderId/qr.png` | Session | Fetch a same-origin VietQR PNG for a payable order. |
| `POST /api/v1/billing/accounts/:id/orders/:orderId/cancel` | Session | Cancel an eligible unpaid order and release applicable holds. |
| `GET /api/v1/billing/accounts/:id/refunds` | Session | List refund requests for the billing account. |
| `POST /api/v1/billing/accounts/:id/refunds` | Session | Submit a refund request for review. |
| `GET /api/v1/billing/accounts/:id/bank-accounts` | Session | List registered payout beneficiaries and their verification status. |
| `POST /api/v1/billing/accounts/:id/bank-accounts` | Session + MFA + Fresh | Register a bank beneficiary for subsequent verification. |
| `DELETE /api/v1/billing/accounts/:id/bank-accounts/:bankAccountId` | Session + MFA + Fresh | Revoke an eligible bank beneficiary. |
| `GET /api/v1/billing/accounts/:id/withdrawals/policy` | Session | Read the applicable withdrawal policy and limits. |
| `GET /api/v1/billing/accounts/:id/withdrawals` | Session | List the account’s withdrawal requests. |
| `GET /api/v1/billing/accounts/:id/withdrawals/:withdrawalId` | Session | Inspect a withdrawal’s amount, status and progress. |
| `POST /api/v1/billing/accounts/:id/withdrawals` | Session + MFA + Fresh | Request a withdrawal against available wallet funds. |
| `POST /api/v1/billing/accounts/:id/withdrawals/:withdrawalId/cancel` | Session | Cancel an eligible owner-initiated withdrawal and release its hold. |

### SePay payment intake

The endpoint verifies the configured SePay authentication method. The service tracks incoming bank evidence and processing state so redelivery and conflicting evidence can be reviewed. [SePay service](../src/billing/sepay.service.ts) [Controller](../src/billing/billing.controller.ts)

| Method and path | Access | Effect |
| --- | --- | --- |
| `POST /api/v1/payments/sepay/webhook` | Handler | Receive a bank transfer notification, authenticate it, record the event and attempt settlement against its payment reference. |

### Finance review and reconciliation

Reviewers validate evidence, approvers decide whether to release funds, and operators track transfers and reconcile them. Operations check the current queue state as well as role permissions. [Finance operations](../src/billing/withdrawals.service.ts) · [Refund review](../src/billing/refunds.service.ts) [Controller](../src/billing/billing.controller.ts)

| Method and path | Access | Effect |
| --- | --- | --- |
| `GET /api/v1/internal/billing/coupons` | `billing:read` + MFA | List coupon definitions for promotion management. |
| `POST /api/v1/internal/billing/coupons` | `billing:catalog` + MFA + Fresh | Create a coupon with its discount and eligibility rules. |
| `GET /api/v1/internal/billing/banners` | `billing:read` + MFA | List promotional banners, including managed placements. |
| `POST /api/v1/internal/billing/banners` | `billing:banners` + MFA + Fresh | Create a banner with its audience, placement and schedule. |
| `PUT /api/v1/internal/billing/banners/:id` | `billing:banners` + MFA + Fresh | Update the selected banner’s content or publication settings. |
| `GET /api/v1/internal/billing/review-cases` | `billing:read` + MFA | List payment or reconciliation cases that need investigation. |
| `POST /api/v1/internal/billing/review-cases/:caseId/resolve` | `billing:reconcile` + MFA + Fresh | Record a resolution for an eligible review case. |
| `POST /api/v1/internal/billing/wallets/:billingAccountId/reconcile` | `billing:reconcile` + MFA | Compare a billing wallet with its ledger and report reconciliation results. |
| `POST /api/v1/internal/billing/lifecycle/run` | `billing:reconcile` + MFA | Run scheduled commerce lifecycle processing on demand. |
| `GET /api/v1/internal/billing/sepay/webhook-conflicts` | `billing:reconcile` + MFA + Fresh | List SePay deliveries with conflicting evidence. |
| `GET /api/v1/internal/billing/sepay/webhook-conflicts/:id` | `billing:reconcile` + MFA + Fresh | Inspect evidence retained for a particular webhook conflict. |
| `POST /api/v1/internal/billing/sepay/process-pending` | `billing:reconcile` + MFA | Retry recorded SePay deliveries that are pending processing. |
| `POST /api/v1/internal/billing/sepay/sync` | `billing:reconcile` + MFA | Synchronize bank transactions through the configured SePay API. |
| `GET /api/v1/internal/billing/refunds` | `billing:read` + MFA | List refund requests in the finance queue. |
| `POST /api/v1/internal/billing/refunds/:refundId/verify` | `billing:review` + MFA | Verify refund evidence and amounts for the next review stage. |
| `POST /api/v1/internal/billing/refunds/:refundId/approve` | `billing:approve_refund` + MFA + Fresh | Approve an eligible refund and advance settlement. |
| `POST /api/v1/internal/billing/refunds/:refundId/reject` | `billing:approve_refund` + MFA + Fresh | Reject a refund and record the decision. |
| `POST /api/v1/internal/billing/refunds/:refundId/confirm-payout` | `billing:reconcile` + MFA + Fresh | Confirm the external payout for a refund that requires bank settlement. |
| `GET /api/v1/internal/billing/bank-accounts/pending` | `withdrawals:review` + MFA | List beneficiaries awaiting verification. |
| `POST /api/v1/internal/billing/bank-accounts/:bankAccountId/verify` | `withdrawals:review` + MFA + Fresh | Record the verification decision for the selected beneficiary. |
| `GET /api/v1/internal/billing/withdrawals` | `billing:read` + MFA | List withdrawal requests across billing accounts. |
| `POST /api/v1/internal/billing/withdrawals/:withdrawalId/review` | `withdrawals:review` + MFA | Review the withdrawal and record the outcome of the evidence check. |
| `POST /api/v1/internal/billing/withdrawals/:withdrawalId/approve` | `withdrawals:approve` + MFA + Fresh | Approve an eligible reviewed withdrawal for payout. |
| `POST /api/v1/internal/billing/withdrawals/:withdrawalId/reject` | `withdrawals:review` + MFA + Fresh | Reject the withdrawal and process the corresponding wallet hold. |
| `POST /api/v1/internal/billing/withdrawals/:withdrawalId/begin-transfer` | `withdrawals:pay` + MFA + Fresh | Begin the transfer stage for an approved payout. |
| `GET /api/v1/internal/billing/withdrawals/:withdrawalId/transfer-details` | `withdrawals:pay` + MFA + Fresh | Retrieve payout details during the authorized transfer workflow. |
| `POST /api/v1/internal/billing/withdrawals/:withdrawalId/submit-reference` | `withdrawals:pay` + MFA + Fresh | Record the bank transfer reference as evidence of submission. |
| `POST /api/v1/internal/billing/withdrawals/:withdrawalId/reconcile` | `withdrawals:reconcile` + MFA + Fresh | Reconcile the transfer with its payment evidence and wallet state. |
| `POST /api/v1/internal/billing/withdrawals/:withdrawalId/return` | `withdrawals:reconcile` + MFA + Fresh | Record a returned payout and apply its corresponding wallet adjustment. |

## Messaging and integrations

The API writes durable work for mail and notifications. The frontend uses the inbox stream for updates. AI, Telegram and MCP each have a separate configuration and authorization model.

### Inbox, unread state and streaming

An outbox queues deliveries to recipient inboxes. Per-user sequence numbers let clients catch up after reconnecting. The stream periodically checks the session, and list and read operations remain available independently. [Delivery and read state](../src/notifications/notifications.service.ts) [Controller](../src/notifications/notifications.controller.ts)

| Method and path | Access | Effect |
| --- | --- | --- |
| `GET /api/v1/me/notifications` | Session | Page through the signed-in user's inbox. Filter by scope (personal, organization or internal), organization ID or category, or show only unread messages. |
| `GET /api/v1/me/notifications/unread-count` | Session | Get the unread count and newest sequence for the signed-in account. |
| `GET /api/v1/me/notifications/stream` | Session | Stream inbox events over server-sent events and resume from a sequence. |
| `GET /api/v1/me/notifications/:id` | Session | Read one notification and its associated action or account link. |
| `POST /api/v1/me/notifications/:id/read` | Session | Mark the selected notification as read. |
| `POST /api/v1/me/notifications/read-through` | Session | Mark eligible messages as read through the supplied sequence. |

### Transactional mail worker

Invitations, password resets, verification and security notifications create durable outbox jobs. The dedicated mail process claims jobs with leases, renders a message and attempts SMTP delivery. Recoverable failures are retried. Queue limits protect admission, and retention governs how long completed records remain. SMTP delivery is at least once, so a retry after an ambiguous acknowledgement can deliver the same email twice. The account action token remains single-use.

Configure the sender and SMTP transport, build the API, then use the separate worker entry point in an environment intended to send mail. Google OAuth and Gmail SMTP use independent credentials. [Outbox](../src/mail/mail.service.ts) · [Worker](../src/mail/mail-worker.service.ts) · [Mail setup](operations.md#gmail-and-google-login)

### Assistant availability and chat

The service uses route-aware project knowledge and a configured OpenAI-compatible provider. It accounts for usage by subject and can limit anonymous, signed-in and global consumption. Chat mutations use the browser protections. [Assistant service](../src/ai/ai-assistant.service.ts) [Controller](../src/ai/ai.controller.ts)

| Method and path | Access | Effect |
| --- | --- | --- |
| `GET /api/v1/ai/status` | Handler | Report whether the assistant is available for this visitor, route and locale. |
| `POST /api/v1/ai/chat` | Handler | Return a complete assistant reply for a submitted conversation. |
| `POST /api/v1/ai/chat/stream` | Handler | Stream the assistant response incrementally to the chat client. |

### Assistant operations

Operators inspect provider availability, model selection, usage and subject controls. Configuration responses mask API credentials. [Controller](../src/ai/ai.controller.ts)

| Method and path | Access | Effect |
| --- | --- | --- |
| `GET /api/v1/internal/ai/dashboard` | Session + MFA | Read assistant configuration status, usage metrics and subject activity. |
| `PUT /api/v1/internal/ai/config` | `roles:write` + MFA | Save provider, model and quota configuration. |
| `POST /api/v1/internal/ai/test` | `roles:write` + MFA | Test connectivity with the configured or submitted provider settings. |
| `POST /api/v1/internal/ai/models` | `roles:write` + MFA | Retrieve available models from the selected compatible provider. |
| `POST /api/v1/internal/ai/subjects/control` | `roles:write` + MFA | Apply per-subject usage controls such as blocking or resetting a daily quota. |

### Telegram update delivery

The bot supports configured webhook or polling operation. Webhook delivery checks its configured secret. The bot service checks permitted chats and operator identity before executing administrative actions. [Bot service](../src/telegram/telegram-bot.service.ts) [Controller](../src/telegram/telegram.controller.ts)

| Method and path | Access | Effect |
| --- | --- | --- |
| `POST /api/v1/telegram/webhook` | Handler | Accept a Telegram update and dispatch it through the configured bot workflow. |

### Telegram configuration and alerts

Operators configure the bot, allowed destinations and alert settings, then test delivery before relying on the channel. [Controller](../src/telegram/telegram.controller.ts)

| Method and path | Access | Effect |
| --- | --- | --- |
| `GET /api/v1/internal/telegram/config` | Session + MFA | Read bot configuration, delivery state and masked credential status. |
| `POST /api/v1/internal/telegram/verify-token` | `system:super_admin` + MFA | Verify that the submitted bot credential identifies a usable bot. |
| `PUT /api/v1/internal/telegram/config` | `system:super_admin` + MFA | Update bot settings, destinations, credentials and alert preferences. |
| `POST /api/v1/internal/telegram/test-message` | `system:super_admin` + MFA | Send a test message to a configured or selected chat. |
| `POST /api/v1/internal/telegram/rotate-secret` | `system:super_admin` + MFA | Rotate the secret used to authenticate incoming webhook deliveries. |

The bot’s command menu exposes the following workflows. Availability depends on the configured bot identity and chat authorization. [Command definitions](../src/telegram/telegram-bot.service.ts)

| Workflow | Commands and outcomes |
| --- | --- |
| Orientation and monitoring | `/start` opens the menu, `/whoami` identifies the chat and linked operator, `/overview` summarizes IAM activity, `/audit` reads recent events and `/health` checks service health. |
| People and roles | `/users` searches accounts, `/user` inspects one, `/invite` issues an invitation, `/suspend` and `/unsuspend` change account status, and `/role` adds or removes a role. |
| Sessions, applications and recovery | `/sessions` lists sessions, `/revoke_session` ends one, `/clients` opens application controls, `/recoveries` lists cases, `/approve` invokes the emergency recovery workflow and `/mcp` opens MCP token management. |
| AI monitoring | `/ai` reports configuration, `/ai_stats` shows usage and `/ai_test` checks the provider connection. |
| AI administration | `/ai_on` and `/ai_off` toggle availability. `/ai_url`, `/ai_model` and `/ai_key` configure the provider. `/ai_quota` configures limits, `/ai_reset` resets subject usage, and `/ai_block` or `/ai_unblock` changes subject access. |

### MCP discovery, OAuth and transport

MCP clients discover a protected resource, register or identify an OAuth client, obtain user consent and present a bearer token when calling the stateless JSON-RPC endpoint. MCP OAuth uses its own authorization server and PKCE. [OAuth flow](../src/mcp/mcp-oauth.service.ts) · [Protocol dispatcher](../src/mcp/mcp-protocol.service.ts) [Controller](../src/mcp/mcp.controller.ts)

| Method and path | Access | Effect |
| --- | --- | --- |
| `GET /.well-known/oauth-protected-resource` | Handler | Discover protected-resource metadata from the origin root. |
| `GET /.well-known/oauth-protected-resource/mcp` | Handler | Discover protected-resource metadata for the MCP resource path. |
| `GET /.well-known/oauth-authorization-server` | Handler | Discover MCP authorization-server metadata at the origin root. |
| `GET /.well-known/oauth-authorization-server/mcp/oauth` | Handler | Read OAuth authorization-server metadata using the path-inserted discovery URL. |
| `GET /.well-known/openid-configuration/mcp/oauth` | Handler | Read MCP issuer metadata using the path-inserted OpenID discovery URL. |
| `GET /mcp/oauth/.well-known/oauth-authorization-server` | Handler | Read the authorization-server metadata alias beneath the MCP issuer path. |
| `GET /mcp/oauth/.well-known/openid-configuration` | Handler | Read the OpenID discovery alias beneath the MCP issuer path. |
| `POST /mcp/oauth/register` | Handler | Dynamically register an MCP OAuth client and its redirect configuration. |
| `GET /mcp/oauth/authorize` | Handler | Start an MCP authorization request and continue through browser consent. |
| `POST /mcp/oauth/token` | Handler | Exchange supported OAuth grants for MCP tokens with client and PKCE validation as applicable. |
| `POST /mcp/oauth/revoke` | Handler | Revoke an OAuth token submitted to the MCP authorization server. |
| `POST /mcp` | Handler | Execute a JSON-RPC request or notification using an authorized bearer token. |
| `GET /mcp` | Handler | Return the supported transport methods to an authenticated GET caller (405). |
| `DELETE /mcp` | Handler | Acknowledge a stateless transport close with 204. |

### Personal MCP consent and tokens

The consent page shows the pending client and scope request. An account holder can approve or deny it and manage personal access tokens independently. [Token service](../src/mcp/mcp-tokens.service.ts) [Controller](../src/mcp/mcp.controller.ts)

| Method and path | Access | Effect |
| --- | --- | --- |
| `GET /api/v1/me/mcp/oauth/requests/:id` | `profile` | Read a pending OAuth request for the consent screen. |
| `POST /api/v1/me/mcp/oauth/decision` | `profile` | Approve or deny the pending request and continue the client redirect. |
| `GET /api/v1/me/mcp/info` | `profile` | Read server details and the available scope catalog for this audience. |
| `GET /api/v1/me/mcp/tokens` | `profile` | List issued tokens and their management metadata. |
| `POST /api/v1/me/mcp/tokens` | `profile` | Issue a token with permitted scopes and reveal its value once. |
| `DELETE /api/v1/me/mcp/tokens/:id` | `profile` | Revoke the specified token for this audience. |
| `POST /api/v1/me/mcp/playground` | `profile` | Run a supported playground request within the caller’s authorized scope. |

### Administrative MCP tokens

Internal tools operate within the token’s audience, scopes and the current operator’s platform permissions. Personal and internal token management have separate routes. [Scope catalog](../src/mcp/mcp-scopes.ts) [Controller](../src/mcp/mcp.controller.ts)

| Method and path | Access | Effect |
| --- | --- | --- |
| `GET /api/v1/internal/mcp/info` | Session + MFA | Read server details and the available scope catalog for this audience. |
| `GET /api/v1/internal/mcp/tokens` | Session + MFA | List issued tokens and their management metadata. |
| `POST /api/v1/internal/mcp/tokens` | Session + MFA + Fresh | Issue a token with permitted scopes and reveal its value once. |
| `DELETE /api/v1/internal/mcp/tokens/:id` | Session + MFA + Fresh | Revoke the specified token for this audience. |
| `POST /api/v1/internal/mcp/playground` | Session + MFA | Run a supported playground request within the caller’s authorized scope. |

The protocol supports initialization, ping, listing and calling tools, listing and reading resources, and listing and retrieving prompts. The server filters the catalog for the caller. [Tool definitions, resources and prompt templates](../src/mcp/mcp-protocol.service.ts)

| Tool family | Available operations |
| --- | --- |
| Personal account | `ksso_me_profile` reads identity and factor posture. `ksso_me_sessions` lists devices and `ksso_me_revoke_session` ends a selected session. |
| Personal applications | `ksso_me_workspaces` and `ksso_me_clients` list owned registrations. `ksso_me_client_summary` and `ksso_me_client_users` inspect one application. `ksso_me_revoke_client_user` removes a user’s access. |
| Internal identity | `ksso_get_overview`, `ksso_list_users`, `ksso_get_user_360`, `ksso_list_invitations` and `ksso_list_recoveries` expose administrative views. |
| Internal sessions and clients | `ksso_list_sessions`, `ksso_list_clients`, `ksso_get_client_summary` and `ksso_list_client_users` inspect access. `ksso_revoke_session` and `ksso_revoke_client_user` perform scoped revocations. |
| Audit and diagnostics | `ksso_list_audit_events`, `ksso_get_policies` and `ksso_get_health` read event history, policy and service health. |

Personal resources include `ksso://me/account` for identity and factor posture and `ksso://me/oidc-guide` for the caller’s workspaces and app integration settings. Internal resources expose an IAM snapshot at `ksso://overview/posture`, issuer metadata at `ksso://oidc/discovery`, the role matrix at `ksso://policies/rbac` and runtime diagnostics at `ksso://health/diagnostics`.

MCP clients can also retrieve prompt templates. Personal clients can use `my-security-checkup` to review their factors and sessions or `my-app-oidc-setup` for a registered client. Internal clients can request `security-posture-brief` for an installation overview, `investigate-user-risk` for a selected user or `oidc-client-integration` for a selected OIDC registration.

## Public information and operations

Public responses expose a defined projection of published settings. Operator-only endpoints and CLI commands manage drafts, diagnostics, maintenance and recovery.

### Published contact and business settings

The service returns an allowlisted public view. A published version can be cached with an ETag. Fallback data is served without caching. [Controller](../src/settings/general-settings.controller.ts)

| Method and path | Access | Effect |
| --- | --- | --- |
| `GET /api/v1/public/settings/general` | Handler | Read public business details, verified support channels, hours and publication metadata. |

### Settings review and publication

Editors maintain a versioned draft. Changing protected contact fields can require re-verification before publication. Public pages consume the published version. [Settings service](../src/settings/general-settings.service.ts) [Controller](../src/settings/general-settings.controller.ts)

| Method and path | Access | Effect |
| --- | --- | --- |
| `GET /api/v1/internal/settings/general` | `general_settings:read` + MFA | Read the draft, published version and version history. |
| `GET /api/v1/internal/settings/general/draft` | `general_settings:read` + MFA | Retrieve the active draft for editing. |
| `PUT /api/v1/internal/settings/general/draft` | `general_settings:write` + MFA | Save the submitted draft with version or revision checks. |
| `POST /api/v1/internal/settings/general/verify` | `general_settings:write` + MFA + Fresh | Record verification for eligible support contact fields. |
| `POST /api/v1/internal/settings/general/publish` | `general_settings:publish` + MFA + Fresh | Publish the reviewed settings version. |
| `POST /api/v1/internal/settings/general/rollback` | `general_settings:publish` + MFA + Fresh | Restore an eligible earlier version through the rollback workflow. |

### Public page content and crawler discovery

The public route registry supplies canonical URLs, structured data and published page content. Pages draw contact details from published settings and prices from the commerce catalog. [Page registry](../src/seo/public-pages.ts) [Controller](../src/seo/seo.controller.ts)

| Method and path | Access | Effect |
| --- | --- | --- |
| `GET /api/v1/public/seo/page` | Handler | Read localized public article content by route path. |
| `GET /api/v1/public/seo/manifest` | Handler | Read the public page registry, canonical URLs and structured organization data. |
| `GET /sitemap.xml` | Handler | Return the XML sitemap for indexable public pages. |
| `GET /robots.txt` | Handler | Return crawler rules and the sitemap location. |

### Liveness, readiness and operational metrics

Liveness confirms the HTTP process can respond. Readiness checks restore state and the database, migrations, provider, key and portal-client prerequisites. Administrative diagnostics expose more operational detail. [Health service](../src/health/health.service.ts) [Controller](../src/health/health.controller.ts)

| Method and path | Access | Effect |
| --- | --- | --- |
| `GET /api/v1/health/live` | Handler | Return a lightweight process-liveness result. |
| `GET /api/v1/health/ready` | Handler | Check whether this API instance is ready to accept application traffic. |
| `GET /api/v1/internal/health` | `audit:read` + MFA | Inspect internal component and dependency health. |
| `GET /api/v1/internal/metrics` | `audit:read` + MFA | Export operational metrics for an authorized monitoring caller. |

### Application API contract

The API generates the OpenAPI 3.1 document during bootstrap. It describes the Nest application endpoints for authorized callers. OIDC and MCP discovery also provide protocol-specific metadata. [Controller](../src/common/openapi.controller.ts)

| Method and path | Access | Effect |
| --- | --- | --- |
| `GET /api/v1/internal/openapi.json` | `audit:read` + MFA | Read the generated OpenAPI document for the running API. |

### Scheduled maintenance and storage

The API checks migration state at startup. The operator applies migrations and records checksums. MongoDB transactions coordinate updates to identity, grant, billing and audit state. Background maintenance recovers pending notification deliveries and SePay events, expires unpaid orders, applies eligible subscription transitions and synchronizes bank transactions from checkpoints. The mail worker has its own lifecycle. [Migrations](../src/database/migrations.ts) · [Maintenance scheduler](../src/billing/platform-maintenance.service.ts) · [Grant audit recovery](../src/audit/grant-audit-recovery.service.ts)

### Operator command reference

Build the backend before using `npm run operator -- <command>`. Database mutations require confirmation of the target database. Commands that consume identity, password or key material require the protected input specified by the command. The CLI help lists options for the current build. [Dispatcher](../src/operator/main.ts) · [Operations guide](operations.md)

| Workflow | Commands and effects |
| --- | --- |
| Database preparation | `db:status` inspects migration history and catalog readiness. `db:migrate` applies pending migrations to the confirmed database. |
| Initial access | `admin:bootstrap` initializes the first administrator from reviewed input. `portal:provision` registers the confidential portal client, `portal:status` checks the registration and `portal:rotate` performs a coordinated client-secret cutover. |
| Client registration | `client:create` creates an OIDC registration, `client:update` edits its metadata and `client:rotate` issues a replacement secret. |
| Audit export | `audit:export` writes a filtered export to a protected output location. |
| Identity import | `migration:plan` prepares an import plan, `migration:check` checks the reviewed input, `migration:apply` applies a pinned manifest, `migration:reconcile` compares the batch with live account state and `migration:export` exports mappings for consuming applications. |
| Restore reconciliation | `auth:restore-start` records the restore and factor policy, `auth:restore-status` reads its checkpoint, `auth:invalidate-after-restore` retires stale authentication state in batches and `auth:restore-complete` finishes the reviewed operation. |
| Encrypted data and lookup keys | `keys:references` reports remaining references, `keys:reencrypt` rewrites eligible protected data, and `keys:retire-encryption` or `keys:retire-lookup` prepares retirement after the required checks. |

The file-based key utilities have separate entry points. They write candidate material for the operator’s rotation workflow. [Signing commands](../src/operator/signing-command.ts) · [Keyring commands](../src/operator/keyring-command.ts)

| Utility | Commands and effects |
| --- | --- |
| `npm run keys` | `signing:stage` prepares a new signing key, `signing:activate` selects the active signer and `signing:retire` retires an eligible key after its overlap period. |
| `npm run keyring` | `ring:stage` and `ring:activate` prepare and select symmetric key material. `cookie:stage`, `cookie:activate`, `cookie:rotate` and `cookie:retire` manage the ordered cookie key set. `portal:generate` writes a candidate portal-client secret. |
