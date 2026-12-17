/** Allow the BFF's back-channel requests only on the owned listener for this issuer. */
export function loopbackPortalFetch(publicOrigin: string, port: number): typeof fetch {
  if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error('Invalid portal fixture port.');
  const origin = new URL(publicOrigin);
  const target = new URL(`http://127.0.0.1:${port}`);
  const nativeFetch = globalThis.fetch.bind(globalThis);
  const allowed = new Set(['POST /oidc/token', 'GET /oidc/jwks', 'GET /oidc/me']);
  return async (input, init) => {
    const request = new Request(input, init);
    const url = new URL(request.url);
    if (url.origin !== origin.origin || url.username || url.password || url.search || url.hash || !allowed.has(`${request.method} ${url.pathname}`)) {
      throw new Error('The portal test transport refused an unapproved outbound request.');
    }
    const headers = new Headers(request.headers);
    headers.set('Host', origin.host);
    headers.set('X-Forwarded-Host', origin.host);
    headers.set('X-Forwarded-Proto', origin.protocol.slice(0, -1));
    return nativeFetch(new URL(url.pathname, target), {
      method: request.method, headers, redirect: 'manual', signal: request.signal,
      body: request.method === 'GET' ? undefined : await request.arrayBuffer(),
    });
  };
}
