import { afterAll, beforeAll, expect, it } from 'vitest';
import { chromium, firefox, webkit, type Page } from 'playwright';
import { startBrowserSite } from './support/browser-site.js';
import { startBrowserRp } from './support/browser-rp.js';
import { createPasswordIdentity, totpCode } from './support/oidc-flow.js';

let site: Awaited<ReturnType<typeof startBrowserSite>>;
let first: Awaited<ReturnType<typeof startBrowserRp>>;
let second: Awaited<ReturnType<typeof startBrowserRp>>;

async function signedIn(page: Page, rp: typeof first) {
  await page.waitForURL(rp.origin + '/done');
  return JSON.parse(await page.locator('body').innerText()) as { subject: string; audience: string; authTime: number };
}

beforeAll(async () => {
  site = await startBrowserSite();
  first = await startBrowserRp(site.fixture, site.tls, 'query');
  second = await startBrowserRp(site.fixture, site.tls, 'form_post');
});

afterAll(async () => {
  try { await second?.close(); } finally {
    try { await first?.close(); } finally { await site?.close(); }
  }
});

it('discovers the published endpoints from both metadata URLs through the HTTPS proxy', () => {
  const issuer = site.fixture.settings.issuer;
  for (const rp of [first, second]) {
    expect(rp.metadata).toMatchObject({
      issuer, authorization_endpoint: issuer + '/auth', token_endpoint: issuer + '/token',
      jwks_uri: issuer + '/jwks', userinfo_endpoint: issuer + '/me', end_session_endpoint: issuer + '/session/end',
      revocation_endpoint: issuer + '/token/revocation', introspection_endpoint: issuer + '/token/introspection',
      response_types_supported: ['code'], code_challenge_methods_supported: ['S256'],
      id_token_signing_alg_values_supported: ['RS256'], subject_types_supported: ['public'],
      authorization_response_iss_parameter_supported: true,
    });
    expect(new Set(rp.metadata.grant_types_supported)).toEqual(new Set(['authorization_code', 'refresh_token']));
    expect(new Set(rp.metadata.scopes_supported)).toEqual(new Set(['openid', 'profile', 'email', 'offline_access']));
    expect(new Set(rp.metadata.token_endpoint_auth_methods_supported)).toEqual(new Set(['client_secret_basic', 'client_secret_post']));
    expect(rp.metadata.registration_endpoint).toBeUndefined();
    expect(rp.metadata.device_authorization_endpoint).toBeUndefined();
    expect(rp.metadata.pushed_authorization_request_endpoint).toBeUndefined();
  }
});

it('serves registered UI deep links while keeping API paths and missing pages distinct', async () => {
  const { request } = site.fixture;
  const entry = await request('get', '/').expect(200).expect('Content-Type', /text\/html/);
  for (const path of ['/error', '/error/?reason=expired', '/account/sessions/', '/internal/users/', '/interaction/example/']) {
    const response = await request('get', path).expect(200).expect('Cache-Control', 'no-store');
    expect(response.text).toBe(entry.text);
  }
  await request('get', '/favicon.svg').expect(200).expect('Content-Type', /image\/svg\+xml/);
  for (const path of ['/error/unknown', '/internal/unknown', '/interaction/example/unknown', '/api/v1/unknown']) {
    await request('get', path).expect(404).expect('Content-Type', /json/);
  }
  await request('post', '/error').expect(404);
});

it('requires a new browser login after an administrator suspends and reactivates the account', async () => {
  const { fixture } = site;
  const identity = await createPasswordIdentity(fixture);
  const admin = await fixture.createActor({ roles: ['security_admin'] });
  const statusPath = `/api/v1/internal/users/${identity.user._id}/status`;
  const allowed = new Set([fixture.settings.origin, first.origin]);
  async function signIn(page: Page) {
    await page.goto(first.origin + '/login');
    await page.locator('#signin-email').fill(identity.user.email);
    await page.locator('#signin-password').fill(identity.password);
    await page.locator('#signin-password').press('Enter');
    await page.getByRole('button', { name: /^(Allow|Cho phép)$/ }).click();
    expect((await signedIn(page, first)).subject).toBe(identity.user.subject);
  }
  const browser = await chromium.launch();
  try {
    const original = await browser.newContext({ ignoreHTTPSErrors: true, serviceWorkers: 'block' });
    await original.route('**/*', (route) => allowed.has(new URL(route.request().url()).origin) ? route.continue() : route.abort());
    const page = await original.newPage();
    await signIn(page);
    await page.goto(first.origin + '/login?silent');
    expect((await signedIn(page, first)).subject).toBe(identity.user.subject);
    const signedInState = await original.storageState();
    await original.close();

    for (const status of ['suspended', 'active'] as const) {
      await fixture.request('patch', statusPath, admin).send({ status }).expect(204);
      // Begin each attempt with the same cookies, including the original signed SSO cookie.
      const context = await browser.newContext({ storageState: signedInState, ignoreHTTPSErrors: true, serviceWorkers: 'block' });
      try {
        await context.route('**/*', (route) => allowed.has(new URL(route.request().url()).origin) ? route.continue() : route.abort());
        const tab = await context.newPage();
        const silent = await tab.goto(first.origin + '/login?silent');
        expect(silent?.status()).toBe(401);
        expect(new URL(tab.url()).searchParams.get('error')).toBe('login_required');
        if (status === 'active') await signIn(tab);
      } finally { await context.close(); }
    }
  } finally { await browser.close(); }
});

it('uses a saved recovery code on another browser session and signs in with the replacement authenticator', async () => {
  const { fixture } = site;
  const identity = await createPasswordIdentity(fixture, ['support']);
  const browser = await chromium.launch();
  const allowed = new Set([fixture.settings.origin, first.origin]);
  async function openPage() {
    const context = await browser.newContext({ ignoreHTTPSErrors: true, serviceWorkers: 'block' });
    await context.route('**/*', (route) => allowed.has(new URL(route.request().url()).origin) ? route.continue() : route.abort());
    return context.newPage();
  }
  async function password(page: Page) {
    await page.goto(first.origin + '/login');
    await page.locator('#signin-email').fill(identity.user.email);
    await page.locator('#signin-password').fill(identity.password);
    await page.locator('#signin-password').press('Enter');
  }
  async function confirmAuthenticator(page: Page, field: string) {
    await page.locator('.qr-box summary').click();
    const secret = (await page.locator('.setup-key span').innerText()).trim();
    await page.locator(field).fill(totpCode(secret));
    await page.locator(field).press('Enter');
    await page.locator('.code-cell').first().waitFor();
    return secret;
  }
  async function approve(page: Page) {
    await page.getByRole('button', { name: /^(Allow|Cho phép)$/ }).click();
    expect((await signedIn(page, first)).subject).toBe(identity.user.subject);
  }
  try {
    const original = await openPage();
    await password(original);
    await confirmAuthenticator(original, '#enroll-otp');
    const initialCodes = await original.locator('.code-cell').allTextContents();
    expect(new Set(initialCodes).size).toBe(10);
    await original.getByRole('checkbox').check();
    await original.getByRole('button', { name: /^(Continue to |Tiếp tục tới )/ }).click();
    await approve(original);

    const replacement = await openPage();
    await password(replacement);
    await replacement.getByRole('tab', { name: /^(Recovery code|Mã dự phòng)$/ }).click();
    await replacement.locator('#mfa-recovery-code').fill(initialCodes[0]);
    await replacement.locator('#mfa-recovery-code').press('Enter');
    await replacement.waitForURL(fixture.settings.origin + '/account/recovery');
    const scope = await replacement.evaluate(async () => {
      const { kind, permissions } = await (await fetch('/api/v1/portal/session')).json();
      return { kind, permissions, profileStatus: (await fetch('/api/v1/me')).status };
    });
    expect(scope).toEqual({ kind: 'recovery', permissions: [], profileStatus: 403 });
    const newSecret = await confirmAuthenticator(replacement, '#recovery-totp-code');
    const newCodes = await replacement.locator('.code-cell').allTextContents();
    expect(new Set(newCodes).size).toBe(10);
    expect(newCodes.some((code) => initialCodes.includes(code))).toBe(false);
    expect(await replacement.evaluate(async () => (await fetch('/api/v1/portal/session')).status)).toBe(401);

    const silent = await original.goto(first.origin + '/login?silent');
    expect(silent?.status()).toBe(401);
    expect(new URL(original.url()).searchParams.get('error')).toBe('login_required');
    await password(replacement);
    await replacement.locator('#mfa-totp').fill(totpCode(newSecret, Date.now() + 30_000));
    await replacement.locator('#mfa-totp').press('Enter');
    await approve(replacement);
  } finally { await browser.close(); }
});

it.each([chromium, firefox, webkit].map((engine) => ({ name: engine.name(), engine })))(
  'reuses SSO across two clients and signs out through the provider in $name', async ({ engine }) => {
    const identity = await createPasswordIdentity(site.fixture);
    const issuerOrigin = site.fixture.settings.origin;
    const allowed = new Set([issuerOrigin, first.origin, second.origin]);
    const browser = await engine.launch();
    try {
      const context = await browser.newContext({ ignoreHTTPSErrors: true, serviceWorkers: 'block' });
      await context.route('**/*', (route) => allowed.has(new URL(route.request().url()).origin)
        ? route.continue() : route.abort());
      const page = await context.newPage();
      await page.goto(issuerOrigin + '/error/');
      await page.getByRole('heading', { name: /^(Something went wrong|Có sự cố xảy ra)$/ }).waitFor();
      await page.goto(first.origin + '/login');
      await page.locator('#signin-email').fill(identity.user.email);
      const interaction = new URL(page.url());
      const issuerCookies = await context.cookies();
      const interactionCookie = issuerCookies.find((entry) => entry.name === site.fixture.settings.cookie('interaction', false));
      expect(interactionCookie && { path: interactionCookie.path, secure: interactionCookie.secure, httpOnly: interactionCookie.httpOnly })
        .toEqual({ path: interaction.pathname, secure: true, httpOnly: true });
      const visitor = await browser.newContext({ ignoreHTTPSErrors: true, serviceWorkers: 'block' });
      try {
        await visitor.route('**/*', (route) => new URL(route.request().url()).origin === issuerOrigin ? route.continue() : route.abort());
        const copied = await visitor.newPage();
        const [denied] = await Promise.all([copied.waitForResponse(interaction.href + '/context'), copied.goto(interaction.href)]);
        expect(denied.status()).toBe(410);
      } finally { await visitor.close(); }
      await page.locator('#signin-password').fill(identity.password);
      await page.locator('#signin-password').press('Enter');
      const approve = page.getByRole('button', { name: /^(Allow|Cho phép)$/ });
      await approve.click();
      const initial = await signedIn(page, first);
      expect(initial).toMatchObject({ subject: identity.user.subject, audience: first.clientId, authTime: expect.any(Number) });

      const session = (await context.cookies(issuerOrigin + '/oidc/auth')).find((entry) => entry.name === site.fixture.settings.cookie('sso', false));
      expect(session && { secure: session.secure, httpOnly: session.httpOnly, sameSite: session.sameSite, domain: session.domain })
        .toEqual({ secure: true, httpOnly: true, sameSite: 'Lax', domain: '127.0.0.1' });

      await page.goto(second.origin + '/login');
      await approve.waitFor();
      expect(await page.locator('#signin-password').count()).toBe(0);
      await approve.click();
      expect(await signedIn(page, second)).toEqual({ subject: identity.user.subject, audience: second.clientId, authTime: initial.authTime });

      for (const rp of [first, second]) {
        const keys = rp.signingKeys() ?? [];
        expect(keys.length).toBe(1);
        const [key] = keys;
        expect(key.kid).toBe('test-signing');
        expect(key.kty).toBe('RSA');
        expect(key.alg).toBe('RS256');
        expect(key.use).toBe('sig');
        expect(typeof key.n).toBe('string');
        expect(typeof key.e).toBe('string');
        expect(Object.keys(key).filter((field) => ['d', 'p', 'q', 'dp', 'dq', 'qi', 'oth', 'k'].includes(field))).toEqual([]);
        await page.goto(rp.origin + '/login?silent', { waitUntil: 'commit' });
        expect(await signedIn(page, rp)).toEqual({ subject: identity.user.subject, audience: rp.clientId, authTime: initial.authTime });
        const clientCookies = await context.cookies(rp.origin + '/oidc/auth');
        expect(clientCookies.some((entry) => entry.name === site.fixture.settings.cookie('sso', false))).toBe(false);
      }
      const passwordProofs = await site.fixture.database.collection('audit_events').countDocuments({
        action: 'authentication.password_verified', actor: identity.user._id,
      });
      expect(passwordProofs).toBe(1);

      await page.goto(second.origin + '/logout');
      await page.getByRole('button', { name: 'Sign out of application' }).click();
      const confirm = page.getByRole('button', { name: 'Sign out of K-SSO', exact: true });
      await confirm.waitFor();
      expect(new URL(page.url()).origin).toBe(issuerOrigin);
      const [confirmation] = await Promise.all([
        page.waitForRequest((request) => request.method() === 'POST' && request.url() === issuerOrigin + '/oidc/session/end/confirm'),
        confirm.click(),
      ]);
      const headers = await confirmation.allHeaders();
      // Engines may omit Origin and carry the source in Referer instead.
      expect(headers.origin ?? (headers.referer && new URL(headers.referer).origin)).toBe(issuerOrigin);
      if (headers.referer) expect(headers.referer).toBe(issuerOrigin + '/');
      await page.waitForURL((url) => url.origin === second.origin && url.pathname === '/signed-out');
      expect(await page.locator('body').innerText()).toBe('Signed out');
      const ssoCookieName = site.fixture.settings.cookie('sso', false);
      expect((await context.cookies(issuerOrigin + '/oidc/auth')).some((entry) => entry.name === ssoCookieName)).toBe(false);
      expect((await page.reload())?.status()).toBe(400);
      expect((await page.goto(second.origin + '/done'))?.status()).toBe(401);
      await page.goto(first.origin + '/done');
      expect(await signedIn(page, first)).toEqual(initial);
      const silent = await page.goto(first.origin + '/login?silent');
      expect(silent?.status()).toBe(401);
      expect(new URL(page.url()).searchParams.get('error')).toBe('login_required');
      expect(await page.locator('body').innerText()).toBe('Login required');
    } finally { await browser.close(); }
  },
);
