import type { Prisma, PrismaClient } from '@prisma/client';
import { check } from '../../domain/workflow/schema';
import { normalizeRequiredText } from '../../domain/master-data/master-data-validation';
import { recordedContractAmount, registeredAgencyFee, registeredContractFee } from '../case/registration-fee';
import { notifyDeliveryChange } from '../collaboration/delivery-change';

export function verifiedSealAmount(values: string | null) {
  try {
    return recordedContractAmount(JSON.parse(values ?? 'null')?.signedAmount);
  } catch {
    return null;
  }
}

export async function assertNoContractFinancialObligations(tx: Prisma.TransactionClient, contractId: string) {
  const [payments, invoices, refunds, plans] = await Promise.all([
    tx.payment.count({ where: { contractId, deletedAt: null, status: { in: ['PENDING', 'CONFIRMED', 'REFUNDED'] } } }),
    tx.invoiceRequest.count({ where: { contractId, status: { in: ['PENDING', 'APPROVED', 'COMPLETED'] } } }),
    tx.refundRequest.count({ where: { contractId, status: { in: ['PENDING', 'APPROVED', 'EXECUTED'] } } }),
    tx.paymentPlan.count({ where: { contractId } }),
  ]);
  check(!payments && !invoices && !refunds && !plans, '合同已有收款、发票、退款减免或应收计划，请走合同变更及财务核对流程', 409);
}

/** Repair only the legacy zero-amount case supported by matching registration, contract and seal evidence. */
export async function correctLegacyCaseContractAmount(db: PrismaClient, contractId: string,
  input: { version?: unknown; amount?: unknown; reason?: unknown },
  actor: { origin: 'ADMIN'; userId: string } | { origin: 'AUTHORIZED_MAINTENANCE'; userId: null },
) {
  const { version } = input;
  check(typeof version === 'number' && Number.isSafeInteger(version), '合同版本无效，请刷新');
  const amount = recordedContractAmount(input.amount);
  check(amount?.gt(0) && amount, '请输入签署合同的实际金额');
  const reason = normalizeRequiredText(input.reason, 1, 300);
  return db.$transaction(async tx => {
    await tx.$queryRaw`SELECT id FROM contract WHERE id=${contractId} FOR UPDATE`;
    const contract = await tx.contract.findUnique({
      where: { id: contractId },
      include: { case: { select: { id: true, caseNo: true, deletedAt: true, intakeData: true } } },
    });
    check(contract && !contract.deletedAt && contract.case && !contract.case.deletedAt &&
      contract.sourceType === 'CASE' && contract.sourceId === contract.case.id &&
      ['SIGNED', 'EFFECTIVE'].includes(contract.status), '仅支持补正已盖章的历史案件合同', 409);
    const seal = await tx.caseSealRequest.findFirst({
      where: { caseId: contract.case.id, contractId, status: 'STAMPED' }, select: { id: true, snapshot: true, stampedFileIds: true },
    });
    const snapshot = seal?.snapshot as { intake?: unknown } | undefined;
    check(seal && Array.isArray(seal.stampedFileIds) && seal.stampedFileIds.length > 0 &&
      registeredAgencyFee(snapshot?.intake)?.eq(amount) &&
      registeredContractFee(contract.terms)?.eq(amount) && registeredAgencyFee(contract.case.intakeData)?.eq(amount),
    '登记、合同留存资料或盖章记录未能一致印证该金额，请走合同变更核对流程', 409);
    check(await tx.caseFile.count({ where: { caseId: contract.case.id, retiredAt: null,
      category: '合同附件', id: { in: seal.stampedFileIds as string[] } } }), '盖章合同附件不可用，请先核对原件', 409);
    if (contract.amount.eq(amount)) {
      const prior = await tx.operationLog.findFirst({
        where: { targetType: 'CONTRACT', targetId: contractId, action: 'CONTRACT_AMOUNT_CORRECTION' },
        orderBy: [{ createdAt: 'desc' }, { id: 'desc' }], select: { id: true },
      });
      if (prior) return { amount: amount.toFixed(2), auditId: prior.id, changed: false };
    }
    check(contract.version === version, '合同已变化，请刷新后核对', 409);
    check(contract.amount.isZero() && contract.receivedAmount.isZero(), '当前合同不属于历史零元遗漏补正范围', 409);
    const stamp = await tx.operationLog.findFirst({
      where: { targetType: 'CASE_SEAL', targetId: seal.id, action: 'CASE_CONTRACT_STAMPED' },
      orderBy: [{ createdAt: 'desc' }, { id: 'desc' }], select: { newValues: true },
    });
    check(!verifiedSealAmount(stamp?.newValues ?? null), '盖章时已核对签署金额，请通过合同变更流程处理', 409);
    await assertNoContractFinancialObligations(tx, contractId);
    await tx.contract.update({ where: { id: contractId }, data: {
      amount, version: { increment: 1 }, ...(actor.userId ? { updatedBy: actor.userId } : {}),
    } });
    const audit = await tx.operationLog.create({ data: { userId: actor.userId,
      targetType: 'CONTRACT', targetId: contractId, action: 'CONTRACT_AMOUNT_CORRECTION',
      oldValues: JSON.stringify({ amount: contract.amount.toFixed(2), version: contract.version }),
      newValues: JSON.stringify({ amount: amount.toFixed(2), version: contract.version + 1, reason, origin: actor.origin,
        operator: actor.userId ?? 'Codex（用户授权运维）',
        caseNo: contract.case.caseNo, contractNo: contract.contractNo, sealId: seal.id, sealedFiles: seal.stampedFileIds }),
    } });
    if (actor.userId) await notifyDeliveryChange(tx, actor.userId, contract.case.id);
    return { amount: amount.toFixed(2), auditId: audit.id, changed: true };
  });
}
