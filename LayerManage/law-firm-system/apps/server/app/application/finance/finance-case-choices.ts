import { Prisma, PrismaClient } from '@prisma/client';
import { AuthorizationContext } from '../authorization/authorization-service';
import { financeContractScope, FinanceContractPermission } from '../contract/payment-contract-choices';
import { financeContractEligible } from '../contract/finance-contract-eligibility';
import { caseFinanceScope } from './case-finance-scope';
import { caseNumberSearch } from '../case/case-numbering';

/** Minimal finance projection; no case.read grant, narrative, title or attachments. */
export async function financeCaseChoices(db: PrismaClient, actor: AuthorizationContext,
  input: { page: number; keyword: string; id?: string }, permission: FinanceContractPermission) {
  const where: Prisma.CaseWhereInput = { AND: [
    { deletedAt: null },
    { OR: [
      { contract: { AND: [await financeContractScope(db, actor, permission), financeContractEligible] } },
      { contractId: null, financeTask: await caseFinanceScope(db, actor, permission) },
    ] },
    ...(input.id ? [{ id: input.id }] : []),
    ...(input.keyword ? [{ OR: [...caseNumberSearch(input.keyword), { customer: { name: { contains: input.keyword, mode: 'insensitive' as const } } }, { contract: { contractNo: { contains: input.keyword, mode: 'insensitive' as const } } }] }] : []),
  ] };
  const [total, rows] = await Promise.all([db.case.count({ where }), db.case.findMany({ where,
    select: { id: true, caseNo: true, customer: { select: { name: true } }, contractId: true, contract: { select: { contractNo: true } }, financeTask: { select: { id: true } } },
    orderBy: [{ createdAt: 'desc' }, { id: 'asc' }], take: 20, skip: (input.page - 1) * 20 })]);
  return { total, list: rows.map(r => ({ id: r.id, caseId: r.id, caseNo: r.caseNo, contractId: r.contractId,
    financeTaskId: r.financeTask?.id, label: [r.caseNo, r.customer.name, r.contract?.contractNo ?? '无需合同'].join('｜') })) };
}
