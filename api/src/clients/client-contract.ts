import { z } from 'zod';
import { publicMetadata } from './clients.service.js';

export const statusInput = z.object({ status: z.enum(['active', 'disabled']) }).strict();
export const clientView = z.object({
  id: z.string(), clientId: z.string(), name: z.string(), status: statusInput.shape.status,
  personal: z.boolean().optional(), workspaceId: z.string().optional(), disabledByAdmin: z.boolean().optional(),
  scopes: z.array(z.string()), requireMfa: z.boolean(), consent: z.enum(['explicit', 'trusted']), version: z.int(), metadata: publicMetadata,
});
export const clientResponse = z.object({ client: clientView });

export const clientSummaryView = z.object({
  activeUsers: z.int().nonnegative(),
  activeGrants: z.int().nonnegative(),
  offlineAccessUsers: z.int().nonnegative(),
  signIns24h: z.int().nonnegative(),
  signIns7d: z.int().nonnegative(),
  failedSignIns7d: z.int().nonnegative(),
  lastSignInAt: z.iso.datetime().nullable(),
  createdAt: z.iso.datetime(),
  updatedAt: z.iso.datetime(),
});

export const clientAuthorizedUserView = z.object({
  userId: z.string(),
  subject: z.string(),
  name: z.string(),
  email: z.string(),
  emailVerified: z.boolean(),
  status: z.enum(['invited', 'active', 'suspended', 'deleted']),
  scopes: z.array(z.string()),
  offlineAccess: z.boolean(),
  grantCount: z.int().positive(),
  firstAuthorizedAt: z.iso.datetime(),
  lastAuthorizedAt: z.iso.datetime(),
  expiresAt: z.iso.datetime(),
});

export const clientActivityView = z.object({
  eventId: z.string(),
  at: z.iso.datetime(),
  actor: z.string(),
  actorName: z.string().optional(),
  actorEmail: z.string().optional(),
  target: z.string(),
  action: z.string(),
  outcome: z.enum(['success', 'failure']),
  requestId: z.string().optional(),
  metadata: z.record(z.string(), z.union([z.string(), z.number(), z.boolean()])),
});

export const revokeResultView = z.object({
  revokedGrants: z.int().nonnegative(),
});
