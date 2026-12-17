import { createServer, isRunnableDevEnvironment } from 'vite';
import { fileURLToPath } from 'node:url';

// The parent passes only the explicit test target and its disposable fixture.
// Use the same decorator transform as the HTTP suite, directly on current source.
if (!process.send || !process.connected || process.env.NODE_ENV !== 'test') {
  throw new Error('The replica requires the isolated test parent.');
}
const disconnected = new Promise((resolve) => process.once('disconnect', resolve));
let loader;
let peer;
try {
  const config = await Promise.race([new Promise((resolve) => process.once('message', resolve)), disconnected]);
  if (process.connected && config) {
    loader = await createServer({
      root: fileURLToPath(new URL('../../', import.meta.url)), configFile: false, envDir: false,
      logLevel: 'silent', appType: 'custom', resolve: { tsconfigPaths: true },
      oxc: { decorator: { legacy: true, emitDecoratorMetadata: true } },
      server: { middlewareMode: true, watch: null, ws: false, hmr: false },
      optimizeDeps: { noDiscovery: true, include: [] },
    });
    const ssr = loader.environments.ssr;
    if (!isRunnableDevEnvironment(ssr)) throw new Error('No source runner.');
    if (config.kind === 'mail') {
      const { openMailPeer } = await ssr.runner.import('/test/support/mail-peer.ts');
      peer = await openMailPeer(config);
      // Let the parent release its delayed SMTP reply after Nest receives the signal.
      if (peer) process.once('SIGTERM', () => { if (process.connected) process.send({ type: 'sigterm' }); });
    } else {
      const { openPeer } = await ssr.runner.import('/test/support/replica-api.ts');
      // Only the forked fixture can terminate at the post-commit boundary.
      peer = await openPeer(config, () => process.exit(73));
    }
    if (peer && process.connected) process.send({ type: 'ready', port: peer.port, pid: process.pid });
    await disconnected;
  }
} catch {
  if (process.connected) process.send({ type: 'failed' });
  process.exitCode = 1;
} finally {
  try { await peer?.close(); } finally { await loader?.close(); }
  if (process.connected) process.disconnect();
}
