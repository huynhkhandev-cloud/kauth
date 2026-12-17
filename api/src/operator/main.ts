import 'reflect-metadata';
import { NestFactory } from '@nestjs/core';
import { ConfigService } from '@nestjs/config';
import type { INestApplicationContext } from '@nestjs/common';
import { parseArgs } from 'node:util';
import { isAbsolute } from 'node:path';
import { MongoError, MongoErrorLabel } from 'mongodb';
import { OperatorService } from './operator.service.js';
import { StartupError, startupDiagnostic } from '../common/startup-error.js';
import { ApiError, isDependencyUnavailable } from '../common/errors.js';
import { IdentityImportService } from './identity-import.service.js';
import { ReencryptionService } from './reencryption.service.js';
import { readRestoreStatus, RestoreService } from './restore.service.js';
import { PortalRotationService } from './portal-rotation.service.js';
import { readRestoreState } from '../database/restore-state.js';
import { Database } from '../database/database.service.js';
import { assertMigrated, migrate, migrationStatus } from '../database/migrations.js';
import { exportAuditPage } from './audit-export.js';
import { writeKeyCandidate } from './key-candidate.js';
import { readProtectedBytes } from '../security/protected-file.js';

const commands = ['db:status', 'db:migrate', 'audit:export', 'admin:bootstrap', 'portal:provision', 'portal:status', 'portal:rotate', 'client:create', 'client:update', 'client:rotate', 'auth:restore-start', 'auth:restore-status', 'auth:invalidate-after-restore', 'auth:restore-complete', 'migration:plan', 'migration:check', 'migration:apply', 'migration:reconcile', 'migration:export', 'keys:references', 'keys:reencrypt', 'keys:retire-encryption', 'keys:retire-lookup'] as const;
const readOnlyCommands = ['db:status', 'portal:status', 'auth:restore-status', 'migration:plan', 'migration:check', 'migration:reconcile', 'migration:export', 'audit:export', 'keys:references'];
let app: INestApplicationContext | undefined;
let stage = 'operator_arguments';
let clientOutputPublished = false;

function operatorDiagnostic(error: unknown): string {
  if (error instanceof ApiError) return `[${error.code}] ${error.publicMessage}`;
  if (error instanceof StartupError || !commands.some((command) => command === stage)) return startupDiagnostic(error, stage);
  if (error instanceof MongoError && error.hasErrorLabel(MongoErrorLabel.UnknownTransactionCommitResult)) {
    const next = stage === 'admin:bootstrap'
      ? 'Repeat admin:bootstrap with the same database and protected input file.'
      : 'Reconcile the target database and any protected output before retrying.';
    return `[operator_commit_unknown] MongoDB reported an uncertain commit for ${stage}. ${next}`;
  }
  if (isDependencyUnavailable(error)) return `[operator_database_unavailable] A database operation timed out or was interrupted during ${stage}. Check database availability and the command outcome.`;
  return `[${stage}] The operator could not confirm command completion. Review the target and command inputs.`;
}

function protectedJsonOutput(path: string | undefined) {
  if (!path || !isAbsolute(path)) throw new ApiError('operator_output', 'Use --output with a new absolute file path.');
  let published: string | undefined;
  return (result: unknown): void => {
    const contents = `${JSON.stringify(result, null, 2)}\n`;
    if (published !== undefined) {
      try {
        if (contents === published && readProtectedBytes(path).equals(Buffer.from(published, 'utf8'))) return;
      } catch { /* The file disappeared or no longer meets protected-file requirements. */ }
      throw new ApiError('operator_output', 'Could not verify the previously published result during a transaction retry. Reconcile the protected output.');
    }
    try { writeKeyCandidate(path, contents); }
    catch { throw new ApiError('operator_output', 'Could not publish and sync the protected result. Inspect the output path before retrying.'); }
    published = contents;
  };
}
try {
  const { values, positionals } = parseArgs({ allowPositionals: true, strict: true, options: {
    input: { type: 'string' }, output: { type: 'string' }, cursor: { type: 'string' }, 'client-id': { type: 'string' },
    'confirm-database': { type: 'string' }, 'manifest-sha256': { type: 'string' }, 'manifest-id': { type: 'string' }, 'legacy-issuer': { type: 'string' },
    kid: { type: 'string' }, 'batch-size': { type: 'string' }, collection: { type: 'string' },
    'backups-reviewed': { type: 'boolean' }, 'replicas-stopped': { type: 'boolean' },
    'expected-version': { type: 'string' }, 'operation-id': { type: 'string' }, 'factor-policy': { type: 'string' },
    'factors-reviewed': { type: 'boolean' }, 'reconciliation-reviewed': { type: 'boolean' },
    'review-reference': { type: 'string' }, help: { type: 'boolean' },
  } });
  const command = positionals[0];
  if (values.help || !command) console.info(`K-SSO operator commands: ${commands.join(', ')}\nDatabase mutations require --confirm-database NAME. audit:export takes --output /absolute/private-directory and an optional --input filter file. Input files require --input /absolute/file and 0600 permissions. Secret/key/identity-artifact outputs require --output /absolute/new-file. migration:apply requires --manifest-sha256. migration:reconcile compares --input REVIEWED_MANIFEST with the applied batch and current accounts. For migration:export or migration:reconcile of histories missing the target issuer, supply --legacy-issuer ORIGINAL_KSSO_ISSUER. Key retirement requires --backups-reviewed and --replicas-stopped. portal:rotate requires --input NEW_SECRET_FILE --expected-version N --replicas-stopped. Restore starts with --factor-policy, resumes with --operation-id and bounded --batch-size, and completes only with reviewed reconciliation. Consult docs/13-operator-commands.md. No HTTP server or mail worker is started.`);
  else {
    if (positionals.length !== 1 || !commands.includes(command as typeof commands[number])) throw new ApiError('operator_command', 'Unknown operator command. Use --help.');
    if (values.input && !isAbsolute(values.input)) throw new ApiError('operator_input', '--input must be an absolute path.');
    const output = ['client:create', 'client:rotate', 'migration:plan', 'migration:export', 'keys:retire-encryption', 'keys:retire-lookup'].includes(command)
      ? protectedJsonOutput(values.output) : undefined;
    const publishClientOutput = (result: unknown) => {
      if (!output) throw new ApiError('operator_output', 'A protected output file is required for client secrets.');
      output(result);
      clientOutputPublished = true;
    };
    const acceptsIncompleteCatalog = command === 'db:status' || command === 'db:migrate' || command === 'auth:restore-status';
    stage = 'operator_configuration';
    const rootModule = acceptsIncompleteCatalog || command === 'audit:export'
      ? (await import('./migration.module.js')).MigrationModule
      : (await import('./operator.module.js')).OperatorModule;
    stage = 'operator_database_initialization';
    app = await NestFactory.createApplicationContext(rootModule, { logger: false, abortOnError: false });
    stage = 'operator_database_target';
    const db = app.get(Database).connection.db!;
    if (!readOnlyCommands.includes(command)) {
      const name = values['confirm-database'];
      if (!name || name !== app.get(ConfigService).getOrThrow<string>('MONGODB_NAME') || name !== db.databaseName) {
        throw new ApiError('operator_database_confirmation', 'The confirmation must match MONGODB_NAME and the connected database. Review db:status before a mutation.');
      }
    }
    stage = 'operator_database_preflight';
    if (!acceptsIncompleteCatalog) await assertMigrated(db);
    if (!readOnlyCommands.includes(command) && !command.startsWith('auth:') && command !== 'db:migrate') {
      const restore = await readRestoreState(db);
      if (restore?.status === 'invalidating') throw new ApiError('restore_in_progress', 'Finish bounded restore invalidation before performing other operator mutations.', 409);
    }
    let result: unknown;
    // Only commands from the fixed inventory above reach diagnostic output.
    stage = command;
    switch (command) {
      case 'db:status':
        result = { ...await migrationStatus(db), checkedAt: new Date().toISOString() };
        break;
      case 'audit:export': result = await exportAuditPage(app.get(Database), values.output, values.input, values.cursor); break;
      case 'db:migrate': result = await migrate(db); break;
      case 'admin:bootstrap': result = await app.get(OperatorService).bootstrap(values.input); break;
      case 'portal:provision': result = await app.get(OperatorService).provisionPortal(); break;
      case 'portal:status': result = await app.get(PortalRotationService).status(); break;
      case 'portal:rotate': result = await app.get(PortalRotationService).rotate(values.input, values['expected-version'], values['replicas-stopped'] === true); break;
      case 'client:create': await app.get(OperatorService).createClient(values.input, publishClientOutput); break;
      case 'client:update': result = await app.get(OperatorService).updateClient(values.input); break;
      case 'client:rotate': await app.get(OperatorService).rotateClient(values['client-id'], publishClientOutput); break;
      case 'auth:restore-start': result = await app.get(RestoreService).start(values['factor-policy'], values['replicas-stopped'] === true, values['factors-reviewed'] === true); break;
      case 'auth:restore-status': result = await readRestoreStatus(db); break;
      case 'auth:invalidate-after-restore': result = await app.get(RestoreService).batch(values['operation-id'], values['batch-size'], values['replicas-stopped'] === true); break;
      case 'auth:restore-complete': result = await app.get(RestoreService).complete(values['operation-id'], values['replicas-stopped'] === true, values['reconciliation-reviewed'] === true, values['factors-reviewed'] === true, values['review-reference']); break;
      case 'migration:plan': result = app.get(IdentityImportService).plan(values.input); break;
      case 'migration:check': {
        const review = await app.get(IdentityImportService).check(values.input);
        result = review;
        if (!review.ready) process.exitCode = 2;
        break;
      }
      case 'migration:apply': result = await app.get(IdentityImportService).apply(values.input, values['manifest-sha256']); break;
      case 'migration:reconcile': {
        const comparison = await app.get(IdentityImportService).reconcile(values.input, values['legacy-issuer']);
        result = comparison;
        if (!comparison.matchesImport) process.exitCode = 2;
        break;
      }
      case 'migration:export': result = await app.get(IdentityImportService).export(values['manifest-id'], values['legacy-issuer']); break;
      case 'keys:references': result = await app.get(ReencryptionService).references(values.kid); break;
      case 'keys:reencrypt': result = await app.get(ReencryptionService).batch(values['batch-size'], values.collection); break;
      case 'keys:retire-encryption': result = await app.get(ReencryptionService).retirementCandidate('encryption', values.kid, values['backups-reviewed'] === true, values['replicas-stopped'] === true); break;
      case 'keys:retire-lookup': result = await app.get(ReencryptionService).retirementCandidate('lookup', values.kid, values['backups-reviewed'] === true, values['replicas-stopped'] === true); break;
    }
    if (output) {
      // Client-secret commands have already published inside their transaction.
      if (result !== undefined) output(result);
      console.info('Operation completed. The result was written to the protected output file.');
    }
    else console.info(JSON.stringify(result, null, 2));
  }
} catch (error) {
  console.error(operatorDiagnostic(error));
  if (clientOutputPublished) console.error('A client result was published. Confirm the active credential before deploying it or retrying the command.');
  process.exitCode = 1;
} finally {
  try { await app?.close(); }
  catch (error) {
    console.error(startupDiagnostic(error, 'operator_shutdown'));
    process.exitCode = 1;
  }
}
