import { requireCurrentAdjustmentReceipts } from './settlement-adjustment';
import { lockCaseReceiptLedger } from '../finance/case-net-receipts';
import { requireCurrentSettlementReceipts } from './settlement-receipt-basis';
import type { Prisma } from '@prisma/client';
import { check } from '../../domain/workflow/schema';

// Read the director recorded when the settlements were submitted, even if policy has since changed.
export async function checkSettlementApprovals(tx: Prisma.TransactionClient, id: string, workflow: boolean) {
  const batch = await tx.payrollBatch.findFirst({
    where: workflow ? { workflowInstanceId: id } : { instanceId: id },
    select: { id: true },
  });
  if (!batch) return;
  const rows = await tx.caseSettlement.findMany({
    where: { payrollId: batch.id },
    select: { snapshot: true, caseId: true, basisAmount: true, status: true },
  });
  const adjustments = await tx.casePayAdjustment.findMany({
    where: { payrollId: batch.id }, include: { settlement: { select: { caseId: true } } },
  });
  await lockCaseReceiptLedger(tx, [...rows.map(row => row.caseId), ...adjustments.map(row => row.settlement.caseId)]);
  await requireCurrentSettlementReceipts(tx, rows.filter(row => row.status !== 'PAID'));
  await requireCurrentAdjustmentReceipts(tx, adjustments.filter(row => row.status !== 'RECORDED'));
  const directors = new Set([...rows.map(r => (r.snapshot as { directorId: string }).directorId),
    ...adjustments.map(row => row.directorId)]);
  if (!directors.size) return;
  const signed = await signedPayrollDirectors(tx, id, workflow);
  check(
    [...directors].every((d) => d && signed.has(d)),
    '此工资表含案件绩效，须由结算规则指定的主任完成审核',
    409,
  );
}

export async function signedPayrollDirectors(tx: Prisma.TransactionClient, id: string, workflow: boolean) {
  if (workflow) {
    const tasks = await tx.workflowTask.findMany({
      where: { instanceId: id, status: 'APPROVED' }, select: { assigneeId: true },
    });
    return new Set(tasks.map(task => task.assigneeId));
  }
  const tasks = await tx.approvalTask.findMany({
    where: { instanceId: id, status: 'APPROVED' }, select: { processedBy: true },
  });
  return new Set(tasks.map(task => task.processedBy));
}
