import { hostname, userInfo } from 'node:os';
import { readFileSync } from 'node:fs';
import { Prisma, PrismaClient } from '@prisma/client';
import { writeAuditLog } from '../../app/application/system/audit-writer';

type Input = { roleId: string; organizationId: string; expectedVersion: number; expectedMemberIds: string[]; reason: string };
function ensure(value: unknown, message: string): asserts value { if (!value) throw new Error(message); }

/** Local operations only. Add one action to a verified role, with one explicit branch scope; never edit membership or receipts. */
export async function configureFinanceConfirmation(db: PrismaClient, input: Input, apply = false) {
  ensure(input.roleId && input.organizationId && Number.isInteger(input.expectedVersion) && input.expectedMemberIds.length > 0 && input.reason?.trim(), '缺少角色、组织、版本、成员清单或授权依据');
  return db.$transaction(async tx => {
    await tx.$queryRaw`SELECT id FROM role WHERE id=${input.roleId} FOR UPDATE`;
    const role = await tx.role.findUniqueOrThrow({ where: { id: input.roleId }, include: { permissions: { include: { permission: true } }, dataScopes: true } });
    ensure(role.type === 'BUSINESS' && role.status === 'ENABLED' && role.version === input.expectedVersion, '角色状态或版本不一致');
    const org = await tx.organization.findUniqueOrThrow({ where: { id: input.organizationId } });
    ensure(org.type === 'BRANCH' && org.status === 'ENABLED', '必须明确选择有效的总分所，不能选择全所根机构');
    const now = new Date();
    // Include future grants too: do not silently grant an unexpected future member.
    const memberships = await tx.userRole.findMany({ where: { roleId: role.id, revokedAt: null, OR: [{ validUntil: null }, { validUntil: { gt: now } }] }, include: { user: { include: { employee: { include: { assignments: { where: { startedAt: { lte: now }, OR: [{ endedAt: null }, { endedAt: { gt: now } }] }, include: { organization: true } } } } } } } });
    const members = [...new Set(memberships.map(m => m.userId))].sort();
    ensure(JSON.stringify(members) === JSON.stringify([...new Set(input.expectedMemberIds)].sort()), '角色成员已变化，请重新核对');
    for (const m of memberships) ensure(m.user.status === 'ENABLED' && m.user.employee && m.user.employee.status !== 'LEAVED' && !m.user.employee.deletedAt && m.user.employee.assignments.some(a => a.organization.status === 'ENABLED' && (a.organizationId === org.id || a.organization.path.startsWith(org.path.replace(/\/$/, '') + '/'))), '角色存在非本所在职成员');
    const scopeId = 'payment-confirm:' + role.id;
    const scope = await tx.dataScope.findUnique({ where: { id: scopeId }, include: { targets: true } });
    ensure(!scope || scope.scopeType === 'ORG' && scope.organizationId === org.id && scope.includeDescendants && scope.status === 'ENABLED' && scope.targets.length === 0, '既有确认范围与目标不一致');
    ensure(role.permissions.every(p => p.permission.resource !== 'payment' || p.permission.code === 'payment.confirm'), '角色已有其他收款能力，须单独评估其范围，不能批量扩大');
    const bindings = role.dataScopes.filter(b => b.resource === 'payment');
    ensure(bindings.every(b => b.dataScopeId === scopeId), '角色已有其他收款范围，不能扩大或覆盖');
    const permission = await tx.permission.findUniqueOrThrow({ where: { code: 'payment.confirm' } });
    ensure(permission.status === 'ENABLED', '确认收款权限已停用');
    const already = role.permissions.some(p => p.permissionId === permission.id) && bindings.length === 1 && !!scope;
    const proposal = { roleId: role.id, roleName: role.name, organizationId: org.id, organizationName: org.name, members: memberships.map(m => ({ id: m.userId, username: m.user.username, name: m.user.employee?.name })), permissionCode: permission.code, scopeId, includeDescendants: true, version: role.version, changed: !already, applied: apply };
    if (!apply || already) return proposal;
    await tx.dataScope.upsert({ where: { id: scopeId }, update: {}, create: { id: scopeId, name: org.name + '收款确认范围', scopeType: 'ORG', organizationId: org.id, includeDescendants: true } });
    await tx.roleDataScope.upsert({ where: { roleId_resource_dataScopeId: { roleId: role.id, resource: 'payment', dataScopeId: scopeId } }, update: {}, create: { roleId: role.id, resource: 'payment', dataScopeId: scopeId } });
    await tx.rolePermission.upsert({ where: { roleId_permissionId: { roleId: role.id, permissionId: permission.id } }, update: {}, create: { roleId: role.id, permissionId: permission.id } });
    await tx.role.update({ where: { id: role.id }, data: { version: { increment: 1 } } });
    await writeAuditLog(tx, { action: 'GRANT_SCOPED_PAYMENT_CONFIRM', targetType: 'ROLE_AUTHORIZATION', targetId: role.id,
      oldValues: JSON.stringify({ version: role.version, permissionCodes: role.permissions.map(p => p.permission.code), paymentScopeIds: bindings.map(b => b.dataScopeId) }),
      newValues: JSON.stringify({ ...proposal, version: role.version + 1, source: 'local-operations', operator: userInfo().username + '@' + hostname(), reason: input.reason }) });
    return { ...proposal, version: role.version + 1 };
  }, { isolationLevel: Prisma.TransactionIsolationLevel.Serializable });
}
if (require.main === module) {
  const [file, mode] = process.argv.slice(2);
  ensure(file && (!mode || mode === '--apply'), '用法：finance-confirmation-role.ts 配置.json [--apply]；默认只预览');
  const db = new PrismaClient();
  configureFinanceConfirmation(db, JSON.parse(readFileSync(file, 'utf8')), mode === '--apply').then(r => console.log(JSON.stringify(r, null, 2)))
    .catch(e => { console.error(e.message); process.exitCode = 1; }).finally(() => db.$disconnect());
}
