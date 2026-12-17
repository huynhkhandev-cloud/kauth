/** Messages in this class are authored by K-SSO and must never include configuration values. */
export class StartupError extends Error {
  constructor(readonly code: string, message: string) { super(message); this.name = 'StartupError'; }
}

export function startupDiagnostic(error: unknown, stage: string): string {
  if (error instanceof StartupError) return `[${error.code}] ${error.message}`;
  if (stage === 'http_listen' && error && typeof error === 'object' && 'code' in error) {
    switch (error.code) {
      case 'EADDRINUSE': return '[port_in_use] The configured API port is already in use.';
      case 'ENOTFOUND': return '[listen_host_unknown] Could not resolve the API bind address. Check HOST.';
      case 'EADDRNOTAVAIL': return '[listen_address_unavailable] The API bind address is unavailable on this machine. Check HOST.';
      case 'EACCES': return '[listen_permission_denied] The process lacks permission to listen on the configured HOST and PORT.';
    }
  }
  const category = error instanceof TypeError ? 'TypeError' : error instanceof RangeError ? 'RangeError' : 'Error';
  return `[${stage}] ${category}: initialization failed. No credentials or raw dependency errors are logged.`;
}
