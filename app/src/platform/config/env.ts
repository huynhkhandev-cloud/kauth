function normalizeApiBasePath(raw: string | undefined): string {
  const value = (raw ?? '/api/v1').trim()
  if (!value.startsWith('/') || value.startsWith('//') || /\s/.test(value)) {
    return '/api/v1'
  }
  return value.endsWith('/') ? value.slice(0, -1) : value
}

export const API_BASE_PATH = normalizeApiBasePath(
  import.meta.env.VITE_API_BASE_PATH as string | undefined,
)
