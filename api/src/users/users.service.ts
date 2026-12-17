import { Injectable } from '@nestjs/common';
import { randomUUID } from 'node:crypto';
import type { ClientSession } from 'mongodb';
import { Database } from '../database/database.service.js';
import type { Role, User } from '../database/entities.js';
import { mailboxSchema, normalizeEmail } from '../common/validation.js';
import { ApiError } from '../common/errors.js';
import { hasVerifiedEmail } from './email-verification.js';

export const profileProjection = {
  _id: 1, subject: 1, email: 1, emailVerifiedAt: 1, name: 1, status: 1, createdAt: 1,
} as const satisfies Partial<Record<keyof User, 1>>;
export type ProfileFields = Pick<User, keyof typeof profileProjection>;

@Injectable()
export class UsersService {
  constructor(private readonly db: Database) {}

  findById(id: string, session?: ClientSession): Promise<User | null> { return this.db.collection('users').findOne({ _id: id }, { session }); }
  findByEmail(email: string): Promise<User | null> { return this.db.collection('users').findOne({ emailNormalized: normalizeEmail(email) }); }
  findBySubject(subject: string): Promise<User | null> { return this.db.collection('users').findOne({ subject }); }

  async active(id: string, session?: ClientSession): Promise<User> {
    const user = await this.findById(id, session);
    if (!user || user.status !== 'active' || !hasVerifiedEmail(user)) throw new ApiError('account_unavailable', 'This account is not available.', 401);
    return user;
  }

  async roles(userId: string, session?: ClientSession): Promise<Role[]> {
    return (await this.db.collection('role_assignments').find({ userId, scope: 'global' }, { session, projection: { role: 1 } }).toArray()).map((entry) => entry.role);
  }

  async create(input: { email: string; name: string; roles: Role[]; actor: string }, session: ClientSession): Promise<User> {
    const mailbox = mailboxSchema.safeParse(input.email);
    if (!mailbox.success) throw new ApiError('invalid_input', 'A valid email address is required to create an account.');
    const subject = randomUUID();
    const createdAt = await this.db.primaryTime(session);
    const user: User = {
      _id: subject, subject, email: mailbox.data, emailNormalized: mailbox.data.toLowerCase(),
      name: input.name, emailVerifiedAt: createdAt, status: 'active', credentialVersion: 1, sessionVersion: 1,
      createdAt, updatedAt: createdAt,
    };
    await this.db.collection('users').insertOne(user, { session });
    for (const role of new Set<Role>(['user', ...input.roles])) {
      await this.db.collection('role_assignments').insertOne({ _id: randomUUID(), userId: user._id, role, scope: 'global', assignedBy: input.actor, createdAt }, { session });
    }
    return user;
  }

  publicProfile(user: ProfileFields) {
    return { id: user._id, subject: user.subject, email: user.email, emailVerified: hasVerifiedEmail(user), name: user.name, status: user.status, createdAt: user.createdAt };
  }
}
