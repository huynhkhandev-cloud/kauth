import { describe, expect, it } from 'vitest';
import { matchTotpStep } from '../src/mfa/totp-profile.js';

// RFC 6238 Appendix B uses the ASCII SHA-1 key "12345678901234567890".
// The six-digit profile retains the last six digits of each eight-digit answer.
const secret = 'GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ';
const vectors = [
  { seconds: 59, code: '287082' },
  { seconds: 1111111109, code: '081804' },
  { seconds: 1111111111, code: '050471' },
  { seconds: 1234567890, code: '005924' },
  { seconds: 2000000000, code: '279037' },
  { seconds: 20000000000, code: '353130' },
];

describe('K-SSO TOTP interoperability', () => {
  it.each(vectors)('matches the six-digit SHA-1 answer at Unix time $seconds', ({ seconds, code }) => {
    expect(matchTotpStep(secret, code, seconds * 1000)).toBe(Math.floor(seconds / 30));
  });

  it('returns the original counter only during the three accepted steps', () => {
    const step = Math.floor(1111111109 / 30);
    const start = (step - 1) * 30_000;
    const end = (step + 2) * 30_000;
    expect(matchTotpStep(secret, '081804', start - 1)).toBeNull();
    expect(matchTotpStep(secret, '081804', start)).toBe(step);
    expect(matchTotpStep(secret, '081804', end - 1)).toBe(step);
    expect(matchTotpStep(secret, '081804', end)).toBeNull();
  });
});
