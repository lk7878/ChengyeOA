import axios from 'axios';
import request from '@/api/request';
import type { ApiResponse } from '@/types';
import type {
  AuthorizationUser,
  DataScopeOption,
  FieldCatalogEntry,
  FieldCapability,
  Page,
  PermissionCatalogEntry,
  PermissionCode,
  PermissionTraceView,
  RoleAuthorizationView,
  RoleGrant,
  RoleMember,
  SpecialGrant,
  UserAuthorizationView,
} from './types';

const data = async <T>(promise: Promise<ApiResponse<T>>): Promise<T> => (await promise).data;

export const authorizationAdminApi = {
  catalogs: {
    permissions: () => data(request.get<ApiResponse<PermissionCatalogEntry[]>>('/v1/permissions/catalog')),
    fields: () => data(request.get<ApiResponse<FieldCatalogEntry[]>>('/v1/permissions/fields')),
    dataScopes: () => data(request.get<ApiResponse<DataScopeOption[]>>('/v1/permissions/data-scopes')),
    createDataScope: (input: { name: string; scopeType: string; includeDescendants: boolean; organizationId: string | null; professionalTeamId: string | null }) => data(request.post<ApiResponse<DataScopeOption>>('/v1/permissions/data-scopes', input)),
  },
  roles: {
    list: (params: { page?: number; pageSize?: number; keyword?: string } = {}) => data(request.get<ApiResponse<Page<RoleAuthorizationView>>>('/v1/roles', { params })),
    detail: (id: string) => data(request.get<ApiResponse<RoleAuthorizationView>>(`/v1/roles/${id}`)),
    create: (input: { name: string; code?: string; description?: string | null; basicOffice?:boolean; copyRoleId?:string; worksheets?:unknown[] }) => data(request.post<ApiResponse<RoleAuthorizationView>>('/v1/roles', input, { suppressGlobalError: true })),
    update: (id: string, input: { name?: string; description?: string | null; version: number }) => data(request.patch<ApiResponse<RoleAuthorizationView>>(`/v1/roles/${id}`, input)),
    enable: (id: string, version: number) => data(request.post<ApiResponse<RoleAuthorizationView>>(`/v1/roles/${id}/enable`, { version })),
    disable: (id: string, version: number) => data(request.post<ApiResponse<RoleAuthorizationView>>(`/v1/roles/${id}/disable`, { version })),
    remove: (id: string, version: number) => data(request.delete<ApiResponse<null>>(`/v1/roles/${id}`, { data: { version } })),
    replacePermissions: (id: string, permissionCodes: PermissionCode[], version: number) => data(request.put<ApiResponse<RoleAuthorizationView>>(`/v1/roles/${id}/permissions`, { permissionCodes, version }, { suppressGlobalError:true })),
    replaceDataScopes: (id: string, bindings: Array<{ resource: string; dataScopeId: string }>, version: number) => data(request.put<ApiResponse<RoleAuthorizationView>>(`/v1/roles/${id}/data-scopes`, { bindings, version })),
    replaceFieldPermissions: (id: string, fields: FieldCapability[], version: number) => data(request.put<ApiResponse<RoleAuthorizationView>>(`/v1/roles/${id}/field-permissions`, { fields, version })),
    members: (id: string) => data(request.get<ApiResponse<RoleMember[]>>(`/v1/roles/${id}/members`)),
  },
  users: {
    detail: (id: string) => data(request.get<ApiResponse<AuthorizationUser>>(`/v1/users/${id}`)),
    list: (params: { page?: number; pageSize?: number; keyword?: string } = {}) => data(request.get<ApiResponse<Page<AuthorizationUser>>>('/v1/users', { params })),
    authorization: (id: string) => data(request.get<ApiResponse<UserAuthorizationView>>(`/v1/users/${id}/authorization`)),
    grantRole: (id: string, input: { roleId: string; source: 'PERMANENT' | 'TEMPORARY'; validFrom: string; validUntil: string | null; reason: string | null }) => data(request.post<ApiResponse<RoleGrant>>(`/v1/users/${id}/role-grants`, input)),
    revokeRole: (id: string, grantId: string, input: { reason: string; version: number }) => data(request.post<ApiResponse<RoleGrant>>(`/v1/users/${id}/role-grants/${grantId}/revoke`, input)),
    grantSpecial: (id: string, input: { permissionCode: PermissionCode; dataScopeId: string; validFrom: string; validUntil: string | null; reason: string }) => data(request.post<ApiResponse<SpecialGrant>>(`/v1/users/${id}/special-grants`, input)),
    revokeSpecial: (id: string, grantId: string, input: { reason: string; version: number }) => data(request.post<ApiResponse<SpecialGrant>>(`/v1/users/${id}/special-grants/${grantId}/revoke`, input)),
  },
  trace: {
    user: (userId: string, permissionCode?: PermissionCode) => data(request.get<ApiResponse<PermissionTraceView>>(`/v1/authorization/trace/users/${userId}`, { params: { permissionCode } })),
    me: (permissionCode?: PermissionCode) => data(request.get<ApiResponse<PermissionTraceView>>('/v1/authorization/me/trace', { params: { permissionCode } })),
  },
  sensitive: {
    employee: (resourceId: string, fieldCodes: string[], purpose: string) => data(request.post<ApiResponse<Record<string, string | null>>>('/v1/authorization/sensitive-view', { resource: 'employee', resourceId, fieldCodes, purpose })),
  },
};

const errorLabels: Record<string, string> = {
  MANAGED_ROLE_PROTECTED: '智慧办案使用者是专用使用资格角色，请通过成员分配或移除资格。',
  SMART_CASE_ACCESS_ROLE_REQUIRED: '智慧办案入口请通过追加“智慧办案使用者”角色授权，不再配置到岗位角色。',
  AUTHORIZATION_IN_USE: '对象仍在使用中，请先解除相关授权后再操作',
  VERSION_CONFLICT: '数据已被其他管理员更新，请刷新后重试',
  AUTHORIZATION_INPUT_INVALID: '提交内容不符合授权规则',
  PRIVILEGE_ESCALATION_BLOCKED: '此授权涉及受保护的角色或权限，请核对所选项目',
  AUTHORIZATION_OBJECT_IN_USE: '对象正在使用中，不能执行该操作',
  TRUST_ROOT_PROTECTED: '系统信任根不可修改',
};

export function authorizationErrorMessage(error: unknown): string {
  if (axios.isAxiosError(error)) {
    const code = (error.response?.data as { message?: string } | undefined)?.message;
    if (code) return errorLabels[code] ?? code;
  }
  return error instanceof Error ? error.message : '授权操作失败';
}
