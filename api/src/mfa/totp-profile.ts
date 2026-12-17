import { Secret, TOTP } from 'otpauth';

export const totpPeriodMs = 30_000;

export function authenticator(secret: string, label = 'Account'): TOTP {
  return new TOTP({ issuer: 'K-SSO', label, algorithm: 'SHA1', digits: 6, period: totpPeriodMs / 1000, secret: Secret.fromBase32(secret) });
}

export function matchTotpStep(secret: string, code: string, timestamp: number): number | null {
  const delta = authenticator(secret).validate({ token: code, timestamp, window: 1 });
  return delta === null ? null : Math.floor(timestamp / totpPeriodMs) + delta;
}
