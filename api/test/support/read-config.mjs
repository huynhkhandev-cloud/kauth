import 'reflect-metadata';
import { NestFactory } from '@nestjs/core';
import { join } from 'node:path';
import { createServer, isRunnableDevEnvironment } from 'vite';

// Load just the staged configuration module. No database, key files or HTTP listener.
const root = process.argv[2];
const loader = await createServer({
  root, cacheDir: join(root, '.vite'), configFile: false, envDir: false, logLevel: 'silent',
  oxc: { decorator: { legacy: true, emitDecoratorMetadata: true } },
  server: { middlewareMode: true, watch: null, ws: false, hmr: false },
  optimizeDeps: { noDiscovery: true, include: [] },
});
let context;
try {
  const ssr = loader.environments.ssr;
  if (!isRunnableDevEnvironment(ssr)) throw new Error('The configuration fixture needs the source runner.');
  const { ConfigurationModule } = await ssr.runner.import('/src/config/configuration.module.ts');
  const { Settings } = await ssr.runner.import('/src/config/settings.ts');
  context = await NestFactory.createApplicationContext(ConfigurationModule, { logger: false, abortOnError: false });
  const settings = context.get(Settings);
  process.stdout.write(JSON.stringify({
    issuer: settings.issuer, port: settings.get('PORT'), blocklist: settings.get('KSSO_PASSWORD_BLOCKLIST_FILE'),
  }));
} finally {
  try { await context?.close(); } finally { await loader.close(); }
}
