import { fork } from 'node:child_process';
import type { MailPeerConfig } from './mail-peer.js';
import type { PeerConfig } from './replica-api.js';

export async function startReplica(config: PeerConfig | MailPeerConfig) {
  const child = fork(new URL('./replica-process.mjs', import.meta.url), [], {
    execArgv: [], stdio: ['ignore', 'ignore', 'ignore', 'ipc'],
    env: {
      NODE_ENV: process.env.NODE_ENV, KSSO_TEST_MONGODB_URI: process.env.KSSO_TEST_MONGODB_URI,
      KSSO_TEST_MONGODB_NAME: process.env.KSSO_TEST_MONGODB_NAME, KSSO_TEST_CONFIRM_DATABASE: process.env.KSSO_TEST_CONFIRM_DATABASE,
    },
  });
  const exited = new Promise<{ code: number | null; signal: NodeJS.Signals | null }>((resolve) =>
    child.once('close', (code, signal) => resolve({ code, signal })));
  async function close() {
    if (child.connected) child.disconnect();
    const force = setTimeout(() => child.kill('SIGKILL'), 5000);
    try { return await exited; } finally { clearTimeout(force); }
  }
  try {
    const port = await new Promise<number | undefined>((resolve, reject) => {
      const fail = () => reject(new Error('The independent test process did not initialize.'));
      const timeout = setTimeout(fail, 30000);
      child.on('error', fail);
      child.once('close', () => { clearTimeout(timeout); fail(); });
      child.once('message', (message: unknown) => {
        clearTimeout(timeout);
        if (!message || typeof message !== 'object' || !('type' in message) || message.type !== 'ready'
          || !('pid' in message) || message.pid !== child.pid || message.pid === process.pid) { fail(); return; }
        const port = 'port' in message ? message.port : undefined;
        if ('kind' in config && config.kind === 'mail') {
          if (port === undefined) resolve(undefined); else fail();
          return;
        }
        if (typeof port !== 'number' || !Number.isInteger(port) || port < 1 || port > 65535) { fail(); return; }
        resolve(port);
      });
      child.send(config, (error) => { if (error) fail(); });
    });
    return { child, port, close, exited };
  } catch (error) {
    await close();
    throw error;
  }
}
