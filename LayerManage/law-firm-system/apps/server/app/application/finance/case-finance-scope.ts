import { Prisma, PrismaClient } from '@prisma/client';
import { AuthorizationContext, AuthorizationService } from '../authorization/authorization-service';
import { DataScopeService } from '../authorization/data-scope-service';
import { buildOrganizationScopeWhere } from '../authorization/resource-scope-resolvers';
import { creatorIdsInOrganizations } from '../authorization/creator-organization';
import { PermissionCode } from '../../domain/authorization/authorization-types';

/** Financial handoffs obey finance action/data scopes, not case-detail permissions. */
export async function caseFinanceScope(db: PrismaClient | Prisma.TransactionClient, actor: AuthorizationContext, permission: PermissionCode, includeInactiveCase = false): Promise<Prisma.CaseFinanceTaskWhereInput> {
  const auth = new AuthorizationService(new DataScopeService(db));
  auth.requireAction(actor, permission);
  const resource = permission.startsWith('invoice.') ? 'invoice' : 'payment';
  const resolved = await auth.resolveScopeTargets(actor, resource, permission);
  const active: Prisma.CaseFinanceTaskWhereInput = { case: { deletedAt: null, ...(includeInactiveCase ? {} : { status: { in: ['ACCEPTED', 'PROCESSING', 'CLOSED', 'ARCHIVED'] } }) } };
  if (resolved.all) return active;
  const OR: Prisma.CaseFinanceTaskWhereInput[] = [];
  if (resolved.employeeIds.length) {
    const users = await db.user.findMany({ where: { employeeId: { in: resolved.employeeIds } }, select: { id: true } });
    OR.push({ createdBy: { in: users.map(u => u.id) } });
  }
  if (resolved.professionalTeamIds.length) OR.push({ professionalTeamId: { in: resolved.professionalTeamIds } });
  if (resolved.organizationTargets.length) {
    const orgs = await db.organization.findMany({ where: buildOrganizationScopeWhere(resolved), select: { id: true } });
    const ids = orgs.map(o => o.id);
    OR.push({ branchId: { in: ids } });
    OR.push({ branchId: null, createdBy: { in: await creatorIdsInOrganizations(db, ids) } });
  }
  return { AND: [active, OR.length ? { OR } : { id: { in: [] } }] };
}
export const paymentSourceActive: Prisma.PaymentWhereInput = { OR: [
  { contract: { deletedAt: null } },
  { contractId: null, financeTask: { case: { deletedAt: null } } },
] };
