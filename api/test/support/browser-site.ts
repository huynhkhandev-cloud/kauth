import { existsSync } from 'node:fs';
import { request as proxyRequest, type IncomingHttpHeaders, type Server as HttpServer } from 'node:http';
import { createServer } from 'node:https';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createHttpFixture, type HttpFixture } from './http-fixture.js';
import { loopbackTls } from './loopback-tls.js';

export function loopbackPort(server: HttpServer): number {
  const address = server.address();
  if (!address || typeof address === 'string' || !['127.0.0.1', '::1'].includes(address.address)) throw new Error('Expected an isolated loopback listener.');
  return address.port;
}

export async function listenLoopback(server: HttpServer, address: '127.0.0.1' | '::1' = '127.0.0.1'): Promise<number> {
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, address, () => { server.off('error', reject); resolve(); });
  });
  return loopbackPort(server);
}

export async function closeServer(server: HttpServer): Promise<void> {
  if (!server.listening) return;
  await new Promise<void>((resolve, reject) => {
    server.close((error) => error ? reject(error) : resolve());
    server.closeAllConnections();
  });
}

export async function startBrowserSite(options: { google?: boolean; googleSignup?: boolean } = {}) {
  const staticRoot = fileURLToPath(new URL('../../../app/dist/', import.meta.url));
  if (!existsSync(join(staticRoot, 'index.html'))) throw new Error('The browser suite requires the Vite artifact in app/dist.');
  const tls = loopbackTls();
  let fixture: HttpFixture | undefined;
  const proxy = createServer(tls, (req, res) => {
    if (!fixture || req.headers.host !== new URL(fixture.settings.origin).host) { res.writeHead(400).end(); return; }
    const headers: IncomingHttpHeaders = { ...req.headers, 'x-forwarded-proto': 'https' };
    delete headers['x-forwarded-host'];
    delete headers['x-forwarded-for'];
    const upstream = proxyRequest({
      hostname: '127.0.0.1', port: loopbackPort(fixture.app.getHttpServer()), method: req.method, path: req.url, headers,
    }, (reply) => {
      res.writeHead(reply.statusCode ?? 502, reply.headers);
      reply.on('error', () => res.destroy());
      reply.pipe(res);
    });
    upstream.on('error', () => { if (!res.headersSent) res.writeHead(502); res.end(); });
    res.on('close', () => upstream.destroy());
    req.on('error', () => upstream.destroy());
    req.pipe(upstream);
  });
  async function close() {
    try { await closeServer(proxy); } finally { await fixture?.close(); }
  }
  try {
    const port = await listenLoopback(proxy);
    fixture = await createHttpFixture({ ...options, browserSite: { origin: 'https://127.0.0.1:' + port, staticRoot } });
    return { fixture, tls, close };
  } catch (error) { await close(); throw error; }
}
