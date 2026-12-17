import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

/** One disposable, self-signed certificate. Only its public half goes to a test client. */
export function loopbackTls(includeLoopbackIp = true) {
  const directory = mkdtempSync(join(tmpdir(), 'ksso-loopback-tls-'));
  try {
    const key = join(directory, 'key.pem');
    const cert = join(directory, 'cert.pem');
    const config = join(directory, 'openssl.cnf');
    const names = includeLoopbackIp ? 'DNS:localhost,IP:127.0.0.1,IP:0:0:0:0:0:0:0:1' : 'DNS:localhost';
    writeFileSync(config, [
      '[req]', 'distinguished_name=dn', 'x509_extensions=server', 'prompt=no',
      '[dn]', 'CN=localhost', '[server]', 'extendedKeyUsage=serverAuth', 'subjectAltName=' + names,
    ].join('\n') + '\n');
    execFileSync('openssl', ['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-sha256', '-days', '1',
      '-config', config, '-keyout', key, '-out', cert], { stdio: 'ignore' });
    return { key: readFileSync(key), cert: readFileSync(cert) };
  } finally { rmSync(directory, { recursive: true, force: true }); }
}
