import { randomUUID } from 'node:crypto';
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { AuditService } from '../src/audit/audit.service.js';
import { GrantAuditRecoveryService } from '../src/audit/grant-audit-recovery.service.js';
import type { PublicAuditEvent } from '../src/audit/audit-query.js';
import { exportAuditPage } from '../src/operator/audit-export.js';
import { RevocationService } from '../src/oidc/revocation.service.js';
import { createHttpFixture, type HttpFixture } from './support/http-fixture.js';
import { configureOperatorFixture, invokeOperator, restoreOperatorEnvironment } from './support/operator-cli.js';

describe('internal audit history and bounded archive export', () => {
  const path = '/api/v1/internal/audit';
  const action = 'fixture.audit';
  const actor = 'system:fixture';
  const time = '2026-01-05T10:32:00.000Z';
  const ids = [1, 2, 3, 4, 5, 6].map((n) => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`);
  let fixture: HttpFixture;
  let temp: string;
  let archive: string;
  let input: string;
  beforeAll(async () => { fixture = await createHttpFixture(); });
  beforeEach(async () => {
    await fixture.reset();
    temp = mkdtempSync(join(tmpdir(), 'ksso-audit-export-'));
    archive = join(temp, 'archive'); mkdirSync(archive, { mode: 0o700 });
    input = join(temp, 'filter.json');
    writeFileSync(input, JSON.stringify({ actor, action, limit: 2 }), { mode: 0o600 });
  });
  afterEach(() => { if (temp) rmSync(temp, { recursive: true, force: true }); });
  afterAll(async () => { await fixture?.close(); });

  async function seed() {
    const issued = await fixture.database.primaryTime();
    const rows = ids.map((id, i) => {
      const event = fixture.app.get(AuditService).prepare({ actor: i === 4 ? 'anonymous' : actor, action: i === 5 ? 'other.event' : action }, issued);
      return {
        ...event, _id: id, eventId: id, at: new Date(i === 1 ? '2026-01-04T12:00:00Z' : time),
        purgeAt: i === 3 ? new Date(0) : event.purgeAt, rawBody: 'private-fixture-value',
        metadata: { reason: 'source\r\nevent', count: 2, password: 'private-fixture-value' },
      };
    });
    await fixture.database.collection('audit_events').insertMany(rows);
  }

  it('uses the same sanitized time-ordered view for the list and download, including timestamp ties', async () => {
    await seed();
    const admin = await fixture.createActor({ roles: ['security_admin'] });
    const query = { actor, action, limit: 1, from: '2026-01-04T12:00:00Z', to: time };
    const first = await fixture.request('get', path, admin).query(query).expect(200);
    const download = await fixture.request('get', path + '/export', admin).query(query).expect(200);
    expect(download.body).toEqual(first.body);
    expect(download.headers['content-disposition']).toContain('attachment; filename="ksso-audit.json"');
    expect(download.headers['cache-control']).toBe('no-store');
    expect(download.text).not.toMatch(/private-fixture-value|password|rawBody|purgeAt/);
    expect(first.body.items).toEqual([expect.objectContaining({ eventId: ids[2], metadata: { count: 2, reason: 'sourceevent' } })]);
    const next = await fixture.request('get', path + '/export', admin).query({ ...query, cursor: first.body.nextCursor }).expect(200);
    expect(next.body.items[0].eventId).toBe(ids[0]);
    const last = await fixture.request('get', path, admin).query({ ...query, cursor: next.body.nextCursor }).expect(200);
    expect(last.body.items.map((event: PublicAuditEvent) => event.eventId)).toEqual([ids[1]]);
    expect(last.body.nextCursor).toBeNull();
    const legacy = await fixture.request('get', path, admin).query({ ...query, cursor: ids[0] }).expect(200);
    expect(legacy.body.items[0].eventId).toBe(ids[1]);
    expect(legacy.body.nextCursor).toBe(ids[1]);
    const sameInstant = await fixture.request('get', path, admin).query({ actor, action, from: '2026-01-05T10:32:00Z', to: time }).expect(200);
    expect(sameInstant.body.items).toHaveLength(2);
  });

  it('requires audit permission and rejects invalid filters before attaching a download', async () => {
    await fixture.request('get', path + '/export').expect(401);
    for (const role of ['user', 'support', 'client_admin'] as const) {
      const restricted = await fixture.createActor({ roles: [role] });
      const denied = await fixture.request('get', path + '/export', restricted).expect(403);
      expect(denied.headers['content-disposition']).toBeUndefined();
    }
    const admin = await fixture.createActor({ roles: ['security_admin'] });
    for (const query of [{ limit: 101 }, { limit: 0 }, { from: time, to: '2026-01-01T00:00:00Z' }, { cursor: 'invalid' }, { extra: 'rejected' }]) {
      const rejected = await fixture.request('get', path + '/export', admin).query(query).expect(400);
      expect(rejected.headers['content-disposition']).toBeUndefined();
    }
  });

  it('uses the exact fractional UTC window for HTTP history and the operator archive', async () => {
    await seed();
    const db = fixture.database;
    const prefix = '2026-01-05T10:32:00.';
    const at = (fraction: string) => prefix + fraction + 'Z';
    await db.collection('audit_events').updateOne({ _id: ids[1] }, { $set: { at: new Date(at('001')) } });
    await db.collection('audit_events').updateOne({ _id: ids[2] }, { $set: { at: new Date(at('002')) } });
    const admin = await fixture.createActor({ roles: ['security_admin'] });
    const query = { actor, action, from: at('0000001'), to: at('0019999') };
    for (const endpoint of [path, path + '/export']) {
      const page = await fixture.request('get', endpoint, admin).query(query).expect(200);
      expect(page.body.items.map((event: PublicAuditEvent) => event.eventId)).toEqual([ids[1]]);
      expect(page.body.nextCursor).toBeNull();
    }
    writeFileSync(input, JSON.stringify(query));
    expect(await exportAuditPage(db, archive, input)).toMatchObject({ count: 1, added: 1, nextCursor: null });
    expect(readdirSync(archive)).toEqual([ids[1] + '.json']);

    const exact = await fixture.request('get', path, admin).query({ ...query, from: at('0010000'), to: at('001') }).expect(200);
    expect(exact.body.items.map((event: PublicAuditEvent) => event.eventId)).toEqual([ids[1]]);
    const empty = await fixture.request('get', path, admin).query({ ...query, from: at('00110'), to: at('0011') }).expect(200);
    expect(empty.body).toEqual({ items: [], nextCursor: null });
    const inverted = { ...query, from: at('001101'), to: at('00110') };
    await fixture.request('get', path, admin).query(inverted).expect(400);
    writeFileSync(input, JSON.stringify(inverted));
    await expect(exportAuditPage(db, archive, input)).rejects.toMatchObject({ code: 'operator_input' });
  });

  it('reconciles a delayed grant revocation across archive CLI pages with database-only configuration', async () => {
    const db = fixture.database;
    const audit = fixture.app.get(AuditService);
    const revocations = fixture.app.get(RevocationService);
    const revocationAction = 'oidc.grant_revoked';
    // Control publication between CLI pages independently of the background timer.
    vi.spyOn(fixture.app.get(GrantAuditRecoveryService), 'drainBatch').mockResolvedValue(undefined);
    const unavailable = vi.spyOn(audit, 'publishGrantRevocation').mockRejectedValueOnce(new Error('Fixture delivery interrupted.'));
    try {
      await expect(revocations.grant(randomUUID(), 'provider_revocation', undefined, actor)).rejects.toMatchObject({ code: 'unavailable' });
    } finally { unavailable.mockRestore(); }
    const delayed = await db.collection('grant_revocation_outbox').findOne({ actor, action: revocationAction });
    if (!delayed) throw new Error('Expected a queued grant revocation.');
    const earlier = [1, 2, 3].map((offset) => ({
      ...audit.prepare({ actor, action: revocationAction }, new Date(delayed.at.getTime() - offset * 1000)),
      rawBody: 'private-fixture-value', metadata: { password: 'private-fixture-value' },
    }));
    await db.collection('audit_events').insertMany(earlier);
    const window = { actor, action: revocationAction, from: earlier[2].at.toISOString(), to: delayed.at.toISOString(), limit: 2 };
    writeFileSync(input, JSON.stringify(window));
    const { databaseName } = configureOperatorFixture(fixture);
    vi.stubEnv('KSSO_PUBLIC_ORIGIN', '');
    vi.stubEnv('KSSO_SIGNING_JWKS_FILE', join(temp, 'no-signing-key'));
    const page = async (cursor?: string) => {
      const args = ['audit:export', '--output', archive, '--input', input];
      if (cursor !== undefined) args.push('--cursor', cursor);
      const result = await invokeOperator(...args);
      expect(result).toMatchObject({ code: 0, error: '' });
      const report = JSON.parse(result.output);
      expect(report.databaseName).toBe(databaseName);
      return report;
    };
    try {
      const first = await page();
      expect(first).toMatchObject({ count: 2, added: 2, alreadyArchived: 0, nextCursor: expect.any(String) });
      const original = join(archive, earlier[0].eventId + '.json');
      const before = statSync(original);
      expect(before.mode & 0o777).toBe(0o400);
      expect(readFileSync(original, 'utf8')).not.toMatch(/private-fixture-value|rawBody|password|purgeAt/);
      expect(await page()).toMatchObject({ added: 0, alreadyArchived: 2, nextCursor: first.nextCursor });
      expect(statSync(original).ino).toBe(before.ino);
      await audit.publishGrantRevocation(delayed.eventId);
      expect(await page(first.nextCursor)).toMatchObject({ count: 1, added: 1, nextCursor: null });
      const file = join(archive, delayed.eventId + '.json');
      expect(readdirSync(archive)).not.toContain(delayed.eventId + '.json');
      const replay = await page();
      expect(replay).toMatchObject({ count: 2, added: 1, alreadyArchived: 1, nextCursor: expect.any(String) });
      expect(await page(replay.nextCursor)).toMatchObject({ count: 2, added: 0, alreadyArchived: 2, nextCursor: null });
      const stored = JSON.parse(readFileSync(file, 'utf8'));
      expect(stored).toMatchObject({ eventId: delayed.eventId, at: delayed.at.toISOString(), actor, action: revocationAction });
      expect(stored).not.toHaveProperty('purgeAt');
      expect(readdirSync(archive).sort()).toEqual([delayed, ...earlier].map((row) => row.eventId + '.json').sort());
    } finally { restoreOperatorEnvironment(); }
  });

  it('uses primary time for audit timestamps and retention across the API and operator archive', async () => {
    const admin = await fixture.createActor({ roles: ['security_admin'] });
    const db = fixture.database;
    const events = db.collection('audit_events');
    const audit = fixture.app.get(AuditService);
    const start = await db.primaryTime();
    vi.useFakeTimers({ toFake: ['Date'] });
    try {
      vi.setSystemTime(start.getTime() + 120_000);
      const id = await audit.record({ actor, action });
      const event = await events.findOne({ _id: id });
      if (!event) throw new Error('Expected the recorded audit event.');
      expect(event.at.getTime()).toBeGreaterThanOrEqual(start.getTime());
      expect(event.at.getTime()).toBeLessThanOrEqual((await db.primaryTime()).getTime());
      expect(event.purgeAt.getTime() - event.at.getTime()).toBe(fixture.settings.get('KSSO_AUDIT_RETENTION_DAYS') * 86_400_000);
      await events.updateOne({ _id: id }, { $set: { purgeAt: new Date(start.getTime() + 60_000) } });
      await events.insertOne({ ...audit.prepare({ actor, action }, start), purgeAt: new Date(start.getTime() - 1000) });
      for (const offset of [120_000, -120_000]) {
        vi.setSystemTime(start.getTime() + offset);
        const response = await fixture.request('get', path + '/export', admin).query({ actor, action }).expect(200);
        expect(response.body.items.map((item: PublicAuditEvent) => item.eventId)).toEqual([id]);
        expect(await exportAuditPage(db, archive, input)).toMatchObject({ count: 1, nextCursor: null });
        expect(readdirSync(archive)).toEqual([id + '.json']);
      }
    } finally { vi.useRealTimers(); }
  });

  it('exports the full restore review reference and keeps ordinary audit reasons bounded', async () => {
    const audit = fixture.app.get(AuditService);
    const reason = 'REVIEW-'.padEnd(158, 'X') + '📁';
    const admin = await fixture.createActor({ roles: ['security_admin'] });
    for (const [eventAction, expected] of [['operator.restore_reconciled', reason], [action, reason.slice(0, 128)]]) {
      const id = await audit.record({ actor, action: eventAction, metadata: { reason } });
      const filter = { actor, action: eventAction };
      const download = await fixture.request('get', path + '/export', admin).query(filter).expect(200);
      expect(download.body.items).toEqual([expect.objectContaining({ eventId: id, metadata: { reason: expected } })]);
      writeFileSync(input, JSON.stringify(filter));
      expect(await exportAuditPage(fixture.database, archive, input)).toMatchObject({ count: 1, added: 1 });
      expect(JSON.parse(readFileSync(join(archive, id + '.json'), 'utf8'))).toEqual(download.body.items[0]);
    }
  });

  it('counts an existing event only if its UTF-8 bytes match the export', async () => {
    const eventId = await fixture.app.get(AuditService).record({ actor, action, metadata: { reason: 'fixture \uFFFD' } });
    const exportPage = () => exportAuditPage(fixture.database, archive, input);
    expect(await exportPage()).toMatchObject({ added: 1, alreadyArchived: 0 });
    const file = join(archive, eventId + '.json');
    const original = readFileSync(file);
    const marker = Buffer.from('\uFFFD', 'utf8');
    const offset = original.indexOf(marker);
    expect(offset).toBeGreaterThanOrEqual(0);
    const damaged = Buffer.concat([original.subarray(0, offset), Buffer.from([0xff]), original.subarray(offset + marker.length)]);
    expect(damaged.toString('utf8')).toBe(original.toString('utf8'));
    chmodSync(file, 0o600);
    writeFileSync(file, damaged);
    chmodSync(file, 0o400);
    await expect(exportPage()).rejects.toMatchObject({ code: 'audit_archive_conflict' });
    expect(readFileSync(file)).toEqual(damaged);
    expect(readdirSync(archive)).toEqual([eventId + '.json']);
  });

  it('retains completed files on conflict and refuses symlinks or shared output', async () => {
    await seed();
    const first = join(archive, ids[2] + '.json');
    const conflict = join(archive, ids[0] + '.json');
    writeFileSync(conflict, 'different bytes', { mode: 0o600 });
    await expect(exportAuditPage(fixture.database, archive, input)).rejects.toMatchObject({ code: 'audit_archive_conflict' });
    expect(statSync(first).mode & 0o777).toBe(0o400);
    expect(readFileSync(conflict, 'utf8')).toBe('different bytes');
    expect(readdirSync(archive).sort()).toEqual([ids[0] + '.json', ids[2] + '.json']);
    rmSync(conflict); symlinkSync(input, conflict);
    await expect(exportAuditPage(fixture.database, archive, input)).rejects.toMatchObject({ code: 'audit_export_failed' });
    expect(JSON.parse(readFileSync(input, 'utf8'))).toEqual({ actor, action, limit: 2 });
    chmodSync(archive, 0o750);
    await expect(exportAuditPage(fixture.database, archive, input)).rejects.toMatchObject({ code: 'operator_output' });
  });

  it('withholds an entire page with a malformed stored event identifier', async () => {
    const event = fixture.app.get(AuditService).prepare({ actor, action }, await fixture.database.primaryTime());
    await fixture.database.collection('audit_events').insertOne({ ...event, eventId: 'invalid-stored-id' });
    const admin = await fixture.createActor({ roles: ['security_admin'] });
    const error = await fixture.request('get', path + '/export', admin).query({ actor, action }).expect(503);
    expect(error.body.error.code).toBe('audit_integrity');
    expect(error.text).not.toContain('invalid-stored-id');
    expect(error.headers['content-disposition']).toBeUndefined();
    await expect(exportAuditPage(fixture.database, archive, input)).rejects.toMatchObject({ code: 'audit_integrity' });
    expect(readdirSync(archive)).toEqual([]);
    const specification = await fixture.request('get', '/api/v1/internal/openapi.json', admin).expect(200);
    const operation = specification.body.paths[path + '/export'].get;
    expect(operation.security).toEqual([{ portalCookie: [], browserCookie: [] }]);
    expect(operation.parameters).toContainEqual(expect.objectContaining({ in: 'query', name: 'cursor' }));
    expect(operation.responses['200'].headers['Content-Disposition']).toBeDefined();
  });
});
