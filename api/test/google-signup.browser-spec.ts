import { randomUUID } from 'node:crypto';
import { chromium, firefox, webkit } from 'playwright';
import { afterAll, beforeAll, expect, it } from 'vitest';
import { GOOGLE_ISSUER } from '../src/federation/google.service.js';
import { UsersService } from '../src/users/users.service.js';
import { startBrowserRp } from './support/browser-rp.js';
import { startBrowserSite } from './support/browser-site.js';
import { createGoogleSigningMaterial, routeGoogleFetch } from './support/google-flow.js';

let site: Awaited<ReturnType<typeof startBrowserSite>>;
let rp: Awaited<ReturnType<typeof startBrowserRp>>;
let signing: ReturnType<typeof createGoogleSigningMaterial>;

beforeAll(async () => {
  signing = createGoogleSigningMaterial();
  site = await startBrowserSite({ google: true, googleSignup: true });
  rp = await startBrowserRp(site.fixture, site.tls, 'query');
});
afterAll(async () => {
  try { await rp?.close(); } finally { await site?.close(); }
});

it.each(['chromium', 'firefox', 'webkit'] as const)('returns from Google cancellation and registers through the same interaction in %s', async (engine) => {
  const { fixture } = site;
  const users = fixture.app.get(UsersService);
  const identity = { sub: randomUUID(), email: randomUUID() + '@example.test', name: 'Browser signup' };
  const browser = await { chromium, firefox, webkit }[engine].launch();
  try {
    const context = await browser.newContext({ ignoreHTTPSErrors: true, serviceWorkers: 'block' });
    const page = await context.newPage();
    const signIn = page.getByRole('button', { name: /^(Continue with Google|Tiếp tục với Google)$/ });
    const consent = page.getByRole('button', { name: /^(Allow|Cho phép)$/ });
    const google = routeGoogleFetch(fixture, signing);
    try {
      await context.route('**/*', async (route) => {
        const request = route.request();
        const url = new URL(request.url());
        if (url.origin === rp.origin || url.origin === fixture.settings.origin) return route.continue();
        if (url.origin !== GOOGLE_ISSUER || url.pathname !== '/fixture/authorize'
          || request.method() !== 'GET' || !request.isNavigationRequest()) return route.abort();
        const { callback } = google.authorize(url.href, { identity });
        const cancel = new URL(callback);
        cancel.searchParams.delete('code');
        cancel.searchParams.set('error', 'access_denied');
        // Commit a document at the upstream origin so the callback is a cross-site navigation.
        return route.fulfill({ contentType: 'text/html', body:
          '<a href="' + cancel.href.replaceAll('&', '&amp;') + '">Cancel</a> ' +
          '<a href="' + callback.replaceAll('&', '&amp;') + '">Use fixture account</a>',
        });
      });
      await page.goto(rp.origin + '/login');
      await signIn.waitFor();
      const originalInteraction = page.url();
      await signIn.click();
      await page.getByRole('link', { name: 'Cancel' }).click();
      await signIn.waitFor();
      expect(page.url()).toBe(originalInteraction);
      expect(await users.findByEmail(identity.email)).toBeNull();
      await signIn.click();
      await page.getByRole('link', { name: 'Use fixture account' }).click();
      await consent.waitFor();
    } finally { google.restore(); }

    await consent.click();
    await page.waitForURL(rp.origin + '/done');
    const user = await users.findByEmail(identity.email);
    if (!user) throw new Error('The completed signup did not create its account.');
    expect(JSON.parse(await page.locator('body').innerText())).toMatchObject({ subject: user.subject, audience: rp.clientId });
    expect(await users.roles(user._id)).toEqual(['user']);
    expect(await fixture.database.collection('external_identities').findOne({ issuer: GOOGLE_ISSUER, subject: identity.sub }))
      .toMatchObject({ userId: user._id });
    expect(await fixture.database.collection('audit_events').countDocuments({ action: 'account.google_registered', actor: user._id })).toBe(1);
  } finally { await browser.close(); }
});
