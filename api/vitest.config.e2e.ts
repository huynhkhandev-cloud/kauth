import { defineConfig } from 'vitest/config';

export default defineConfig({
  envDir: false,
  resolve: { tsconfigPaths: true },
  oxc: { decorator: { legacy: true, emitDecoratorMetadata: true } },
  test: {
    root: './', environment: 'node',
    include: ['test/**/*.e2e-spec.ts'],
    setupFiles: ['./test/support/integration-setup.ts'],
    fileParallelism: false, maxWorkers: 1, maxConcurrency: 1,
    hookTimeout: 60000, testTimeout: 30000,
    restoreMocks: true,
  },
});
