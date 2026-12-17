import { Injectable } from '@nestjs/common';
import { randomUUID } from 'node:crypto';
import { MongoErrorLabel, MongoServerError } from 'mongodb';
import { z } from 'zod';
import { Database } from '../database/database.service.js';
import { Settings } from '../config/settings.js';
import { UsersService } from '../users/users.service.js';
import { hasVerifiedEmail, matchesAccountEmail } from '../users/email-verification.js';
import { PasswordService } from '../credentials/password.service.js';
import { ClientsService, clientInputSchema } from '../clients/clients.service.js';
import { KeyringService } from '../security/keyring.service.js';
import { AuditService } from '../audit/audit.service.js';
import { OutboxService } from '../mail/mail.service.js';
import { emailSchema, passwordSchema, normalizeEmail, unpairedSurrogate } from '../common/validation.js';
import { ApiError } from '../common/errors.js';
import { protectedInput } from './protected-input.js';

const bootstrapInput = z.object({ email: emailSchema, name: z.string().trim().min(1).max(100), password: passwordSchema }).strict();

@Injectable()
export class OperatorService {
  constructor(private readonly db: Database, private readonly settings: Settings, private readonly users: UsersService, private readonly passwords: PasswordService, private readonly clients: ClientsService, private readonly keys: KeyringService, private readonly audit: AuditService, private readonly outbox: OutboxService) {}

  async bootstrap(inputPath: string | undefined) {
    const input = protectedInput(inputPath, bootstrapInput);
    const emailNormalized = normalizeEmail(input.email);
    const users = this.db.collection('users');
    // An idempotent repeat does not set a password. Prepare a new credential
    // only for an unused address, outside the administration transaction.
    const previous = await users.findOne({ emailNormalized }, { projection: { _id: 1 } });
    let hash: string | undefined;
    if (!previous) {
      if (unpairedSurrogate.test(input.name)) throw new ApiError('operator_input', 'Use a valid Unicode name for the new administrator.');
      this.passwords.validate(input.password, input.email);
      hash = await this.passwords.hash(input.password);
    }
    return this.db.transaction(async (session) => {
      await this.db.serializeAdministration(session);
      const existing = await users.findOne({ emailNormalized }, { session });
      const roles = this.db.collection('role_assignments');
      if (existing?.status === 'active' && hasVerifiedEmail(existing) && matchesAccountEmail(existing, emailNormalized) &&
        await roles.findOne({ userId: existing._id, role: 'security_admin', scope: 'global' }, { session, projection: { _id: 1 } })) {
        return { created: false, userId: existing._id, message: 'The administrator already exists. Credentials and roles were not changed.' };
      }
      if (existing || await roles.findOne({ role: 'security_admin' }, { session, projection: { _id: 1 } })) throw new ApiError('bootstrap_unavailable', 'Bootstrap requires an unused email and no previously assigned security administrator. Use the normal administration or reviewed recovery workflow.');
      if (hash === undefined) throw new ApiError('bootstrap_conflict', 'The account changed during bootstrap. Retry with the reviewed input.', 409);
      const user = await this.users.create({ email: input.email, name: input.name, roles: ['security_admin'], actor: 'operator:cli' }, session).catch((error: unknown) => {
        // A signup can take the email after this snapshot. Recheck the committed owner and roles together.
        if (error instanceof MongoServerError && error.code === 11000 && error.keyValue?.emailNormalized === emailNormalized) {
          error.addErrorLabel(MongoErrorLabel.TransientTransactionError);
        }
        throw error;
      });
      await this.db.collection('password_credentials').insertOne({ _id: randomUUID(), userId: user._id, hash, changedAt: user.createdAt }, { session });
      await this.db.collection('users').updateOne({ _id: user._id }, { $set: { requireMfaEnrollment: true } }, { session });
      await this.audit.record({ actor: 'operator:cli', target: user._id, action: 'operator.admin_bootstrapped' }, session);
      await this.outbox.notify(user.email, 'K-SSO administrator account created', 'An operator created your account. Your first sign-in requires authenticator enrollment before administration becomes available.', session);
      return { created: true, userId: user._id, mfaEnrollmentRequired: true };
    });
  }

  async provisionPortal() {
    const input = clientInputSchema.parse({ clientId: this.settings.get('KSSO_PORTAL_CLIENT_ID'), name: 'K-SSO account portal', redirectUris: [this.settings.portalRedirectUri], postLogoutRedirectUris: [`${this.settings.origin}/signed-out`], scopes: ['openid', 'profile', 'email'], requireMfa: true, consent: 'trusted', tokenEndpointAuthMethod: 'client_secret_basic' });
    const existing = await this.db.collection('client_policies').findOne({ clientId: input.clientId });
    if (!existing) {
      try {
        await this.clients.save(input, 'operator:cli', { suppliedSecret: this.keys.portalSecret });
        return { created: true, clientId: input.clientId, secretStoredIn: 'KSSO_PORTAL_CLIENT_SECRET_FILE' };
      } catch (error) {
        // Another operator may have provisioned the same ID after the initial read.
        if (!(error instanceof ApiError && error.code === 'client_conflict')) throw error;
      }
    }
    await this.clients.assertPortalConfiguration();
    return { created: false, clientId: input.clientId };
  }

  async createClient(inputPath: string | undefined, prepareOutput: (result: unknown) => void) {
    await this.clients.save(protectedInput(inputPath, clientInputSchema), 'operator:cli', { prepareOutput });
  }
  async updateClient(inputPath: string | undefined) {
    const schema = clientInputSchema.extend({ version: z.number().int().positive() });
    const { version, ...input } = protectedInput(inputPath, schema);
    return this.clients.save(input, 'operator:cli', { update: true, expectedVersion: version });
  }
  async rotateClient(clientId: string | undefined, prepareOutput: (result: unknown) => void) {
    if (!clientId) throw new ApiError('operator_input', '--client-id is required.');
    await this.clients.rotateSecret(clientId, 'operator:cli', prepareOutput);
  }

}
