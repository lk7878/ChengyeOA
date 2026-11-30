import { caseNumberSearch } from '../case/case-numbering';
import { Prisma, PrismaClient } from '@prisma/client';
import { AuthorizationContext, AuthorizationService } from '../authorization/authorization-service';
import { DataScopeService } from '../authorization/data-scope-service';
import { financeContractEligible } from './finance-contract-eligibility';
import { buildContractScopeWhere } from './contract-scope';

export type FinanceContractPermission = 'payment.read' | 'payment.create' | 'invoice.read' | 'invoice.create';

// Financial summaries use the financial action's scope, never grant contract.read.
// Workspace membership and single-contract grants are independent of this scope.
export async function financeContractScope(db: PrismaClient, actor: AuthorizationContext, permission: FinanceContractPermission) {
  const auth = new AuthorizationService(new DataScopeService(db));
  auth.requireAction(actor, permission);
  return { AND: [
    { deletedAt: null },
    await buildContractScopeWhere(db, auth, actor, permission, permission.startsWith('invoice.') ? 'invoice' : 'payment'),
  ] } satisfies Prisma.ContractWhereInput;
}

export function paymentContractScope(db: PrismaClient, actor: AuthorizationContext) {
  return financeContractScope(db, actor, 'payment.create');
}

export async function financeContractChoices(db: PrismaClient, actor: AuthorizationContext,
  input: { page: number; keyword: string; id?: string }, permission: FinanceContractPermission) {
  const contains = { contains: input.keyword, mode: 'insensitive' as const };
  const scope = await financeContractScope(db, actor, permission);
  const where: Prisma.ContractWhereInput = { AND: [
    scope,
    financeContractEligible,
    ...(input.id ? [{ id: input.id }] : []),
    ...(input.keyword ? [{ OR: [
      { contractNo: contains }, { customer: { name: contains } },
      { case: { deletedAt: null, OR: caseNumberSearch(input.keyword) } },
    ] }] : []),
  ] };
  const [rows, total] = await Promise.all([
    db.contract.findMany({ where, orderBy: [{ createdAt: 'desc' }, { id: 'asc' }],
      take: 20, skip: (input.page - 1) * 20,
      // Do not include contract content, case title, narrative, notes or attachments.
      select: { id: true, contractNo: true, customer: { select: { name: true } }, amount: true, receivedAmount: true, paymentTerms: true, status: true, branchId: true,
        case: { select: { id: true, caseNo: true, deletedAt: true, lawyer: { select: { name: true } } } } },
    }),
    db.contract.count({ where }),
  ]);
  // Only reveal business-state failure after the exact id passes the finance scope.
  const unavailableReason = input.id && total === 0
    ? await db.contract.findFirst({ where: { AND: [scope, { id: input.id }] }, select: { id: true } })
      ? 'BUSINESS_STATE' : 'NOT_ACCESSIBLE'
    : undefined;
  const orgs = await db.organization.findMany({ where: { id: { in: rows.flatMap(r => r.branchId ? [r.branchId] : []) } }, select: { id: true, name: true } });
  return { total, unavailableReason, list: rows.map(row => {
    const caseNo = row.case && !row.case.deletedAt ? row.case.caseNo : undefined;
    return { id: row.id, contractNo: row.contractNo, customerName: row.customer.name,
      label: [row.contractNo, row.customer.name, caseNo].filter(Boolean).join('｜'),
      caseId: row.case && !row.case.deletedAt ? row.case.id : undefined, caseNo, lawyerName: row.case && !row.case.deletedAt ? row.case.lawyer?.name : undefined,
      amount: row.amount.toFixed(2), receivedAmount: row.receivedAmount.toFixed(2),
      outstandingAmount: Prisma.Decimal.max(row.amount.minus(row.receivedAmount), 0).toFixed(2), paymentTerms: row.paymentTerms, status: row.status,
      organizationName: orgs.find(o => o.id === row.branchId)?.name ?? '未设置',
    };
  }) };
}

export function paymentContractChoices(db: PrismaClient, actor: AuthorizationContext,
  input: { page: number; keyword: string; id?: string }) {
  return financeContractChoices(db, actor, input, 'payment.create');
}
