export function isAuthenticationTime(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value > 0;
}

/** Exclusive millisecond deadline for the provider's validated max_age, in whole seconds. */
export function authenticationAgeDeadline(maxAge: unknown, authTime: number | undefined): number {
  if (maxAge === undefined) return Infinity;
  const age = Number(maxAge);
  if (!Number.isSafeInteger(age) || age < 0) return 0;
  // Zero requires an explicit login for this request, with no deadline after that proof.
  if (age === 0) return Infinity;
  if (!isAuthenticationTime(authTime)) return 0;
  return (authTime + age + 1) * 1000;
}
