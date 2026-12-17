import { createServer } from 'node:http';
import { GOOGLE_ISSUER } from '../../src/federation/google.service.js';

// Both APIs share the same disposable Google issuer, codes and JWKS. The child
// forwards only to the parent's loopback port and never follows redirects.
export function loopbackGoogleFetch(port: number): typeof fetch {
  if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error('Invalid Google fixture port.');
  const localFetch = globalThis.fetch.bind(globalThis);
  return async (input, init) => {
    const request = new Request(input, init);
    const url = new URL(request.url);
    if (url.origin !== GOOGLE_ISSUER || !['GET', 'POST'].includes(request.method)) throw new Error('Unexpected Google fixture request.');
    const target = new URL(`http://127.0.0.1:${port}`);
    target.pathname = url.pathname;
    target.search = url.search;
    return localFetch(target, {
      method: request.method, headers: request.headers, signal: request.signal, redirect: 'error',
      ...(request.method === 'POST' ? { body: await request.text() } : {}),
    });
  };
}

export async function serveGoogleFixture(respond: typeof fetch) {
  const server = createServer(async (req, res) => {
    try {
      const url = new URL(req.url ?? '/', GOOGLE_ISSUER);
      if (url.origin !== GOOGLE_ISSUER) throw new Error('Unexpected fixture origin.');
      const chunks: Buffer[] = [];
      let size = 0;
      for await (const chunk of req) {
        const bytes = Buffer.from(chunk);
        size += bytes.length;
        if (size > 16384) throw new Error('Oversized fixture request.');
        chunks.push(bytes);
      }
      const headers = new Headers();
      for (const name of ['authorization', 'content-type']) {
        const value = req.headers[name];
        if (typeof value === 'string') headers.set(name, value);
      }
      const reply = await respond(url, { method: req.method, headers, ...(chunks.length ? { body: Buffer.concat(chunks).toString('utf8') } : {}) });
      const body = Buffer.from(await reply.arrayBuffer());
      res.writeHead(reply.status, Object.fromEntries(reply.headers.entries()));
      res.end(body);
    } catch { res.writeHead(502); res.end(); }
  });
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', resolve);
  });
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('Missing Google fixture listener.');
  return { port: address.port, close: () => new Promise<void>((resolve, reject) => {
    server.close((error) => error ? reject(error) : resolve());
    server.closeAllConnections();
  }) };
}
