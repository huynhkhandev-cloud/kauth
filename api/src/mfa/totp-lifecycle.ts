/** Retain only revoked-factor metadata; audit events carry the longer history. */
export function totpRevocationUpdate(now = new Date()) {
  return {
    $set: { status: 'revoked' as const, updatedAt: now },
    $unset: { secret: '' as const, enrollmentBinding: '' as const, expiresAt: '' as const, confirmationFailures: '' as const },
  };
}
