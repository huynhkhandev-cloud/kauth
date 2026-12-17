/** Parse an exact UTC second/millisecond timestamp at or before the supplied clock. */
export function pastUtcTimestamp(value: string | undefined, now = Date.now()): number | undefined {
  if (!value || !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{3})?Z$/.test(value)) return undefined;
  const parsed = Date.parse(value);
  if (!Number.isFinite(now) || !Number.isFinite(parsed) || parsed > now) return undefined;
  // Date.parse may roll a nonexistent calendar day or 24:00 into the next date.
  const exact = value.includes('.') ? value : value.slice(0, -1) + '.000Z';
  return new Date(parsed).toISOString() === exact ? parsed : undefined;
}
