import { Prisma, PrismaClient } from '@prisma/client';
import { AuthorizationContext, AuthorizationService } from '../authorization/authorization-service';
import { buildOrganizationScopeWhere } from '../authorization/resource-scope-resolvers';
import { creatorIdsInOrganizations } from '../authorization/creator-organization';
import { PermissionCode } from '../../domain/authorization/authorization-types';
import { caseFinanceScope } from './case-finance-scope';
/** Shared structural subset of Payment/InvoiceRequest/RefundRequest Prisma where inputs. */
export interface FinancialRecordScope {
  id?: { in: string[] };
  contractId?: null;
  financeTask?: Prisma.CaseFinanceTaskWhereInput;
  OR?: FinancialRecordScope[];
  createdBy?: { in: string[] };
  contract?: {
    branchId?: { in: string[] } | null;
    professionalTeamId?: { in: string[] };
    createdBy?: { in: string[] };
  };
}
export async function buildFinancialRecordScopeWhere(
  db: PrismaClient | Prisma.TransactionClient,
  authorization: AuthorizationService,
  actor: AuthorizationContext,
  permission: PermissionCode,
  resource: 'payment' | 'invoice' | 'refund',
  includeInactiveCase = false,
): Promise<FinancialRecordScope> {
  authorization.requireAction(actor, permission);
  const resolved = await authorization.resolveScopeTargets(actor, resource, permission);
  if (resolved.all) return {};
  const clauses: FinancialRecordScope[] = [];
  if (resolved.employeeIds.length) {
    const users = await db.user.findMany({
      where: { employeeId: { in: resolved.employeeIds } },
      select: { id: true },
    });
    if (users.length) clauses.push({ createdBy: { in: users.map((user) => user.id) } });
  }
  if (resolved.professionalTeamIds.length)
    clauses.push({ contract: { professionalTeamId: { in: resolved.professionalTeamIds } } });
  if (resolved.organizationTargets.length) {
    const organizations = await db.organization.findMany({
      where: buildOrganizationScopeWhere(resolved),
      select: { id: true },
    });
    if (organizations.length)
      clauses.push({ contract: { branchId: { in: organizations.map((org) => org.id) } } });
    const creators = await creatorIdsInOrganizations(
      db,
      organizations.map((org) => org.id),
    );
    if (creators.length) clauses.push({ contract: { branchId: null, createdBy: { in: creators } } });
  }
  if (resource === 'payment') {
    clauses.push({ contractId: null, financeTask: await caseFinanceScope(db, actor, permission, includeInactiveCase || permission === 'payment.read') });
  }
  return clauses.length ? { OR: clauses } : { id: { in: [] } };
}
