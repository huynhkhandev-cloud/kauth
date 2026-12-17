import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import react from '@vitejs/plugin-react'
import { defineConfig } from 'vite'

function resolveApiProxyTarget(): string {
  if (process.env.KSSO_API_PROXY_TARGET) {
    return process.env.KSSO_API_PROXY_TARGET
  }
  try {
    const raw = readFileSync(resolve(import.meta.dirname, '../api/.env'), 'utf8')
    const host =
      raw.match(/^\s*HOST\s*=\s*["']?([^"'\r\n#]+)["']?/m)?.[1]?.trim() ||
      '127.0.0.1'
    const port =
      raw.match(/^\s*PORT\s*=\s*["']?(\d+)["']?/m)?.[1]?.trim() || '3000'
    const connectHost = host === '0.0.0.0' || host === '::' ? '127.0.0.1' : host
    return `http://${connectHost}:${port}`
  } catch {
    return 'http://127.0.0.1:3000'
  }
}

const apiTarget = resolveApiProxyTarget()

export default defineConfig({
  plugins: [react()],
  envDir: import.meta.dirname,
  resolve: {
    alias: {
      '@': resolve(import.meta.dirname, './src'),
    },
  },
  server: {
    host: 'localhost',
    port: 5173,
    strictPort: true,
    proxy: {
      '/oidc': { target: apiTarget, changeOrigin: false },
      '/sitemap.xml': { target: apiTarget, changeOrigin: false },
      '/robots.txt': { target: apiTarget, changeOrigin: false },
      '/api/v1': { target: apiTarget, changeOrigin: false },
      '/mcp': { target: apiTarget, changeOrigin: false },
      '/scim': { target: apiTarget, changeOrigin: false },
      '/.well-known': { target: apiTarget, changeOrigin: false },
      '^/interaction/[^/]+/.+': {
        target: apiTarget,
        changeOrigin: false,
      },
    },
  },
})
