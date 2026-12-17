/**
 * Validated top-level browser navigations. Never forward untrusted arbitrary URLs.
 */

export function navigateProviderResume(target: string, uid: string): boolean {
  try {
    const resolved = new URL(target, window.location.origin)
    if (resolved.origin !== window.location.origin || resolved.username || resolved.password || resolved.search || resolved.hash) return false
    const mount = resolved.pathname.slice(0, 5)
    if (mount.toLowerCase() !== '/oidc' || resolved.pathname !== mount + '/auth/' + encodeURIComponent(uid)) return false
    window.location.assign(resolved.href)
    return true
  } catch {
    return false
  }
}

export function navigateGoogleAuthorization(redirectTo: string): boolean {
  try {
    const resolved = new URL(redirectTo)
    if (
      resolved.origin !== 'https://accounts.google.com' ||
      resolved.username ||
      resolved.password ||
      resolved.hash
    ) {
      return false
    }
    window.location.assign(resolved.href)
    return true
  } catch {
    return false
  }
}
