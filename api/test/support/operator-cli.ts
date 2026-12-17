import { vi } from 'vitest';
import { dirname, join } from 'node:path';
import { testDatabaseTarget } from './database-target.js';
import type { HttpFixture } from './http-fixture.js';

export function configureOperatorFixture(fixture: HttpFixture) {
  const target = testDatabaseTarget(process.env);
  const directory = dirname(fixture.settings.get('KSSO_PORTAL_CLIENT_SECRET_FILE'));
  vi.doMock('../../src/config/environment.js', async (original) => ({
    ...await original<typeof import('../../src/config/environment.js')>(),
    ENV_FILE: join(directory, '.env'),
  }));
  for (const [key, value] of Object.entries({
    ...fixture.replicaConfig.environment, MONGODB_URI: target.uri, MONGODB_NAME: target.name,
  })) vi.stubEnv(key, String(value));
  return { directory, databaseName: target.name };
}

export function restoreOperatorEnvironment() {
  vi.doUnmock('../../src/config/environment.js');
  vi.unstubAllEnvs();
}

// Re-import the console entry point for each invocation. Its finally block
// closes its own Nest context, independently of the fixture's connection.
export async function invokeOperator(...args: string[]) {
  const previousArgs = process.argv;
  const previousCode = process.exitCode;
  const stdout = vi.spyOn(console, 'info').mockImplementation(() => undefined);
  const stderr = vi.spyOn(console, 'error').mockImplementation(() => undefined);
  try {
    vi.resetModules();
    process.argv = [process.execPath, 'operator', ...args];
    process.exitCode = 0;
    await import('../../src/operator/main.js');
    return {
      code: process.exitCode,
      output: stdout.mock.calls.map(([message]) => String(message)).join('\n'),
      error: stderr.mock.calls.map(([message]) => String(message)).join('\n'),
    };
  } finally {
    process.argv = previousArgs;
    process.exitCode = previousCode;
    stdout.mockRestore();
    stderr.mockRestore();
  }
}
