import { ApiError } from '../common/errors.js';
import { authenticationAgeDeadline, isAuthenticationTime } from '../oidc/authentication-age.js';

export interface GoogleFreshness {
  maxAge?: number;
  loginSince?: number;
}

/** The parameters come from the provider's validated authorization request. */
export function googleFreshness(params: { prompt?: unknown; max_age?: unknown }, createdAt: Date): GoogleFreshness | undefined {
  const login = String(params.prompt ?? '').split(' ').includes('login');
  if (!login && params.max_age === undefined) return undefined;
  const maxAge = params.max_age === undefined ? undefined : Number(params.max_age);
  if (maxAge !== undefined && (!Number.isSafeInteger(maxAge) || maxAge < 0)) throw new ApiError('invalid_input', 'Invalid authentication age.');
  return { maxAge, loginSince: login || maxAge === 0 ? Math.floor(createdAt.getTime() / 1000) : undefined };
}

export function googleProofDeadline(freshness: GoogleFreshness | undefined, authTime: number | undefined, expiresAt: Date, now: Date): Date {
  if (!freshness) return expiresAt;
  const required = () => new ApiError('google_reauthentication_required', 'Google could not confirm a recent sign-in. Sign in again with Google or use your local password.', 403);
  // Compare with the original request, allowing the same five seconds as portal step-up.
  if (!isAuthenticationTime(authTime) || (freshness.loginSince !== undefined && authTime < freshness.loginSince - 5)) throw required();
  const deadline = new Date(Math.min(expiresAt.getTime(), authenticationAgeDeadline(freshness.maxAge, authTime)));
  if (!(deadline > now)) throw required();
  return deadline;
}
