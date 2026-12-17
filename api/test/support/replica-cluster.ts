import { startReplica } from './start-replica.js';
import { createServer, request, type IncomingHttpHeaders, type Server } from 'node:http';
import { createHttpFixture, requestsTo, type HttpFixture } from './http-fixture.js';
import type { PeerConfig } from './replica-api.js';

async function startPeer(config: PeerConfig) {
  const peer = await startReplica(config);
  if (peer.port === undefined) {
    await peer.close();
    throw new Error('The test API did not report a listener.');
  }
  async function close(): Promise<void> {
    const { code } = await peer.close();
    if (code !== 0 && !(config.interruptAfter && code === 73)) throw new Error('Unexpected test replica exit.');
  }
  return { port: peer.port, close, exited: peer.exited.then(({ code }) => code) };
}

export async function withKeyReplica<T>(
  fixture: HttpFixture,
  files: Partial<Pick<PeerConfig['environment'],
    'KSSO_SIGNING_JWKS_FILE' | 'KSSO_COOKIE_KEYS_FILE' | 'KSSO_LOOKUP_KEYS_FILE' | 'KSSO_ENCRYPTION_KEYS_FILE' | 'KSSO_PORTAL_CLIENT_SECRET_FILE'>>,
  work: (api: HttpFixture) => Promise<T>,
) {
  const config = fixture.replicaConfig;
  const peer = await startPeer({ ...config, environment: { ...config.environment, ...files } });
  try {
    return await work({ ...fixture, request: requestsTo(`http://127.0.0.1:${peer.port}`, fixture.settings) });
  } finally { await peer.close(); }
}

export async function createReplicaCluster({ googleFixturePort, webauthn }: { googleFixturePort?: number; webauthn?: boolean } = {}) {
  const owner = await createHttpFixture({ webauthn, google: googleFixturePort !== undefined, googleSignup: googleFixturePort !== undefined });
  const config: PeerConfig = { ...owner.replicaConfig, googleFixturePort };
  let peer: Awaited<ReturnType<typeof startPeer>> | undefined;
  let proxy: Server | undefined;
  async function close(): Promise<void> {
    try {
      if (proxy?.listening) {
        const server = proxy;
        const stopped = new Promise<void>((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
        server.closeAllConnections();
        await stopped;
      }
    } finally {
      try { await peer?.close(); } finally { await owner.close(); }
    }
  }
  try {
    const address = (owner.app.getHttpServer() as Server).address();
    if (!address || typeof address === 'string' || address.address !== '127.0.0.1') throw new Error('Expected the owner API on loopback.');
    peer = await startPeer(config);
    if (peer.port === address.port) throw new Error('Expected two distinct API listeners.');
    const host = new URL(owner.settings.origin).host;
    let next = 0;
    proxy = createServer((incoming, outgoing) => {
      const selection = incoming.headers['x-ksso-test-replica'];
      const index = selection === 'owner' ? 0 : selection === 'peer' ? 1 : next++ % 2;
      const headers: IncomingHttpHeaders = { ...incoming.headers, host, 'x-forwarded-proto': 'https' };
      delete headers['x-ksso-test-replica'];
      delete headers['x-forwarded-host'];
      delete headers['x-forwarded-for'];
      const port = index === 0 ? address.port : peer?.port;
      if (!port) { outgoing.writeHead(503); outgoing.end(); return; }
      const upstream = request({ host: '127.0.0.1', port, method: incoming.method, path: incoming.url, headers }, (response) => {
        outgoing.writeHead(response.statusCode ?? 502, { ...response.headers, 'x-ksso-test-replica': index === 0 ? 'owner' : 'peer' });
        response.on('error', () => outgoing.destroy());
        response.pipe(outgoing);
      });
      upstream.on('error', () => {
        if (outgoing.headersSent) outgoing.destroy();
        else { outgoing.writeHead(502); outgoing.end(); }
      });
      outgoing.on('close', () => upstream.destroy());
      incoming.on('error', () => upstream.destroy());
      incoming.pipe(upstream);
    });
    const server = proxy;
    await new Promise<void>((resolve, reject) => {
      server.once('error', reject);
      server.listen(0, '127.0.0.1', resolve);
    });
    const viaProxy = requestsTo(server, owner.settings);
    function onReplica(selection: 'owner' | 'peer'): HttpFixture {
      return { ...owner, request: (...args) => viaProxy(...args).set('X-KSSO-Test-Replica', selection).expect('X-KSSO-Test-Replica', selection) };
    }
    async function restartPeer(options: {
      interruptAfter?: PeerConfig['interruptAfter'];
      refreshLimits?: Pick<PeerConfig['environment'], 'KSSO_REFRESH_IDLE_SECONDS' | 'KSSO_REFRESH_ABSOLUTE_SECONDS'>;
    } = {}): Promise<void> {
      if (!peer) throw new Error('No replica to restart.');
      const previous = peer;
      peer = undefined;
      await previous.close();
      peer = await startPeer({ ...config, interruptAfter: options.interruptAfter, environment: { ...config.environment, ...options.refreshLimits } });
    }
    async function peerExitCode() {
      if (!peer) throw new Error('No independent replica.');
      return peer.exited;
    }
    return { shared: { ...owner, request: viaProxy }, owner: onReplica('owner'), peer: onReplica('peer'), restartPeer, peerExitCode, close };
  } catch (error) { await close(); throw error; }
}
