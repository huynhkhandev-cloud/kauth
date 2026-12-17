import type { Connection } from 'mongoose';
import { describe, expect, it, vi } from 'vitest';
import { Database } from '../src/database/database.service.js';

describe('application transaction deadline', () => {
  it('checks only the current attempt before commit and publishes only its observations', async () => {
    const session = {
      withTransaction: async (work: () => Promise<number>) => {
        await work();
        // Simulate the driver aborting the first attempt and retrying its callback.
        return work();
      },
      inTransaction: () => true,
      endSession: vi.fn(),
    };
    const db = new Database({ startSession: async () => session } as unknown as Connection);
    const clock = vi.spyOn(db, 'primaryTime')
      .mockResolvedValueOnce(new Date(1000)).mockResolvedValueOnce(new Date(2000));
    const events: string[] = [];
    let attempts = 0;
    const result = await db.transaction(async (current) => {
      const attempt = ++attempts;
      db.checkCommitTime(current, (now) => { events.push(`session ${attempt} ${now.getTime()}`); });
      db.checkCommitTime(current, (now) => { events.push(`proof ${attempt} ${now.getTime()}`); });
      db.observeCommit(current, () => { events.push(`commit ${attempt}`); });
      events.push(`work ${attempt}`);
      return attempt;
    });
    expect(result).toBe(2);
    expect(clock).toHaveBeenCalledTimes(2);
    expect(events).toEqual(['work 1', 'session 1 1000', 'proof 1 1000', 'work 2', 'session 2 2000', 'proof 2 2000', 'commit 2']);
  });

  it.each(['before work', 'after work'] as const)('rejects a callback reaching its deadline %s', async (stage) => {
    const session = {
      withTransaction: vi.fn((work: () => Promise<boolean>) => work()),
      inTransaction: () => true,
      endSession: vi.fn(),
    };
    let now = 0;
    const db = new Database({ startSession: async () => {
      if (stage === 'before work') now = 20000;
      return session;
    } } as unknown as Connection);
    const observed = vi.fn();
    const work = vi.fn(async () => { now = 20000; return true; });
    const clock = vi.spyOn(performance, 'now').mockImplementation(() => now);
    try {
      await expect(db.transaction(async (current) => {
        db.observeCommit(current, observed);
        return work();
      })).rejects.toMatchObject({ code: 'unavailable' });
    } finally { clock.mockRestore(); }
    expect(work).toHaveBeenCalledTimes(stage === 'before work' ? 0 : 1);
    expect(observed).not.toHaveBeenCalled();
    expect(session.endSession).toHaveBeenCalledOnce();
  });
});
