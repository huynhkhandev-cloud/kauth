import type { ClientSession } from 'mongodb';
import type supertest from 'supertest';
import { expect, vi } from 'vitest';
import type { HttpFixture } from './http-fixture.js';

export async function expectExpiryAtCommit(
  fixture: HttpFixture, request: supertest.Test, deadline: Date, staged: (session: ClientSession) => Promise<unknown>,
  expected = { status: 410, code: 'invalid_action' },
) {
  const db = fixture.database;
  const primaryTime = db.primaryTime.bind(db);
  let observed = false;
  const clock = vi.spyOn(db, 'primaryTime').mockImplementation(async (session) => {
    if (session && await staged(session)) {
      observed = true;
      return deadline;
    }
    return primaryTime(session);
  });
  try {
    const response = await request.expect(expected.status);
    expect(response.body.error.code).toBe(expected.code);
    expect(response.headers.location).toBeUndefined();
    expect(observed).toBe(true);
    return response;
  } finally { clock.mockRestore(); }
}
