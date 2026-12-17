import { describe, expect, it } from 'vitest';
import { pastUtcTimestamp } from '../src/operator/rotation-time.js';

describe('operator rotation timestamp validation', () => {
  // Explicit clocks keep calendar checks independent of real time and timer mocks.
  const now = Date.UTC(2026, 10, 17, 8, 0, 0, 123);

  it.each([
    ['2024-02-29T23:59:59Z', Date.UTC(2024, 1, 29, 23, 59, 59)],
    ['2026-11-17T08:00:00Z', Date.UTC(2026, 10, 17, 8)],
    ['2026-11-17T08:00:00.123Z', now], ['1970-01-01T00:00:00Z', 0],
  ] as const)(
    'accepts an exact real UTC timestamp at or before the clock: %s', (value, expected) => {
      expect(pastUtcTimestamp(value, now)).toBe(expected);
    },
  );

  it.each([
    undefined, '', 'not-a-date', '2026-02-29T00:00:00Z', '2024-02-30T00:00:00Z',
    '2026-04-31T00:00:00Z', '2026-00-01T00:00:00Z', '2026-13-01T00:00:00Z',
    '2026-01-00T00:00:00Z', '2026-01-32T00:00:00Z', '2026-01-01T24:00:00Z',
    '2026-01-01T00:60:00Z', '2026-01-01T00:00:60Z', '2026-01-01',
    '2026-01-01T00:00Z', '2026-01-01T00:00:00', '2026-01-01T00:00:00+00:00',
    '2026-01-01T00:00:00.1Z', '2026-01-01T00:00:00.1234Z',
    ' 2026-01-01T00:00:00Z', '2026-01-01T00:00:00Z\n',
    '2026-11-17T08:00:00.124Z', '2027-01-01T00:00:00Z',
  ])('refuses a normalized, ambiguous, nonexistent or future timestamp: %j', (value) => {
    expect(pastUtcTimestamp(value, now)).toBeUndefined();
  });

  it.each([NaN, Infinity, -Infinity])('refuses an invalid reference clock: %s', (clock) => {
    expect(pastUtcTimestamp('2026-01-01T00:00:00Z', clock)).toBeUndefined();
  });
});
