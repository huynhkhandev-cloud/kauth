import { Body, Controller, Get, Optional, Post, Query, Req } from '@nestjs/common';
import { ApiCreatedResponse, ApiOkResponse, ApiTags } from '@nestjs/swagger';
import { randomUUID } from 'node:crypto';
import { z } from 'zod';
import { AuditService } from '../audit/audit.service.js';
import { Access, type AuthenticatedRequest } from '../authorization/access.guard.js';
import { AuthorizationService } from '../authorization/authorization.service.js';
import { QuotaService } from '../billing/quota.service.js';
import { ApiInput, ApiPagination } from '../common/api-input.js';
import { pagedResponse } from '../common/api-output.js';
import { displayNameSchema, paginationSchema, SchemaPipe } from '../common/validation.js';
import { Database } from '../database/database.service.js';

const workspaceInput = z.object({ name: displayNameSchema }).strict();
const workspaceView = z.object({ id: z.uuid(), name: z.string() });

@ApiTags('Personal workspaces')
@Access()
@Controller('api/v1/me/workspaces')
export class WorkspacesController {
  constructor(
    private readonly db: Database,
    private readonly auth: AuthorizationService,
    private readonly audit: AuditService,
    @Optional() private readonly quotas?: QuotaService,
  ) {}

  @Get() @ApiPagination() @ApiOkResponse({ standardSchema: pagedResponse(workspaceView) })
  async list(@Req() req: AuthenticatedRequest, @Query(new SchemaPipe(paginationSchema)) query: z.infer<typeof paginationSchema>) {
    const rows = await this.db.collection('workspaces').find({
      ownerId: req.principal.user._id, ...(query.cursor ? { _id: { $gt: query.cursor } } : {}),
    }, { projection: { _id: 1, name: 1 } }).sort({ _id: 1 }).limit(query.limit + 1).toArray();
    const items = rows.slice(0, query.limit).map(({ _id, name }) => ({ id: _id, name }));
    return { items, nextCursor: rows.length > query.limit ? items[items.length - 1].id : null };
  }

  @Post() @ApiInput(workspaceInput) @ApiCreatedResponse({ standardSchema: workspaceView })
  create(@Req() req: AuthenticatedRequest, @Body(new SchemaPipe(workspaceInput)) input: z.infer<typeof workspaceInput>) {
    const id = randomUUID();
    return this.db.transaction(async (session) => {
      const { user } = await this.auth.lock(req.principal, session);
      if (this.quotas) {
        await this.quotas.assertAndConsumeSlot({
          ownerType: 'user',
          ownerId: user._id,
          displayName: user.name || user.email,
          bucket: 'personal.workspaces',
          operationKey: `workspace:create:${id}`,
          canPurchase: true,
          session,
        });
      }
      await this.db.collection('workspaces').insertOne({ _id: id, name: input.name, ownerId: user._id, createdAt: new Date() }, { session });
      await this.audit.record({ actor: user._id, target: id, action: 'workspace.created' }, session);
      return { id, name: input.name };
    });
  }
}
