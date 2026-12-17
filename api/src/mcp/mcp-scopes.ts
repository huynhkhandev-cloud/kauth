import { z } from 'zod';
import type { Permission } from '../authorization/access.guard.js';

export type McpAudience = 'personal' | 'internal';

export const PERSONAL_MCP_SCOPES = [
  'mcp:me:profile:read',
  'mcp:me:sessions:read',
  'mcp:me:sessions:write',
  'mcp:me:apps:read',
  'mcp:me:apps:write',
] as const;

export const INTERNAL_MCP_SCOPES = [
  'mcp:overview:read',
  'mcp:users:read',
  'mcp:sessions:read',
  'mcp:sessions:write',
  'mcp:clients:read',
  'mcp:clients:write',
  'mcp:policies:read',
  'mcp:audit:read',
] as const;

export const MCP_SCOPES = [
  ...PERSONAL_MCP_SCOPES,
  ...INTERNAL_MCP_SCOPES,
] as const;

export type McpScope = (typeof MCP_SCOPES)[number];
export const mcpScopeSchema = z.enum(MCP_SCOPES);

export interface McpScopeDefinition {
  scope: McpScope;
  audience: McpAudience;
  category: 'read' | 'write';
  requiredPermission: Permission | 'any_admin';
  labelEn: string;
  labelVi: string;
  descriptionEn: string;
  descriptionVi: string;
}

export const MCP_SCOPE_CATALOG: readonly McpScopeDefinition[] = [
  // Personal Self-Service Scopes (available to every authenticated user)
  {
    scope: 'mcp:me:profile:read',
    audience: 'personal',
    category: 'read',
    requiredPermission: 'profile',
    labelEn: 'My profile & 2FA posture',
    labelVi: 'Hồ sơ & bảo mật 2FA của tôi',
    descriptionEn: 'Read your own profile, email verification, 2FA factors, linked Google, and connected SSO apps.',
    descriptionVi: 'Đọc hồ sơ cá nhân, trạng thái xác minh email, 2FA (TOTP/Passkey), Google liên kết và ứng dụng SSO đã dùng.',
  },
  {
    scope: 'mcp:me:sessions:read',
    audience: 'personal',
    category: 'read',
    requiredPermission: 'profile',
    labelEn: 'My active devices (Read)',
    labelVi: 'Thiết bị đăng nhập của tôi (Đọc)',
    descriptionEn: 'Inspect your own active browser sessions and expiration times.',
    descriptionVi: 'Xem danh sách các trình duyệt và thiết bị đang đăng nhập vào tài khoản của bạn.',
  },
  {
    scope: 'mcp:me:sessions:write',
    audience: 'personal',
    category: 'write',
    requiredPermission: 'profile',
    labelEn: 'Sign out my devices (Write)',
    labelVi: 'Đăng xuất thiết bị của tôi (Ghi)',
    descriptionEn: 'Remotely terminate one of your own active browser sessions.',
    descriptionVi: 'Đăng xuất từ xa một phiên trình duyệt thuộc chính tài khoản của bạn.',
  },
  {
    scope: 'mcp:me:apps:read',
    audience: 'personal',
    category: 'read',
    requiredPermission: 'profile',
    labelEn: 'My workspaces & OIDC apps (Read)',
    labelVi: 'Workspace & Ứng dụng OIDC của tôi (Đọc)',
    descriptionEn: 'List your personal developer workspaces, OIDC apps, discovery URLs, SSO stats, and authorized users.',
    descriptionVi: 'Xem các workspace cá nhân, ứng dụng OIDC do bạn tạo, thống kê SSO và danh sách người dùng đã cấp quyền.',
  },
  {
    scope: 'mcp:me:apps:write',
    audience: 'personal',
    category: 'write',
    requiredPermission: 'profile',
    labelEn: 'Revoke users on my apps (Write)',
    labelVi: 'Thu hồi quyền người dùng ứng dụng (Ghi)',
    descriptionEn: 'Revoke a user’s active SSO grant on one of your own personal OIDC applications.',
    descriptionVi: 'Thu hồi quyền đăng nhập SSO của một người dùng trên ứng dụng OIDC do chính bạn sở hữu.',
  },

  // Organization Admin Scopes (RBAC-gated)
  {
    scope: 'mcp:overview:read',
    audience: 'internal',
    category: 'read',
    requiredPermission: 'any_admin',
    labelEn: 'Organization overview',
    labelVi: 'Tổng quan tổ chức',
    descriptionEn: 'Read IAM posture metrics, MFA adoption, and active service summaries.',
    descriptionVi: 'Đọc chỉ số tổng quan IAM, tỷ lệ bật 2FA và tóm tắt tình trạng dịch vụ.',
  },
  {
    scope: 'mcp:users:read',
    audience: 'internal',
    category: 'read',
    requiredPermission: 'users:read',
    labelEn: 'Users & Identity 360°',
    labelVi: 'Danh bạ & Hồ sơ 360°',
    descriptionEn: 'Search directory users, inspect 360° profiles, invitations, and recovery requests.',
    descriptionVi: 'Tìm thành viên, xem hồ sơ 360°, danh sách lời mời và yêu cầu khôi phục.',
  },
  {
    scope: 'mcp:sessions:read',
    audience: 'internal',
    category: 'read',
    requiredPermission: 'users:read',
    labelEn: 'Active sessions (Read)',
    labelVi: 'Giám sát phiên toàn tổ chức (Đọc)',
    descriptionEn: 'Inspect live browser sessions across the organization.',
    descriptionVi: 'Xem các phiên trình duyệt đang hoạt động trên toàn tổ chức.',
  },
  {
    scope: 'mcp:sessions:write',
    audience: 'internal',
    category: 'write',
    requiredPermission: 'users:suspend',
    labelEn: 'Session revocation (Write)',
    labelVi: 'Ngắt phiên cưỡng bức (Ghi)',
    descriptionEn: 'Terminate compromised active sessions and linked OIDC grants immediately.',
    descriptionVi: 'Ngắt phiên trình duyệt bị xâm phạm và thu hồi grant OIDC liên kết ngay lập tức.',
  },
  {
    scope: 'mcp:clients:read',
    audience: 'internal',
    category: 'read',
    requiredPermission: 'clients:write',
    labelEn: 'OIDC applications (Read)',
    labelVi: 'Ứng dụng OIDC tổ chức (Đọc)',
    descriptionEn: 'List registered OIDC clients, usage summaries, and authorized SSO users.',
    descriptionVi: 'Liệt kê ứng dụng OIDC, thống kê lượt đăng nhập và danh sách người dùng SSO.',
  },
  {
    scope: 'mcp:clients:write',
    audience: 'internal',
    category: 'write',
    requiredPermission: 'users:suspend',
    labelEn: 'SSO grant revocation (Write)',
    labelVi: 'Thu hồi quyền ứng dụng tổ chức (Ghi)',
    descriptionEn: 'Revoke a user’s active SSO access grant on a specific OIDC client.',
    descriptionVi: 'Thu hồi quyền đăng nhập SSO của người dùng trên một ứng dụng OIDC cụ thể.',
  },
  {
    scope: 'mcp:policies:read',
    audience: 'internal',
    category: 'read',
    requiredPermission: 'any_admin',
    labelEn: 'Policies, RBAC & OIDC',
    labelVi: 'Chính sách, RBAC & OIDC',
    descriptionEn: 'Read OIDC discovery endpoints, JWKS signing schedule, TTLs, and RBAC matrix.',
    descriptionVi: 'Đọc điểm cuối OIDC Discovery, khóa ký JWKS, TTL phiên/token và ma trận RBAC.',
  },
  {
    scope: 'mcp:audit:read',
    audience: 'internal',
    category: 'read',
    requiredPermission: 'audit:read',
    labelEn: 'Audit log & diagnostics',
    labelVi: 'Nhật ký kiểm toán & sức khỏe',
    descriptionEn: 'Query immutable security audit trails and live queue health diagnostics.',
    descriptionVi: 'Tra cứu nhật ký kiểm toán bảo mật và tình trạng hàng đợi hệ thống.',
  },
];

export function isPersonalMcpScope(scope: string): boolean {
  return (PERSONAL_MCP_SCOPES as readonly string[]).includes(scope);
}

export function canGrantMcpScope(
  permissions: readonly Permission[],
  scope: McpScope,
  audience?: McpAudience,
): boolean {
  const def = MCP_SCOPE_CATALOG.find((entry) => entry.scope === scope);
  if (!def) return false;
  if (audience && def.audience !== audience) return false;

  if (def.audience === 'personal') {
    return permissions.includes('profile');
  }

  const hasAnyAdmin = permissions.some((p) => p !== 'profile');
  if (!hasAnyAdmin) return false;
  if (def.requiredPermission === 'any_admin') return true;
  if (scope === 'mcp:clients:write') {
    return permissions.includes('clients:write') && permissions.includes('users:suspend');
  }
  return permissions.includes(def.requiredPermission);
}

export function allowedMcpScopesForPermissions(
  permissions: readonly Permission[],
  audience?: McpAudience,
): McpScope[] {
  return MCP_SCOPES.filter((scope) => canGrantMcpScope(permissions, scope, audience));
}
