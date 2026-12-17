# OIDC protocol and client integration

## Issuer and endpoints

Canonical production example: `https://sso.example.com/oidc`, with **no trailing slash**. Configure this exact value in K-SSO and every relying party. The old Auth0 issuer's trailing slash does not imply the new issuer must have one. Do not silently normalize `iss` during validation.

Configure endpoint paths explicitly; do not depend on library defaults:

| Endpoint | Method | Contract |
| --- | --- | --- |
| `/oidc/.well-known/openid-configuration` | GET | OIDC discovery |
| `/.well-known/oauth-authorization-server/oidc` | GET | OAuth metadata alias when advertised by the provider |
| `/oidc/jwks` | GET | Public signing keys only |
| `/oidc/auth` | GET | Authorization Code flow; validated requests only |
| `/oidc/token` | POST, form encoded | Code exchange and refresh |
| `/oidc/me` | GET with Bearer token | UserInfo scoped to the access token |
| `/oidc/token/revocation` | POST, form encoded | Client-authenticated revocation |
| `/oidc/token/introspection` | POST, form encoded | Authorized resource-server/client introspection |
| `/oidc/session/end` | GET | Start RP-Initiated Logout with a registered return destination |
| `/oidc/session/end/confirm` | POST | Submit the provider-generated form with its session-bound confirmation value |

Discovery must describe the enabled implementation, including issuer, endpoint URLs, JWKS, `response_types_supported: ["code"]`, supported grants, S256, signing algorithms, scopes, and token endpoint authentication methods. Do not publish claims or features that are unimplemented. Discovery URLs for path-based issuers have specified placement. [OIDC Discovery](https://openid.net/specs/openid-connect-discovery-1_0.html)

## Protocol profile

K-SSO requires Authorization Code flow with S256 PKCE for all initial clients, including confidential backends. Disable implicit, hybrid, password, and unregistered grants. Reject wildcard redirects, fragments (including an empty trailing `#`), raw whitespace/control characters, unregistered redirect URLs, duplicate conflicting parameters, PKCE downgrade attempts, and arbitrary resource audiences. Registered origins must also be safe to serialize as a single CSP source, without whitespace, semicolons, or commas. Permit HTTP only for explicitly registered localhost development addresses.

The current source also requires nonempty `state` and `nonce` and rejects repeated authorization parameter names. These checks run through the provider's authorization validator so its client/redirect validation and protocol error handling still govern the response. The raw authorization query is checked before unsupported parameters can be silently ignored by the enabled profile. The validator is reached for the pinned router's supported path-case/trailing-slash variants and HEAD handling as well as the canonical GET path.

No API resource profile is enabled: authorization requests and supported token grants reject `resource` and the legacy `audience` parameter with `invalid_target`; disabled `authorization_details` and `dpop_jkt` extensions are also rejected. This is K-SSO policy, not a claim to implement Resource Indicators. The error code describes an unacceptable target in the [Resource Indicators specification](https://www.rfc-editor.org/rfc/rfc8707.html#section-2). Token-body checks use the provider's parsed body in `findAccount`, before token issuance. In the pinned authorization-code handler the code has already been consumed at that point, so a rejected exchange requires a new authorization; the code is never restored for retry. Refresh validation reaches this check before consuming the refresh token. Real protocol execution must verify both orderings after any provider upgrade.

The provider's existing `query`, `fragment`, and `form_post` response modes remain available for code flow. For a `form_post` document, the HTTP integration checks the exact registered callback and permits only that callback's origin in the response's `form-action` CSP directive, preserving the provider-generated inline-script hash and the other directives. Other pages retain their existing form policy. `form-action` controls permitted form destinations; this adjustment does not replace exact redirect validation. [CSP form-action](https://www.w3.org/TR/CSP3/#directive-form-action) Browser delivery, RP callback handling, and cookies still require integration evidence.

Use a maintained OIDC client implementation at the relying party. It must bind state, nonce, verifier, and intended issuer to a short-lived server-side login transaction; one transaction cannot complete twice. Never accept a callback solely because a JWT decodes. The security baseline follows [OAuth Security BCP](https://www.rfc-editor.org/rfc/rfc9700.html); S256 and verifier processing are defined in [PKCE](https://www.rfc-editor.org/rfc/rfc7636.html).

## Client registration

The internal client API and operator commands preserve the supplied callback strings through input validation. Sign-in and post-logout URLs must include the scheme, `//` and a nonempty host. Registration rejects raw whitespace, control characters, backslashes and user information in the authority. Explicit ports and percent-encoded path and query values retain their exact spelling.

An administrator creates one confidential client per application and environment. Example metadata, with nonfunctional illustrative values:

```json
{
  "client_id": "kwork-web",
  "client_name": "KWork",
  "application_type": "web",
  "redirect_uris": ["https://work.example.com/auth/oidc/callback"],
  "post_logout_redirect_uris": ["https://work.example.com/"],
  "response_types": ["code"],
  "grant_types": ["authorization_code", "refresh_token"],
  "token_endpoint_auth_method": "client_secret_basic"
}
```

The callback above is not known to be the existing application's real route. Copy the exact callback from that application before registering it. Generate at least 32 random bytes for each secret, show it once, and deliver it through a secret channel. Keep its recoverable provider representation encrypted, as explained in [03](03-mongodb-and-provider-adapter.md).

Prefer `client_secret_basic`. Permit `client_secret_post` only for a specific client if compatibility tests prove it is needed; never accept multiple authentication methods in one request. Public SPA clients have no secret and need a separate policy/profile. The existing “all three values or none” contract is for confidential clients and must not be weakened to accommodate a public browser client. Dynamic registration remains disabled.

Use the client's registered method for code exchange, refresh, introspection and revocation. A registration that omits the method uses HTTP Basic. A method mismatch returns HTTP 401 with `invalid_client` before the endpoint processes the code or token.

## Existing application environment

```dotenv
OIDC_ISSUER=https://sso.example.com/oidc
OIDC_CLIENT_ID=kwork-web
OIDC_CLIENT_SECRET=<new-secret-issued-by-k-sso>
OIDC_MFA_AMR_VALUES=mfa,otp,hwk
```

Validate the trimmed issuer/client/secret trio at startup: all populated enables OIDC; all empty selects the application's explicitly supported non-OIDC mode; any partial trio is a configuration error. Do not silently disable authentication on partial configuration. If production requires OIDC, reject even the all-empty case. `OIDC_MFA_AMR_VALUES` configures how the client recognizes evidence; it does not enable MFA at the provider.

The new client ID and secret are created by K-SSO. Auth0 client credentials cannot authenticate to the new issuer. Keep server secrets out of `VITE_*` variables.

## Code flow and validation

```text
RP backend: create state + nonce + PKCE verifier in short-lived login transaction
Browser:    GET /oidc/auth?response_type=code&scope=openid%20profile%20email&...
K-SSO:      validate client and redirect; require password/MFA/consent as needed
Browser:    return to registered RP callback with code and original state
RP backend: validate state; POST code + redirect_uri + verifier to token endpoint
RP backend: validate ID Token; create RP session; discard login transaction
```

Send the exact registered `redirect_uri` in the authorization request and repeat it in the code exchange, including any registered query string. This also applies to clients with a single callback. If the authorization request omits the URI, K-SSO displays the error locally. A code exchange with a valid code and verifier but a missing or empty URI returns `invalid_request` after consuming the code. Start a fresh authorization to obtain another code.

The relying party checks signature against trusted issuer JWKS, an algorithm allowlist, exact `iss`, its own audience, `azp` when applicable, expiry/issued time with bounded skew, nonce, and requested authentication freshness/context. Check authorization-response issuer when supported. UserInfo `sub` must match the verified ID Token subject. These are OIDC identity checks; access token authorization is a separate contract. [OIDC Core](https://openid.net/specs/openid-connect-core-1_0.html)

The portal requires authorization-response `iss`, as advertised by the local provider. Before requesting UserInfo, it checks the signed ID Token's `auth_time` is a positive whole number of Unix seconds and rejects an `iat` or `auth_time` more than 30 seconds ahead of its clock. The provider also requires a whole-second authentication time to reuse a signed-in session. For sensitive portal actions, an older session with a fractional authentication time requires fresh sign-in. The portal HTTP suite covers the response issuer, signed claims, signature algorithm and UserInfo subject. Execution and independent-RP verification are pending.

The portal uses the database clock to check the signed ID Token expiry again after writing the session and before commit. The login transaction, browser binding and any required step-up proof must also be live. If a deadline passes, the transaction rolls back, the login state stays consumed, and the browser can start a new sign-in. A successful sign-in establishes a portal session with its own idle, absolute and grant deadlines.

Keep code exchange server-to-server. For `prompt=none`, return the appropriate protocol error when interaction is required. Implement `prompt=login` and `max_age`; refreshing a token does not refresh the time of user authentication. Ordinary `acr_values` is a preference in OIDC, so a strict MFA requirement must also be a server-enforced client policy and checked by the relying party.

The portal and Google callbacks compare the incoming path with their registered redirect URI before claiming browser state. A request with a different letter case or trailing slash leaves the original callback available. For the code exchange, each client uses the same configured URI it sent in the authorization request.

Before calling UserInfo, both callbacks require a signed `sub` of 1–255 ASCII characters and check that any signed `azp` matches the registered client ID, including for a single audience. Google sign-in also requires a valid email address and a boolean `email_verified` of `true` in the ID Token. The subject comparison remains case-sensitive. [OIDC Core ID Token](https://openid.net/specs/openid-connect-core-1_0.html#IDToken)

When an interactive Google login must satisfy `prompt=login` or `max_age`, K-SSO requests the signed `auth_time` claim. It checks the time before account creation and again when the browser completes the interaction. Forced login permits five seconds of clock skew against the interaction start. The provider uses MongoDB primary time to evaluate a positive `max_age` during SSO reuse, consent and provider resume. For an ordinary login, K-SSO records Google’s signed authentication time when supplied, otherwise the time it verified the Google response. Opening the completion URL later preserves that timestamp. [Google session age claims](https://developers.google.com/identity/siwg/security-bundle#setup).

## Claims and MFA contract

| Claim | K-SSO policy |
| --- | --- |
| `sub` | Immutable random account subject; never email |
| `iss`, `aud`, `iat`, `exp` | Protocol engine supplies verified issuer, intended client, and timestamps |
| `email`, `email_verified` | Released for `email` scope and allowed claim policy; verification is an actual completed action |
| `name` | Released for allowed `profile` scope |
| `auth_time` | Time of completed user authentication, retained across silent refresh |
| `amr` | Methods proven in this authentication event; generated by backend only |
| `acr` | `urn:k-sso:acr:password`, `urn:k-sso:acr:federated`, or `urn:k-sso:acr:mfa`; local names, not a NIST certification |
| `sid` | Provider session linkage where supported and needed for logout |

The provider's `openid` claim mapping includes `amr`, `acr` and `auth_time`, so the ordinary code-flow request receives its authentication evidence without a special `claims` parameter or `acr_values` hint. A top-level supported-claim declaration alone does not include a claim in an ID Token. Values come from the provider's verified authorization source and are retained on refresh; account profile lookup must not invent or upgrade them. The local HTTP suite includes password-only and TOTP regression cases for this mapping, but those cases have not been executed.

| Completed flow | Emitted `amr` | Local assurance |
| --- | --- | --- |
| Password only | `["pwd"]` | Password |
| Verified Google sign-in | `["urn:k-sso:amr:google"]` | Federated; no automatic password or MFA claim |
| Google then validated TOTP | `["urn:k-sso:amr:google", "otp", "mfa"]` | MFA; administrator-sensitive actions still require fresh local password plus MFA |
| Password then validated TOTP | `["pwd", "otp", "mfa"]` | MFA |
| Password then verified WebAuthn assertion | `["pwd", "mfa"]` | MFA |
| Google then verified WebAuthn assertion | `["urn:k-sso:amr:google", "mfa"]` | MFA |
| Password then recovery code | `["pwd", "urn:k-sso:amr:recovery"]` in the restricted portal session | Account recovery only. The RP receives no authorization code or ID Token from this flow. |

If the portal callback receives an ID Token carrying the recovery method, it rejects the sign-in before requesting UserInfo. A stored full session carrying that method also requires a fresh login.

`otp` describes a method, not the count of independent factors; `hwk` describes hardware-protected key use. Do not treat any passkey as proof of hardware protection, or email verification as MFA. [AMR registry and definitions](https://www.rfc-editor.org/rfc/rfc8176.html)

Inspect whether the current client's `mfa,otp,hwk` list uses “any match.” That behavior can be preserved for the initial password-plus-TOTP flow because K-SSO never issues `otp` for a standalone login. Before adding other flows, prefer requiring `mfa`, the expected `acr`, and suitable freshness. Recovery must not satisfy the existing allowlist accidentally. Sensitive actions require a fresh challenge within five minutes even when a normal SSO session is still valid.

## Tokens, consent, and logout

An RP can request a consent screen with `prompt=consent`, including when it also requests fresh login. The screen requires a user decision even for a trusted client. A trusted client can otherwise finish an ordinary password or MFA login under its configured consent policy. Switching accounts within the same RP creates a separate grant for the newly authenticated user and the scopes in that request.

Proposed lifetimes: authorization code 60 seconds; ID/access tokens five minutes; interaction ten minutes; refresh inactivity seven days with a non-sliding thirty-day family maximum; SSO and portal sessions thirty minutes idle/eight hours absolute. Admin sessions use fifteen minutes idle/four hours absolute. Enforce idle and absolute deadlines in application logic, not only database cleanup.

For SSO, loading a valid session through its browser cookie records activity. The provider also looks up the session by UID when checking a session-bound token. Those checks enforce both deadlines and preserve the last browser activity time. For example, an RP polling UserInfo cannot keep the browser signed in indefinitely. Saving the session or rotating its cookie ID checks the current deadlines. The stored absolute deadline follows the completed login time across ID rotation. Older sessions without a login timestamp use their issuance or creation time for expiry only.

Issue refresh tokens only to clients approved for `offline_access`, after the required consent/policy decision. Rotate every successful refresh; consume atomically; retain reuse evidence until the family expires; revoke the family on reuse. Do not extend its original absolute deadline by rotating. Opaque access tokens issued for UserInfo are not automatically valid for a product API.

An RP that needs refresh tokens requests both `scope=openid offline_access` and `prompt=consent`. Code exchange checks the effective offline scope on the current grant. If offline consent ends before exchange, the RP can still receive tokens for its approved online scopes. If consent ends after exchange, refresh-token introspection returns inactive and rotation requires a new authorization. The adapter checks the stored grant again in the transaction that writes each refresh token.

Each replacement refresh token inherits its predecessor's recorded family deadline. A replica with a shorter absolute lifetime can shorten the replacement's window. A replica with a longer lifetime cannot extend it. Access-token and refresh-token introspection report the earlier of the token and grant deadlines. For refresh tokens, this includes the idle limit. Once the grant expires, introspection returns `{"active":false}`.

When the owning client exchanges a previously consumed refresh token, the adapter uses the deadline recorded for that token to decide whether reuse revokes the grant. This still applies after idle expiry or a configuration change on the receiving replica. Introspection, presentation by another client, and reuse after the recorded deadline leave the grant in place.

If a consuming API requires JWT access tokens, explicitly register its audience, allowed scopes, and resource policy; implement and test the JWT access-token profile before migration. Auth0's `audience` parameter must not be assumed to work unchanged. Never use an ID Token as an API access token. [JWT access-token profile](https://www.rfc-editor.org/rfc/rfc9068.html)

Revocation authenticates the requester and limits it to permitted tokens. Introspection is not a public token-inspection service; active responses require appropriate resource/client authorization and current revocation/account status. [Revocation](https://www.rfc-editor.org/rfc/rfc7009.html), [Introspection](https://www.rfc-editor.org/rfc/rfc7662.html)

The relying party clears its own session, revokes stored refresh credentials and can send the browser to the discovered end-session endpoint. Supply an `id_token_hint` when available. Register the exact `post_logout_redirect_uri`, including its query string. K-SSO checks the original URI at initiation and reads the active registration again after processing the confirmation, immediately before returning a client-specific destination. A valid return includes the RP's `state` when supplied. A disabled client, a removed destination or a policy version change during confirmation sends the browser to the provider's local completion page. [RP-Initiated Logout](https://openid.net/specs/openid-connect-rpinitiated-1_0.html)

The confirmation form lets the user end this browser's K-SSO session or stay signed in to K-SSO while releasing the requesting application's session-bound grant. Approved offline access can survive provider logout. Each RP controls its own cookies and local session lifetime. Account-wide revocation through the K-SSO portal also invalidates offline authorizations.

The provider also uses this form when switching accounts. It records the pending interaction as the source of that return. A switch already awaiting confirmation when upgrading from a version without this marker can finish at the local completion page and require a new sign-in.
