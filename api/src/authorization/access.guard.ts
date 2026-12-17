import { CanActivate, ExecutionContext, Injectable, SetMetadata } from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import type { Request } from 'express';
import { SessionsService, type Principal } from '../portal/sessions.service.js';
import { BrowserService } from '../security/browser.service.js';
import { ApiError } from '../common/errors.js';
import type { Role } from '../database/entities.js';
import { AccessAuditService } from './access-audit.service.js';

export type Permission =
  | 'profile'
  | 'users:read'
  | 'users:invite'
  | 'users:suspend'
  | 'recovery:request'
  | 'recovery:approve'
  | 'clients:write'
  | 'roles:write'
  | 'audit:read'
  | 'system:super_admin'
  | 'general_settings:read'
  | 'general_settings:write'
  | 'general_settings:publish'
  | 'billing:read'
  | 'billing:catalog'
  | 'billing:banners'
  | 'billing:review'
  | 'billing:approve_refund'
  | 'billing:reconcile'
  | 'withdrawals:review'
  | 'withdrawals:approve'
  | 'withdrawals:pay'
  | 'withdrawals:reconcile';

const ALL_PERMISSIONS: readonly Permission[] = [
  'profile', 'users:read', 'users:invite', 'users:suspend', 'recovery:request', 'recovery:approve',
  'clients:write', 'roles:write', 'audit:read', 'system:super_admin',
  'general_settings:read', 'general_settings:write', 'general_settings:publish',
  'billing:read', 'billing:catalog', 'billing:banners', 'billing:review', 'billing:approve_refund', 'billing:reconcile',
  'withdrawals:review', 'withdrawals:approve', 'withdrawals:pay', 'withdrawals:reconcile',
];

const permissions: Record<Role, readonly Permission[]> = {
  user: ['profile'],
  support: ['profile', 'users:read', 'recovery:request', 'billing:read', 'general_settings:read'],
  client_admin: ['profile', 'clients:write'],
  security_admin: ['profile', 'users:read', 'users:invite', 'users:suspend', 'recovery:request', 'recovery:approve', 'clients:write', 'roles:write', 'audit:read', 'general_settings:read'],
  super_admin: ALL_PERMISSIONS,
  finance_reviewer: ['profile', 'billing:read', 'billing:review', 'withdrawals:review', 'general_settings:read'],
  finance_approver: ['profile', 'billing:read', 'billing:review', 'billing:approve_refund', 'withdrawals:review', 'withdrawals:approve', 'general_settings:read'],
  finance_operator: ['profile', 'billing:read', 'billing:reconcile', 'withdrawals:pay', 'withdrawals:reconcile', 'general_settings:read'],
  marketing_admin: ['profile', 'billing:read', 'billing:catalog', 'billing:banners', 'general_settings:read'],
  settings_admin: ['profile', 'general_settings:read', 'general_settings:write', 'general_settings:publish'],
};
export interface AccessOptions { permission?: Permission; fresh?: boolean; mfa?: boolean; recovery?: boolean; passive?: boolean }
export const Access = (options: AccessOptions = {}) => SetMetadata('ksso:access', options);
export const Public = () => SetMetadata('ksso:public', true);
export type AuthenticatedRequest = Request & { principal: Principal };

export function effectivePermissions(roles: Role[]): Permission[] { return [...new Set(roles.flatMap((role) => permissions[role]))]; }

@Injectable()
export class AccessGuard implements CanActivate {
  constructor(private readonly reflector: Reflector, private readonly sessions: SessionsService, private readonly browser: BrowserService, private readonly accessAudit: AccessAuditService) {}
  async canActivate(context: ExecutionContext): Promise<boolean> {
    const options = this.reflector.getAllAndOverride<AccessOptions>('ksso:access', [context.getHandler(), context.getClass()]);
    if (!options && this.reflector.getAllAndOverride<boolean>('ksso:public', [context.getHandler(), context.getClass()])) return true;
    const req = context.switchToHttp().getRequest<AuthenticatedRequest>();
    this.accessAudit.begin(req, `${context.getClass().name}.${context.getHandler().name}`);
    if (!options) throw new ApiError('forbidden', 'This endpoint is not available.', 403);
    const principal = options.passive
      ? await this.sessions.require(req, options.recovery, { touch: false })
      : await this.sessions.require(req, options.recovery);
    this.accessAudit.identify(req, principal.user._id);
    if (!['GET', 'HEAD', 'OPTIONS'].includes(req.method)) {
      await this.browser.assertMutation(req);
      const expectedUser = req.headers['x-ksso-expected-user'];
      if (expectedUser !== undefined && expectedUser !== principal.user._id) throw new ApiError('account_changed', 'Your signed-in account changed. Reopen the application page with the original account.', 409);
    }
    if (options.permission && !effectivePermissions(principal.roles).includes(options.permission)) throw new ApiError('forbidden', 'You do not have permission to perform this action.', 403);
    if ((options.mfa || (options.permission && options.permission !== 'profile')) && (!principal.session.amr.includes('mfa') || principal.session.acr !== 'urn:k-sso:acr:mfa')) throw new ApiError('step_up_required', 'Complete multi-factor authentication.', 403);
    if (options.fresh) await this.sessions.assertFresh(principal, options);
    req.principal = principal;
    return true;
  }
}
