import { Injectable } from '@nestjs/common';
import { createHash, randomUUID } from 'node:crypto';
import type { ClientSession } from 'mongodb';
import { z } from 'zod';
import { AuditService } from '../audit/audit.service.js';
import { AuthorizationService } from '../authorization/authorization.service.js';
import { ApiError } from '../common/errors.js';
import { mailboxSchema, unpairedSurrogate } from '../common/validation.js';
import { Database } from '../database/database.service.js';
import type { GeneralSettingsState, GeneralSettingsVersion } from '../database/entities.js';
import type { Principal } from '../portal/sessions.service.js';

const STATE_DOC_ID = 'singleton';
const CACHE_TTL_MS = 5 * 60 * 1000;

const safeText = (min: number, max: number) =>
  z.string().trim().min(min).max(max)
    .refine((value) => !/[\p{Cc}<>]/u.test(value) && !unpairedSurrogate.test(value), 'Plain text without control characters or HTML tags is required.');

export const e164PhoneSchema = z.string().trim().regex(/^\+[1-9]\d{6,14}$/, 'Enter a valid E.164 phone number (e.g. +84901234567).');

export const ianaTimeZoneSchema = z.string().trim().min(1).max(64).refine((tz) => {
  try {
    Intl.DateTimeFormat(undefined, { timeZone: tz });
    return true;
  } catch {
    return false;
  }
}, 'Enter a valid IANA time zone.');

export const generalSettingsDraftInputSchema = z.object({
  expectedVersion: z.number().int().min(0).optional(),
  expectedRevision: z.number().int().positive().optional(),
  support: z.object({
    email: mailboxSchema.refine((value) => !/[\r\n\p{Cc}]/u.test(value)),
    phoneE164: e164PhoneSchema,
    hours: z.object({
      vi: safeText(1, 160),
      en: safeText(1, 160),
    }).strict(),
    timeZone: ianaTimeZoneSchema.default('Asia/Ho_Chi_Minh'),
  }).strict(),
  business: z.object({
    displayName: safeText(1, 120),
    legalName: safeText(1, 200),
    address: safeText(1, 300),
    taxId: safeText(0, 64).default(''),
  }).strict(),
  note: safeText(0, 240).optional(),
}).strict();

export const verifyGeneralSettingsInputSchema = z.object({
  version: z.number().int().positive(),
  expectedRevision: z.number().int().positive().optional(),
  channel: z.enum(['email', 'phone', 'both']),
  evidence: safeText(3, 200),
}).strict();

export const publishGeneralSettingsInputSchema = z.object({
  expectedVersion: z.number().int().positive(),
  expectedRevision: z.number().int().positive().optional(),
  effectiveAt: z.iso.datetime().optional(),
}).strict();

export const rollbackGeneralSettingsInputSchema = z.object({
  targetVersion: z.number().int().positive(),
  expectedPublishedVersion: z.number().int().positive().optional(),
  reason: safeText(3, 200),
}).strict();

export interface PublicGeneralSettingsDto {
  version: number | null;
  status: 'published' | 'unconfigured';
  publishedAt: string | null;
  effectiveAt: string | null;
  commercialContactReady: boolean;
  support: {
    email: string | null;
    mailto: string | null;
    phoneE164: string | null;
    phoneDisplay: string | null;
    tel: string | null;
    hours: { vi: string; en: string };
    timeZone: string;
  };
  business: {
    displayName: string;
    legalName: string;
    address: string;
    taxId: string;
  };
  etag: string;
}

export function formatPhoneDisplay(e164: string): string {
  if (!e164) return '';
  if (e164.startsWith('+84') && e164.length >= 11) {
    const national = `0${e164.slice(3)}`;
    if (national.length === 10) return `${national.slice(0, 4)} ${national.slice(4, 7)} ${national.slice(7)}`;
    if (national.length === 11) return `${national.slice(0, 4)} ${national.slice(4, 7)} ${national.slice(7)}`;
    return `+84 ${e164.slice(3)}`;
  }
  return e164;
}

function buildPublicDto(record: GeneralSettingsVersion | null): PublicGeneralSettingsDto {
  if (!record || record.status !== 'published') {
    const empty: Omit<PublicGeneralSettingsDto, 'etag'> = {
      version: null,
      status: 'unconfigured',
      publishedAt: null,
      effectiveAt: null,
      commercialContactReady: false,
      support: {
        email: null,
        mailto: null,
        phoneE164: null,
        phoneDisplay: null,
        tel: null,
        hours: { vi: 'Thứ 2 – Thứ 6, 08:30 – 17:30', en: 'Mon – Fri, 08:30 – 17:30' },
        timeZone: 'Asia/Ho_Chi_Minh',
      },
      business: {
        displayName: 'KWork Account (K-SSO)',
        legalName: '',
        address: '',
        taxId: '',
      },
    };
    const etag = `"gs-v0-${createHash('sha256').update(JSON.stringify(empty)).digest('hex').slice(0, 12)}"`;
    return { ...empty, etag };
  }

  const verifiedEmail = record.support.emailVerified && record.support.email ? record.support.email : null;
  const verifiedPhone = record.support.phoneVerified && record.support.phoneE164 ? record.support.phoneE164 : null;
  const payload: Omit<PublicGeneralSettingsDto, 'etag'> = {
    version: record.version,
    status: 'published',
    publishedAt: record.publishedAt?.toISOString() ?? null,
    effectiveAt: record.effectiveAt?.toISOString() ?? null,
    commercialContactReady: Boolean(verifiedEmail && verifiedPhone && record.business.legalName.trim().length > 0),
    support: {
      email: verifiedEmail,
      mailto: verifiedEmail ? `mailto:${verifiedEmail}` : null,
      phoneE164: verifiedPhone,
      phoneDisplay: verifiedPhone ? formatPhoneDisplay(verifiedPhone) : null,
      tel: verifiedPhone ? `tel:${verifiedPhone}` : null,
      hours: { ...record.support.hours },
      timeZone: record.support.timeZone,
    },
    business: {
      displayName: record.business.displayName,
      legalName: record.business.legalName,
      address: record.business.address,
      taxId: record.business.taxId,
    },
  };
  const digest = createHash('sha256').update(JSON.stringify(payload)).digest('hex').slice(0, 16);
  return { ...payload, etag: `"gs-v${record.version}-${digest}"` };
}

function serializeVersion(record: GeneralSettingsVersion) {
  const revision = record.revision ?? 1;
  return {
    id: record._id,
    version: record.version,
    revision,
    etag: `"gs-v${record.version}-r${revision}"`,
    status: record.status,
    support: {
      email: record.support.email,
      emailVerified: record.support.emailVerified,
      emailVerifiedAt: record.support.emailVerifiedAt?.toISOString() ?? null,
      phoneE164: record.support.phoneE164,
      phoneDisplay: formatPhoneDisplay(record.support.phoneE164),
      phoneVerified: record.support.phoneVerified,
      phoneVerifiedAt: record.support.phoneVerifiedAt?.toISOString() ?? null,
      hours: record.support.hours,
      timeZone: record.support.timeZone,
    },
    business: record.business,
    effectiveAt: record.effectiveAt?.toISOString() ?? null,
    publishedAt: record.publishedAt?.toISOString() ?? null,
    publishedBy: record.publishedBy ?? null,
    createdAt: record.createdAt.toISOString(),
    createdBy: record.createdBy,
    updatedAt: record.updatedAt.toISOString(),
    updatedBy: record.updatedBy,
    note: record.note ?? null,
    rollbackFromVersion: record.rollbackFromVersion ?? null,
  };
}

@Injectable()
export class GeneralSettingsService {
  private cached?: { dto: PublicGeneralSettingsDto; expiresAt: number };
  private lastKnownGood?: PublicGeneralSettingsDto;
  private cacheEpoch = 0;

  constructor(
    private readonly db: Database,
    private readonly auth: AuthorizationService,
    private readonly audit: AuditService,
  ) {}

  invalidateCache(): void {
    this.cacheEpoch += 1;
    this.cached = undefined;
  }

  /** Public allowlisted settings reader with explicit HTTP cacheability signal (disables HTTP caching for fallback/stale reads). */
  async getPublishedForHttp(session?: ClientSession): Promise<{ dto: PublicGeneralSettingsDto; cacheable: boolean }> {
    if (!session && this.cached && Date.now() < this.cached.expiresAt) {
      return { dto: this.cached.dto, cacheable: true };
    }
    const readEpoch = this.cacheEpoch;
    try {
      const state = await this.db.collection('general_settings_state').findOne({ _id: STATE_DOC_ID }, { session });
      let record: GeneralSettingsVersion | null = null;
      if (state?.publishedVersion) {
        record = await this.db.collection('general_settings_versions').findOne(
          { version: state.publishedVersion, status: 'published' },
          { session },
        );
        // Handle concurrent publish that archived the previously pointed version between the two reads
        if (!record) {
          const refreshedState = await this.db.collection('general_settings_state').findOne({ _id: STATE_DOC_ID }, { session });
          const targetVersion = refreshedState?.publishedVersion ?? state.publishedVersion;
          record = await this.db.collection('general_settings_versions').findOne(
            { version: targetVersion, status: 'published' },
            { session },
          );
          if (!record) {
            // Double-publish race: serve archived version strictly as an UNCACHED fallback — NEVER cache or overwrite lastKnownGood!
            const exactVersion = await this.db.collection('general_settings_versions').findOne(
              { version: targetVersion },
              { session },
            );
            if (exactVersion && exactVersion.status === 'archived') {
              return { dto: buildPublicDto({ ...exactVersion, status: 'published' }), cacheable: false };
            }
          }
        }
        // Never cache an empty 'unconfigured' DTO or overwrite lastKnownGood when a published pointer exists!
        if (!record) {
          if (!session && this.lastKnownGood) return { dto: this.lastKnownGood, cacheable: false };
          throw new ApiError('unavailable', 'Published general settings version is temporarily unavailable.', 503);
        }
      }
      const dto = buildPublicDto(record);
      // Only update cache & lastKnownGood if no concurrent publish invalidated the cache during our read!
      const staleEpoch = !session && this.cacheEpoch !== readEpoch;
      if (!session && !staleEpoch) {
        this.cached = { dto, expiresAt: Date.now() + CACHE_TTL_MS };
        this.lastKnownGood = dto;
      }
      return { dto, cacheable: !staleEpoch };
    } catch (error) {
      if (!session && this.lastKnownGood) return { dto: this.lastKnownGood, cacheable: false };
      throw error;
    }
  }

  /** Public allowlisted settings reader with 5-minute TTL, concurrent-publish retry, and last-known-good fallback. */
  async getPublished(session?: ClientSession): Promise<PublicGeneralSettingsDto> {
    const { dto } = await this.getPublishedForHttp(session);
    return dto;
  }

  /** Snapshot frozen on quotes, orders, receipts, and transactional emails. */
  async snapshotForTransaction(session?: ClientSession) {
    const pub = await this.getPublished(session);
    return {
      version: pub.version,
      supportEmail: pub.support.email ?? '',
      supportPhoneE164: pub.support.phoneE164 ?? '',
      legalName: pub.business.legalName,
      displayName: pub.business.displayName,
      taxId: pub.business.taxId,
      address: pub.business.address,
    };
  }

  async getAdminOverview() {
    const state = await this.db.collection('general_settings_state').findOne({ _id: STATE_DOC_ID });
    const versions = await this.db.collection('general_settings_versions')
      .find({})
      .sort({ version: -1 })
      .limit(25)
      .toArray();
    const published = state?.publishedVersion
      ? versions.find((v) => v.version === state.publishedVersion) ?? null
      : null;
    const draft = state?.draftVersion
      ? versions.find((v) => v.version === state.draftVersion) ?? null
      : null;
    return {
      publishedVersion: state?.publishedVersion ?? null,
      draftVersion: state?.draftVersion ?? null,
      latestVersion: state?.latestVersion ?? 0,
      published: published ? serializeVersion(published) : null,
      draft: draft ? serializeVersion(draft) : null,
      publicPreview: buildPublicDto(published),
      history: versions.map(serializeVersion),
    };
  }

  async getDraft() {
    const state = await this.db.collection('general_settings_state').findOne({ _id: STATE_DOC_ID });
    if (!state?.draftVersion) return { draft: null, latestVersion: state?.latestVersion ?? 0 };
    const draft = await this.db.collection('general_settings_versions').findOne({ version: state.draftVersion });
    return { draft: draft ? serializeVersion(draft) : null, latestVersion: state.latestVersion };
  }

  async saveDraft(
    principal: Principal,
    input: z.infer<typeof generalSettingsDraftInputSchema>,
    ifMatch?: { version?: number; revision?: number },
  ) {
    const expectedVersion = ifMatch?.version ?? input.expectedVersion;
    const expectedRevision = ifMatch?.revision ?? input.expectedRevision;
    return this.db.transaction(async (session) => {
      const actor = await this.auth.lock(principal, session, { permission: 'general_settings:write', mfa: true });
      const now = await this.db.lockState('settings:general', session);
      const stateCol = this.db.collection('general_settings_state');
      const versionsCol = this.db.collection('general_settings_versions');
      const state: GeneralSettingsState = (await stateCol.findOne({ _id: STATE_DOC_ID }, { session })) ?? {
        _id: STATE_DOC_ID,
        publishedVersion: null,
        draftVersion: null,
        latestVersion: 0,
        updatedAt: now,
        updatedBy: actor.user._id,
      };
      const currentDraft = state.draftVersion
        ? await versionsCol.findOne({ version: state.draftVersion }, { session })
        : null;
      const currentPublished = state.publishedVersion
        ? await versionsCol.findOne({ version: state.publishedVersion }, { session })
        : null;

      const editingExistingDraft = Boolean(currentDraft && (currentDraft.status === 'draft' || currentDraft.status === 'verifying'));
      if (editingExistingDraft && currentDraft) {
        if (expectedVersion === undefined || expectedRevision === undefined) {
          throw new ApiError(
            'precondition_required',
            'Provide the current draft version and revision (If-Match ETag or expectedVersion/expectedRevision) before updating an existing draft.',
            428,
          );
        }
        if (expectedVersion !== currentDraft.version || expectedRevision !== (currentDraft.revision ?? 1)) {
          throw new ApiError('version_conflict', 'General settings draft changed concurrently. Reload before saving.', 409);
        }
      } else if (expectedVersion !== undefined && expectedVersion !== state.latestVersion) {
        throw new ApiError('version_conflict', 'General settings were updated by another administrator. Reload before saving.', 409);
      }

      const normalizedEmail = input.support.email.trim().toLowerCase();
      const referenceContact = currentDraft?.support ?? currentPublished?.support;
      const emailUnchangedAndVerified =
        Boolean(referenceContact?.emailVerified) && referenceContact?.email.toLowerCase() === normalizedEmail;
      const phoneUnchangedAndVerified =
        Boolean(referenceContact?.phoneVerified) && referenceContact?.phoneE164 === input.support.phoneE164;

      const nextSupport = {
        email: normalizedEmail,
        emailVerified: emailUnchangedAndVerified,
        ...(emailUnchangedAndVerified
          ? { emailVerifiedAt: referenceContact?.emailVerifiedAt, emailVerifiedBy: referenceContact?.emailVerifiedBy }
          : {}),
        phoneE164: input.support.phoneE164,
        phoneVerified: phoneUnchangedAndVerified,
        ...(phoneUnchangedAndVerified
          ? { phoneVerifiedAt: referenceContact?.phoneVerifiedAt, phoneVerifiedBy: referenceContact?.phoneVerifiedBy }
          : {}),
        hours: { vi: input.support.hours.vi, en: input.support.hours.en },
        timeZone: input.support.timeZone,
      };

      const status: GeneralSettingsVersion['status'] =
        nextSupport.emailVerified && nextSupport.phoneVerified ? 'draft' : 'verifying';

      let saved: GeneralSettingsVersion;
      if (currentDraft && (currentDraft.status === 'draft' || currentDraft.status === 'verifying')) {
        const currentRev = currentDraft.revision ?? 1;
        const updated = await versionsCol.findOneAndUpdate(
          { _id: currentDraft._id, version: currentDraft.version, $or: [{ revision: currentRev }, { revision: { $exists: false } }] },
          {
            $set: {
              status,
              revision: currentRev + 1,
              support: nextSupport,
              business: input.business,
              note: input.note,
              updatedAt: now,
              updatedBy: actor.user._id,
            },
          },
          { returnDocument: 'after', session },
        );
        if (!updated) throw new ApiError('version_conflict', 'General settings draft changed concurrently.', 409);
        saved = updated;
      } else {
        const nextVersion = state.latestVersion + 1;
        saved = {
          _id: randomUUID(),
          version: nextVersion,
          revision: 1,
          status,
          support: nextSupport,
          business: input.business,
          note: input.note,
          createdAt: now,
          createdBy: actor.user._id,
          updatedAt: now,
          updatedBy: actor.user._id,
        };
        await versionsCol.insertOne(saved, { session });
        await stateCol.updateOne(
          { _id: STATE_DOC_ID },
          {
            $set: {
              draftVersion: nextVersion,
              latestVersion: nextVersion,
              publishedVersion: state.publishedVersion,
              updatedAt: now,
              updatedBy: actor.user._id,
            },
          },
          { upsert: true, session },
        );
      }

      await this.audit.record(
        {
          actor: actor.user._id,
          target: `general_settings:v${saved.version}`,
          action: 'general_settings.draft_saved',
          metadata: { settingsVersion: saved.version, revision: saved.revision, status: saved.status },
        },
        session,
      );
      return serializeVersion(saved);
    });
  }

  async verifyContact(
    principal: Principal,
    input: z.infer<typeof verifyGeneralSettingsInputSchema>,
    ifMatch?: { version?: number; revision?: number },
  ) {
    const expectedRevision = ifMatch?.revision ?? input.expectedRevision;
    return this.db.transaction(async (session) => {
      const actor = await this.auth.lock(principal, session, { permission: 'general_settings:write', fresh: true, mfa: true });
      const now = await this.db.lockState('settings:general', session);
      const versionsCol = this.db.collection('general_settings_versions');
      const draft = await versionsCol.findOne({ version: input.version }, { session });
      if (!draft || (draft.status !== 'draft' && draft.status !== 'verifying')) {
        throw new ApiError('not_found', 'Editable general settings draft version not found.', 404);
      }
      const currentRev = draft.revision ?? 1;
      if (expectedRevision === undefined) {
        throw new ApiError(
          'precondition_required',
          'Provide the current draft revision (If-Match ETag or expectedRevision) before verifying contact details.',
          428,
        );
      }
      if (ifMatch?.version !== undefined && ifMatch.version !== draft.version) {
        throw new ApiError('version_conflict', 'General settings draft version changed concurrently.', 409);
      }
      if (expectedRevision !== currentRev) {
        throw new ApiError('version_conflict', 'General settings draft was edited after you reviewed it. Reload before verifying.', 409);
      }

      const nextSupport = { ...draft.support };
      if (input.channel === 'email' || input.channel === 'both') {
        nextSupport.emailVerified = true;
        nextSupport.emailVerifiedAt = now;
        nextSupport.emailVerifiedBy = actor.user._id;
      }
      if (input.channel === 'phone' || input.channel === 'both') {
        nextSupport.phoneVerified = true;
        nextSupport.phoneVerifiedAt = now;
        nextSupport.phoneVerifiedBy = actor.user._id;
      }

      const nextStatus: GeneralSettingsVersion['status'] =
        nextSupport.emailVerified && nextSupport.phoneVerified ? 'draft' : 'verifying';

      const updated = await versionsCol.findOneAndUpdate(
        { _id: draft._id, version: draft.version, $or: [{ revision: currentRev }, { revision: { $exists: false } }] },
        {
          $set: {
            revision: currentRev + 1,
            support: nextSupport,
            status: nextStatus,
            updatedAt: now,
            updatedBy: actor.user._id,
          },
        },
        { returnDocument: 'after', session },
      );
      if (!updated) throw new ApiError('version_conflict', 'General settings draft changed concurrently.', 409);

      await this.audit.record(
        {
          actor: actor.user._id,
          target: `general_settings:v${updated.version}`,
          action: 'general_settings.contact_verified',
          metadata: { settingsVersion: updated.version, revision: updated.revision, method: input.channel, reason: input.evidence },
        },
        session,
      );
      return serializeVersion(updated);
    });
  }

  async publish(
    principal: Principal,
    input: z.infer<typeof publishGeneralSettingsInputSchema>,
    ifMatch?: { version?: number; revision?: number },
  ) {
    const targetVersion = ifMatch?.version ?? input.expectedVersion;
    const expectedRevision = ifMatch?.revision ?? input.expectedRevision;
    const result = await this.db.transaction(async (session) => {
      const actor = await this.auth.lock(principal, session, { permission: 'general_settings:publish', fresh: true, mfa: true });
      const now = await this.db.lockState('settings:general', session);
      const stateCol = this.db.collection('general_settings_state');
      const versionsCol = this.db.collection('general_settings_versions');
      const state = await stateCol.findOne({ _id: STATE_DOC_ID }, { session });
      if (!state || state.draftVersion !== targetVersion) {
        throw new ApiError('version_conflict', 'The draft version does not match the current publishable draft.', 409);
      }
      const draft = await versionsCol.findOne({ version: targetVersion }, { session });
      if (!draft) throw new ApiError('not_found', 'Draft version not found.', 404);
      const currentRev = draft.revision ?? 1;
      if (expectedRevision === undefined) {
        throw new ApiError(
          'precondition_required',
          'Provide the current draft revision (If-Match ETag or expectedRevision) before publishing.',
          428,
        );
      }
      if (expectedRevision !== currentRev) {
        throw new ApiError('version_conflict', 'General settings draft revision changed concurrently. Reload before publishing.', 409);
      }
      if (!draft.support.emailVerified || !draft.support.phoneVerified) {
        throw new ApiError('contact_verification_required', 'Verify both support email and phone number before publishing.', 409);
      }

      if (state.publishedVersion && state.publishedVersion !== targetVersion) {
        await versionsCol.updateOne(
          { version: state.publishedVersion, status: 'published' },
          { $set: { status: 'archived', updatedAt: now, updatedBy: actor.user._id } },
          { session },
        );
      }

      const effectiveAt = input.effectiveAt ? new Date(input.effectiveAt) : now;
      const published = await versionsCol.findOneAndUpdate(
        { _id: draft._id, version: targetVersion },
        {
          $set: {
            status: 'published',
            publishedAt: now,
            publishedBy: actor.user._id,
            effectiveAt,
            updatedAt: now,
            updatedBy: actor.user._id,
          },
        },
        { returnDocument: 'after', session },
      );
      if (!published) throw new ApiError('version_conflict', 'Draft version changed concurrently.', 409);

      await stateCol.updateOne(
        { _id: STATE_DOC_ID },
        {
          $set: {
            publishedVersion: targetVersion,
            draftVersion: null,
            updatedAt: now,
            updatedBy: actor.user._id,
          },
        },
        { session },
      );

      await this.audit.record(
        {
          actor: actor.user._id,
          target: `general_settings:v${targetVersion}`,
          action: 'general_settings.published',
          metadata: { settingsVersion: targetVersion },
        },
        session,
      );
      this.db.observeCommit(session, () => this.invalidateCache());
      return serializeVersion(published);
    });
    return result;
  }

  async rollback(principal: Principal, input: z.infer<typeof rollbackGeneralSettingsInputSchema>) {
    return this.db.transaction(async (session) => {
      const actor = await this.auth.lock(principal, session, { permission: 'general_settings:publish', fresh: true, mfa: true });
      const now = await this.db.lockState('settings:general', session);
      const stateCol = this.db.collection('general_settings_state');
      const versionsCol = this.db.collection('general_settings_versions');
      const state = await stateCol.findOne({ _id: STATE_DOC_ID }, { session });
      if (!state || !state.publishedVersion) {
        throw new ApiError('not_found', 'No published general settings exist to roll back.', 404);
      }
      if (input.expectedPublishedVersion !== undefined && state.publishedVersion !== input.expectedPublishedVersion) {
        throw new ApiError('version_conflict', 'Published version changed concurrently. Reload before rolling back.', 409);
      }
      const target = await versionsCol.findOne({ version: input.targetVersion }, { session });
      if (!target || (target.status !== 'archived' && target.status !== 'published')) {
        throw new ApiError('not_found', 'Target historical published version not found.', 404);
      }
      if (!target.support.emailVerified || !target.support.phoneVerified) {
        throw new ApiError('contact_verification_required', 'Target version does not have verified support contact fields.', 409);
      }

      await versionsCol.updateOne(
        { version: state.publishedVersion, status: 'published' },
        { $set: { status: 'archived', updatedAt: now, updatedBy: actor.user._id } },
        { session },
      );

      const newVersion = state.latestVersion + 1;
      const rolledBack: GeneralSettingsVersion = {
        _id: randomUUID(),
        version: newVersion,
        revision: 1,
        status: 'published',
        support: { ...target.support },
        business: { ...target.business },
        effectiveAt: now,
        publishedAt: now,
        publishedBy: actor.user._id,
        createdAt: now,
        createdBy: actor.user._id,
        updatedAt: now,
        updatedBy: actor.user._id,
        note: input.reason,
        rollbackFromVersion: input.targetVersion,
      };
      await versionsCol.insertOne(rolledBack, { session });

      await stateCol.updateOne(
        { _id: STATE_DOC_ID },
        {
          $set: {
            publishedVersion: newVersion,
            latestVersion: newVersion,
            updatedAt: now,
            updatedBy: actor.user._id,
          },
        },
        { session },
      );

      await this.audit.record(
        {
          actor: actor.user._id,
          target: `general_settings:v${newVersion}`,
          action: 'general_settings.rolled_back',
          metadata: { settingsVersion: newVersion, version: input.targetVersion, reason: input.reason },
        },
        session,
      );
      this.db.observeCommit(session, () => this.invalidateCache());
      return serializeVersion(rolledBack);
    });
  }
}
