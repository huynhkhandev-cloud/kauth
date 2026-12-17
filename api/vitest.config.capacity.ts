import { defineConfig } from 'vitest/config';
import http from './vitest.config.e2e.js';

export default defineConfig({
  ...http,
  test: { ...http.test, include: ['test/password.capacity-spec.ts'], testTimeout: 300000 },
});
