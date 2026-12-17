import { defineConfig } from 'vitest/config';

export default defineConfig({
  envDir: false,
  resolve: { tsconfigPaths: true },
  test: {
    root: './', environment: 'node',
    include: ['test/**/*.integration-spec.ts'],
    setupFiles: ['./test/support/integration-setup.ts'],
    fileParallelism: false, maxWorkers: 1, maxConcurrency: 1,
    hookTimeout: 60000, testTimeout: 30000,
    restoreMocks: true,
  },
});
