import { registeredAgencyFee, registeredContractFee } from '../case/registration-fee';
import { caseNumberSearch } from '../case/case-numbering';
import { Prisma, PrismaClient } from '@prisma/client';
import { AuthorizationContext, AuthorizationService } from '../authorization/authorization-service';
import { DataScopeService } from '../authorization/data-scope-service';
import { financeContractEligible } from './finance-contract-eligibility';
import { buildContractScopeWhere } from './contract-scope';
import { verifiedSealAmount } from './contract-amount-correction';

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
      // Only the fee extracted from intake or the historical snapshot enters the finance response.
      select: { id: true, contractNo: true, customer: { select: { name: true } }, amount: true, version: true, receivedAmount: true, sourceType: true, terms: true, paymentTerms: true, status: true, branchId: true,
        caseSealRequest: { select: { id: true } },
        case: { select: { id: true, caseNo: true, deletedAt: true, intakeData: true, lawyer: { select: { name: true } } } } },
    }),
    db.contract.count({ where }),
  ]);
  // Contract-level pending total shares the authorized finance summary scope, not individual receipt details.
  const pending = rows.length ? await db.payment.groupBy({ by: ['contractId'], where: { contractId: { in: rows.map(r => r.id) }, status: 'PENDING', deletedAt: null }, _sum: { amount: true } }) : [];
  const invoicing = permission.startsWith('invoice.');
  const invoices = new Map(invoicing && rows.length ? (await db.invoiceRequest.groupBy({
    by: ['contractId'], where: { contractId: { in: rows.map(r => r.id) }, status: { in: ['PENDING', 'APPROVED', 'COMPLETED'] } },
    _sum: { amount: true },
  })).map(row => [row.contractId, row._sum.amount]) : []);
  // Only reveal business-state failure after the exact id passes the finance scope.
  const unavailableReason = input.id && total === 0
    ? await db.contract.findFirst({ where: { AND: [scope, { id: input.id }] }, select: { id: true } })
      ? 'BUSINESS_STATE' : 'NOT_ACCESSIBLE'
    : undefined;
  const sealIds = rows.flatMap(r => r.caseSealRequest ? [r.caseSealRequest.id] : []);
  const verifiedAmounts = new Map(sealIds.length ? (await db.operationLog.findMany({
    where: { targetType: 'CASE_SEAL', action: 'CASE_CONTRACT_STAMPED', targetId: { in: sealIds } },
    orderBy: [{ createdAt: 'desc' }, { id: 'desc' }], distinct: ['targetId'],
    select: { targetId: true, newValues: true },
  })).map(log => [log.targetId, verifiedSealAmount(log.newValues)]) : []);
  const orgs = await db.organization.findMany({ where: { id: { in: rows.flatMap(r => r.branchId ? [r.branchId] : []) } }, select: { id: true, name: true } });
  return { total, unavailableReason, list: rows.map(row => {
    const linkedCase = row.case && !row.case.deletedAt ? row.case : null;
    const registeredAmount = linkedCase
      ? registeredAgencyFee(linkedCase.intakeData)
      : row.sourceType === 'CASE' ? registeredContractFee(row.terms) : null;
    const caseNo = linkedCase?.caseNo;
    const verified = row.caseSealRequest && verifiedAmounts.get(row.caseSealRequest.id)?.eq(row.amount);
    const amountMismatch = !verified && registeredAmount !== null && !registeredAmount.equals(row.amount);
    const amountReviewRequired = amountMismatch && row.amount.isZero() && registeredAmount?.gt(0) === true;
    return { id: row.id, contractNo: row.contractNo, customerName: row.customer.name,
      label: [row.contractNo, row.customer.name, caseNo].filter(Boolean).join('｜'),
      caseId: linkedCase?.id, caseNo, lawyerName: linkedCase?.lawyer?.name,
      amount: row.amount.toFixed(2), pendingAmount: (pending.find(p => p.contractId === row.id)?._sum.amount ?? new Prisma.Decimal(0)).toFixed(2),
      registeredAmount: registeredAmount?.toFixed(2), registeredAmountSource: registeredAmount !== null ? linkedCase ? 'CASE_INTAKE' as const : 'CONTRACT_SNAPSHOT' as const : undefined,
      amountMismatch, receivedAmount: row.receivedAmount.toFixed(2),
      amountReviewRequired, canCorrectAmount: actor.isSystemSuperAdmin && amountReviewRequired && row.sourceType === 'CASE' &&
        ['SIGNED', 'EFFECTIVE'].includes(row.status), version: row.version,
      ...(invoicing ? { remainingInvoiceAmount: Prisma.Decimal.max(row.amount.minus(invoices.get(row.id) ?? 0), 0).toFixed(2) } : {}),
      outstandingAmount: Prisma.Decimal.max(row.amount.minus(row.receivedAmount), 0).toFixed(2), paymentTerms: row.paymentTerms, status: row.status,
      organizationName: orgs.find(o => o.id === row.branchId)?.name ?? '未设置',
    };
  }) };
}

export function paymentContractChoices(db: PrismaClient, actor: AuthorizationContext,
  input: { page: number; keyword: string; id?: string }) {
  return financeContractChoices(db, actor, input, 'payment.create');
}
