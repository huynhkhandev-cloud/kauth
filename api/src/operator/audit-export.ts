import { randomUUID } from 'node:crypto';
import { closeSync, constants, fchmodSync, fstatSync, fsyncSync, linkSync, openSync, unlinkSync, writeFileSync } from 'node:fs';
import { isAbsolute, join, resolve } from 'node:path';
import { auditCursor, auditQuery, readAuditPage, type PublicAuditEvent } from '../audit/audit-query.js';
import { ApiError } from '../common/errors.js';
import type { Database } from '../database/database.service.js';
import { readProtectedBytes } from '../security/protected-file.js';
import { protectedInput } from './protected-input.js';

// Publish a complete file without replacing a prior export, even when two operators race.
function appendEvent(directory: string, event: PublicAuditEvent): boolean {
  const file = join(directory, `${event.eventId}.json`); // The reader validates eventId as a UUID.
  const contents = Buffer.from(JSON.stringify(event) + '\n', 'utf8');
  const staging = join(directory, `.pending-${randomUUID()}`);
  const fd = openSync(staging, 'wx', 0o600);
  try {
    try {
      writeFileSync(fd, contents);
      fchmodSync(fd, 0o400);
      fsyncSync(fd);
    } finally { closeSync(fd); }
    try { linkSync(staging, file); }
    catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
      if (!readProtectedBytes(file).equals(contents)) throw new ApiError('audit_archive_conflict', 'An archived event with the same ID has different content. Review the archive before continuing.', 409);
      return false;
    }
    return true;
  } finally { unlinkSync(staging); }
}

export async function exportAuditPage(db: Database, directory?: string, inputFile?: string, cursor?: string) {
  if (!directory || !isAbsolute(directory)) throw new ApiError('operator_output', 'Choose an existing private archive directory with an absolute --output path.');
  const query = inputFile === undefined ? auditQuery.parse({}) : protectedInput(inputFile, auditQuery);
  if (cursor !== undefined) {
    if (!auditCursor.safeParse(cursor).success) throw new ApiError('operator_input', 'Use a cursor returned by the audit export.');
    query.cursor = cursor;
  }
  const root = resolve(directory);
  let dir: number | undefined;
  try {
    const { items, nextCursor } = await readAuditPage(db, query);
    dir = openSync(root, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW);
    const info = fstatSync(dir);
    if ((info.mode & 0o077) !== 0 || (process.getuid && info.uid !== process.getuid())) throw new ApiError('operator_output', 'The archive directory must be owner-only and owned by the operator.');
    let added = 0;
    for (const event of items) if (appendEvent(root, event)) added++;
    fsyncSync(dir);
    return { databaseName: db.connection.db!.databaseName, count: items.length, added, alreadyArchived: items.length - added, nextCursor };
  } catch (error) {
    if (error instanceof ApiError) throw error;
    throw new ApiError('audit_export_failed', 'Could not complete the audit export. Check database access and the private archive filesystem before retrying the page.', 503);
  } finally { if (dir !== undefined) closeSync(dir); }
}
