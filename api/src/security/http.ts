import type { NestExpressApplication } from '@nestjs/platform-express';
import express, { type Request, type Response, type NextFunction } from 'express';
import helmet from 'helmet';
import { randomUUID } from 'node:crypto';
import { readFileSync, realpathSync, statSync } from 'node:fs';
import { isAbsolute, join } from 'node:path';
import type Provider from 'oidc-provider';
import { Settings } from '../config/settings.js';
import { parseProxyPolicy } from '../config/environment.js';
import { SecurityContext } from './security-context.js';
import { MetricsService } from '../health/metrics.service.js';
import { ProviderService } from '../oidc/provider.service.js';
import { writeProtocolBoundaryFailure } from '../oidc/protocol-http.js';
import { writeApiError } from '../common/exception.filter.js';
import { ApiError } from '../common/errors.js';
import { Database } from '../database/database.service.js';
import { assertRuntimeAvailable } from '../database/restore-state.js';
import { publicOrganization, structuredData } from '../seo/structured-data.js';
import { publicArticle, articleHtml } from '../seo/page-content.js';
import { CommerceService } from '../billing/commerce.service.js';
import { GeneralSettingsService } from '../settings/general-settings.service.js';
import { INDEXABLE_PUBLIC_PATHS, PUBLISHED_PUBLIC_PAGE_BY_PATH } from '../seo/public-pages.js';

export const apiHttpOptions = { bodyParser: false, return503OnClosing: true } as const;

const metadataAlias = '/.well-known/oauth-authorization-server/oidc';

function writeBoundaryError(req: Request, res: Response, error: ApiError): void {
  const path = req.path.toLowerCase().replace(/\/$/, '');
  if (path === '/oidc' || path.startsWith('/oidc/')) writeProtocolBoundaryFailure(res, path.slice('/oidc'.length), error);
  else if (path === metadataAlias) writeProtocolBoundaryFailure(res, path, error);
  else writeApiError(error, res);
}

export function configureHttp(app: NestExpressApplication): () => void {
  const http = app.getHttpAdapter().getInstance() as express.Express;
  const settings = app.get(Settings); const security = app.get(SecurityContext); const metrics = app.get(MetricsService);
  const db = app.get(Database);
  const origin = new URL(settings.origin);
  http.disable('x-powered-by');
  http.set('trust proxy', parseProxyPolicy(settings.get('KSSO_TRUST_PROXY')));
  http.set('query parser', 'simple');
  http.use((req: Request, res: Response, next: NextFunction) => {
    const requestId = randomUUID(); res.locals.requestId = requestId;
    res.setHeader('X-Request-Id', requestId); res.setHeader('Cache-Control', 'no-store');
    const start = performance.now();
    const path = req.path.toLowerCase();
    const area = path.startsWith('/oidc') ? 'oidc' : path.startsWith('/interaction/') ? 'interaction' : (path.startsWith('/api/') || path === '/mcp' || path.startsWith('/mcp/') || path.startsWith('/scim/')) ? 'api' : 'static';
    res.once('finish', () => metrics.request(area, res.statusCode, (performance.now() - start) / 1000));
    security.run(() => next(), requestId);
  });
  http.use(helmet({
    contentSecurityPolicy: { useDefaults: false, directives: { defaultSrc: ["'none'"], scriptSrc: ["'self'"], styleSrc: ["'self'"], imgSrc: ["'self'", 'data:'], fontSrc: ["'self'"], connectSrc: ["'self'"], manifestSrc: ["'self'"], formAction: ["'self'"], frameAncestors: ["'none'"], baseUri: ["'none'"], objectSrc: ["'none'"], ...(settings.secure ? { upgradeInsecureRequests: [] } : {}) } },
    referrerPolicy: { policy: 'no-referrer' }, hsts: settings.secure ? { maxAge: 31536000, includeSubDomains: false } : false,
  }));
  http.use((req: Request, res: Response, next: NextFunction) => {
    const trust = http.get('trust proxy fn') as (address: string, hop: number) => boolean;
    const trusted = trust(req.socket.remoteAddress ?? '', 0);
    const forwarded = trusted ? req.get('x-forwarded-host') : undefined;
    const host = forwarded?.split(',')[0].trim() ?? req.get('host');
    const protocol = req.protocol;
    const ip = req.ip ?? req.socket.remoteAddress ?? 'unknown';
    if (!host || host.toLowerCase() !== origin.host.toLowerCase() || `${protocol}:` !== origin.protocol) { writeBoundaryError(req, res, new ApiError('invalid_origin', 'This request origin is not allowed.', 400)); return; }
    // Koa trusts only the canonical values derived using Express's explicit proxy policy.
    delete req.headers.forwarded;
    req.headers.host = origin.host;
    req.headers['x-forwarded-host'] = origin.host;
    req.headers['x-forwarded-proto'] = protocol;
    req.headers['x-forwarded-for'] = ip;
    next();
  });
  // No cache: restored authentication must not reopen between batches or during reconciliation.
  // Operators must still stop and drain old processes before beginning; this cannot cancel an in-flight request.
  http.use(async (req: Request, res: Response, next: NextFunction) => {
    // Express/provider routes accept ASCII case variants. Apply the maintenance gate
    // to the same variants without rewriting case-sensitive IDs or query parameters.
    const path = req.path.toLowerCase();
    const dynamic = path.startsWith('/oidc') || path.startsWith('/api/') || path.startsWith('/interaction/') || path.startsWith('/.well-known/') || path === '/mcp' || path.startsWith('/mcp/') || path.startsWith('/scim/');
    // Readiness checks maintenance with its own deadline. Liveness needs no database.
    const probe = (req.method === 'GET' || req.method === 'HEAD') && /^\/api\/v1\/health\/(?:live|ready)\/?$/.test(path);
    if (!dynamic || probe) { next(); return; }
    try { await assertRuntimeAvailable(db.connection.db!); }
    catch { writeBoundaryError(req, res, new ApiError('unavailable', 'The service is temporarily unavailable.', 503)); return; }
    next();
  });
  let protocol: ReturnType<Provider['callback']> | undefined;
  const dispatch = async (req: Request, res: Response): Promise<void> => {
    if (!protocol) { writeProtocolBoundaryFailure(res, req.path, new ApiError('unavailable', 'The service is temporarily unavailable.', 503)); return; }
    try { await protocol(req, res); }
    catch (error) {
      if (!res.headersSent) writeProtocolBoundaryFailure(res, req.path, error);
      else if (!res.writableEnded) res.destroy();
    }
  };
  // Alias requests use a canonical originalUrl so provider-generated endpoints retain /oidc.
  http.get(metadataAlias, (req, res) => {
    req.url = '/.well-known/oauth-authorization-server';
    req.originalUrl = '/oidc/.well-known/oauth-authorization-server';
    return dispatch(req, res);
  });
  http.use('/oidc', dispatch);
  const json = express.json({ limit: '16kb', strict: true, inflate: false, type: 'application/json' });
  const aiJson = express.json({ limit: '32kb', strict: true, inflate: false, type: 'application/json' });
  const mcpJson = express.json({ limit: '64kb', strict: true, inflate: false, type: ['application/json', 'application/*+json'] });
  const sepayWebhookJson = express.json({
    limit: '64kb',
    strict: true,
    inflate: false,
    type: ['application/json', 'application/*+json'],
    verify: (req, _res, buf) => {
      (req as Request & { rawBody?: Buffer }).rawBody = Buffer.from(buf);
    },
  });
  const scimJson = express.json({ limit: '64kb', strict: true, inflate: false, type: ['application/scim+json', 'application/json'] });
  const mcpForm = express.urlencoded({ extended: false, limit: '16kb', inflate: false });
  http.use('/api/v1/payments/sepay/webhook', sepayWebhookJson);
  http.use('/api/v1/telegram/webhook', mcpJson);
  http.use('/api/v1/ai', aiJson);
  http.use('/api/v1/internal/ai', aiJson);
  http.use('/api/v1/internal/billing', mcpJson);
  http.use('/api/v1', json);
  http.use('/interaction', json);
  http.use('/scim/v2', scimJson);
  http.use('/mcp/oauth', mcpForm);
  http.use('/mcp', mcpJson);
  http.use((error: unknown, _req: Request, res: Response, _next: NextFunction) => writeApiError(error, res));
  const configuredStatic = settings.get('KSSO_STATIC_ROOT');
  if (configuredStatic) {
    if (!isAbsolute(configuredStatic)) throw new Error('KSSO_STATIC_ROOT must be an absolute directory.');
    const root = realpathSync(configuredStatic);
    const document = join(root, 'index.html');
    if (!statSync(root).isDirectory() || !statSync(document).isFile()) throw new Error('The configured frontend output is unavailable.');
    http.use('/assets', express.static(join(root, 'assets'), { dotfiles: 'deny', index: false, fallthrough: false, maxAge: '1y', immutable: true, setHeaders: (res) => res.setHeader('Cache-Control', 'public, max-age=31536000, immutable') }));
    const sendPublicFile = (filename: string, maxAge: number, contentType?: string) => (_req: Request, res: Response, next: NextFunction) => {
      res.setHeader('Cache-Control', `public, max-age=${maxAge}`);
      res.setHeader('Cross-Origin-Resource-Policy', 'cross-origin');
      if (contentType) res.setHeader('Content-Type', contentType);
      res.sendFile(join(root, filename), { cacheControl: false }, (error) => { if (error) next(error); });
    };
    http.get(/^\/favicon\.svg$/, sendPublicFile('favicon.svg', 86400));
    http.get(/^\/og-image\.png$/, sendPublicFile('og-image.png', 86400));
    http.get(/^\/apple-touch-icon\.png$/, sendPublicFile('apple-touch-icon.png', 86400));
    http.get(/^\/icon-192\.png$/, sendPublicFile('icon-192.png', 86400));
    http.get(/^\/icon-512\.png$/, sendPublicFile('icon-512.png', 86400));
    http.get(/^\/ai-bot-avatar\.png$/, sendPublicFile('ai-bot-avatar.png', 86400));
    http.get(/^\/site\.webmanifest$/, sendPublicFile('site.webmanifest', 86400, 'application/manifest+json; charset=utf-8'));
    http.get(/^\/llms\.txt$/, sendPublicFile('llms.txt', 3600, 'text/plain; charset=utf-8'));
    // Only allowlist routes that have real frontend screens today (unbuilt pages return true 404 per docs/23).
    const escapeHtmlAttr = (value: string) =>
      value.replace(/[&<>"']/g, (ch) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[ch]!);
    // Stat-keyed template cache so frontend-only atomic swaps (deploy.sh web) immediately serve new JS/CSS hashes without restarting the API.
    const initialDocStat = statSync(document);
    let cachedIndexKey = `${initialDocStat.ino}:${initialDocStat.mtimeMs}:${initialDocStat.size}`;
    let cachedIndexHtml = readFileSync(document, 'utf8');
    const getIndexHtmlTemplate = (): string => {
      try {
        const info = statSync(document);
        const key = `${info.ino}:${info.mtimeMs}:${info.size}`;
        if (key !== cachedIndexKey) {
          cachedIndexHtml = readFileSync(document, 'utf8');
          cachedIndexKey = key;
        }
      } catch {
        // Keep last valid template across transient atomic directory swap windows.
      }
      return cachedIndexHtml;
    };
    const cleanOrigin = settings.origin.replace(/\/+$/, '');
    const renderHtmlForPath = async (normalizedPath: string, res: Response): Promise<string> => {
      const template = getIndexHtmlTemplate();
      const page = PUBLISHED_PUBLIC_PAGE_BY_PATH.get(normalizedPath);
      if (!page) return template;
      const canonicalUrl = `${cleanOrigin}${page.canonicalPath === '/' ? '/' : page.canonicalPath}`;
      const title = escapeHtmlAttr(page.title.vi);
      const description = escapeHtmlAttr(page.description.vi);
      let html = template;
      html = html.replace(/<title>[^<]*<\/title>/i, `<title>${title}</title>`);
      if (/<meta\s+name="description"[^>]*>/i.test(html)) {
        html = html.replace(/<meta\s+name="description"[^>]*>/i, `<meta name="description" content="${description}" />`);
      }
      if (/<link\s+rel="canonical"[^>]*>/i.test(html)) {
        html = html.replace(/<link\s+rel="canonical"[^>]*>/i, `<link rel="canonical" href="${escapeHtmlAttr(canonicalUrl)}" />`);
      } else {
        html = html.replace(/<\/head>/i, `  <link rel="canonical" href="${escapeHtmlAttr(canonicalUrl)}" />\n  </head>`);
      }
      const article = await publicArticle(page.path, app.get(GeneralSettingsService), app.get(CommerceService));
      html = html.replace(/<div id="root"><\/div>/, () => '<div id="root">' + articleHtml(article, escapeHtmlAttr) + '</div>')
        .replace(/<noscript>[\s\S]*?<\/noscript>/gi, '')
        .replace(/<link[^>]*hreflang=[^>]*>/gi, '');
      // Only the public settings DTO may supply organization details to crawlers.
      const publisher = page.path === '/' ? await app.get(GeneralSettingsService).getPublishedForHttp() : undefined;
      if (publisher && !publisher.cacheable) res.setHeader('Cache-Control', 'no-store');
      const contact = page.path === '/contact' ? article.contact : publisher?.dto;
      const schema = structuredData(page, cleanOrigin, contact ? publicOrganization(contact, cleanOrigin) : undefined);
      const json = JSON.stringify(schema).replace(/</g, '\\u003c');
      html = html.replace(/<script\b[^>]*type="application\/ld\+json"[^>]*>[\s\S]*?<\/script>/gi, '')
        .replace(/<\/head>/i, () => '<script id="page-structured-data" type="application/ld+json">' + json + '</script></head>');
      for (const [attr, name, value] of [
        ['property', 'og:title', title], ['property', 'og:description', description], ['property', 'og:url', escapeHtmlAttr(canonicalUrl)],
        ['property', 'og:image', escapeHtmlAttr(cleanOrigin + '/og-image.png')],
        ['property', 'og:image:url', escapeHtmlAttr(cleanOrigin + '/og-image.png')],
        ['property', 'og:image:secure_url', escapeHtmlAttr(cleanOrigin + '/og-image.png')],
        ['name', 'twitter:image', escapeHtmlAttr(cleanOrigin + '/og-image.png')],
        ['name', 'twitter:title', title], ['name', 'twitter:description', description],
      ]) {
        html = html.replace(new RegExp('<meta ' + attr + '="' + name + '"[^>]*>', 'i'), () => '<meta ' + attr + '="' + name + '" content="' + value + '" />');
      }
      return html;
    };

    const ui = /^\/(?:(?:login|error|orgs(?:\/[A-Za-z0-9._:-]+(?:\/(?:members|apps|sso|scim|audit|billing|wallet|settings))?)?|account(?:\/(?:security|sessions|recovery|notifications|orgs(?:\/[A-Za-z0-9._:-]+)?|billing|wallet|mcp(?:\/authorize)?|applications(?:\/[A-Za-z0-9._:-]+)?))?|internal(?:\/(?:users(?:\/[A-Za-z0-9._:-]+)?|invitations|sessions|clients(?:\/[A-Za-z0-9._:-]+)?|billing|settings\/general|policies|mcp|telegram|ai|audit|recoveries))?|invite|reset-password|forgot-password|verify-email|signed-out|interaction\/[A-Za-z0-9._:-]+)\/?)?$/;
    http.get([ui, ...PUBLISHED_PUBLIC_PAGE_BY_PATH.keys()], async (req, res) => {
      const normalized = req.path.length > 1 ? req.path.replace(/\/+$/, '') : '/';
      const isIndexable = INDEXABLE_PUBLIC_PATHS.has(normalized);
      if (isIndexable) res.setHeader('Cache-Control', 'public, max-age=300, must-revalidate');
      res.setHeader('X-Robots-Tag', isIndexable ? 'index, follow, max-image-preview:large, max-snippet:-1' : 'noindex, nofollow');
      if (PUBLISHED_PUBLIC_PAGE_BY_PATH.has(normalized)) {
        res.setHeader('Content-Type', 'text/html; charset=utf-8');
        if (normalized === '/pricing' || normalized === '/contact' || normalized.startsWith('/policies/')) res.setHeader('Cache-Control', 'no-store');
        res.status(200).send(await renderHtmlForPath(normalized, res));
        return;
      }
      res.setHeader('Cache-Control', 'no-store');
      const privateTemplate = getIndexHtmlTemplate()
        .replace(/<meta\s+name="(robots|googlebot)"[^>]*>/gi, '<meta name="$1" content="noindex, nofollow" />')
        .replace(/<link\s+rel="canonical"[^>]*>|<meta\s+property="og:url"[^>]*>/gi, '')
        .replace(/<script\b[^>]*type="application\/ld\+json"[^>]*>[\s\S]*?<\/script>/gi, '')
        .replace(/<noscript>[\s\S]*?<\/noscript>/gi, '');
      res.type('html').send(privateTemplate);
    });
  }
  return () => { protocol = app.get(ProviderService).provider.callback(); };
}
