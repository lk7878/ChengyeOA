import { validateHrPayroll } from './hr-payroll-bonus';
import { createHash } from 'node:crypto';
import { validateApprovalFile } from '../../domain/approval/approval-file-validation';
import { assertExactKeys, normalizeRequiredText, normalizeVersion, parseIsoDate } from '../../domain/master-data/master-data-validation';
import { check } from '../../domain/workflow/schema';
import { AuthorizationContextLoader } from '../authorization/authorization-context-loader';
import { lockCaseReceiptLedger, readCaseReceiptTotals } from '../finance/case-net-receipts';
import { requirePayrollManagement } from './payroll-access';
import { lockPayrollBatch, payrollVoidBlocksPayment } from './payroll-batch-lock';
import { signedPayrollDirectors } from './settlement-approval';
import { requireSettlementReadyForPayment } from './settlement-receipt-basis';
import { SettlementService } from './settlement-service';

const calendarDate = new Intl.DateTimeFormat('sv-SE', { timeZone: 'Asia/Shanghai' });

export async function registerPayrollDisbursement(service: SettlementService, batchId: string, input: unknown) {
  requirePayrollManagement(service.actor);
  assertExactKeys(input, ['version', 'paidOn', 'attachmentId', 'confirmedPaid']);
  const version = normalizeVersion(input.version);
  const attachmentId = normalizeRequiredText(input.attachmentId, 1, 100);
  check(typeof input.paidOn === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(input.paidOn) &&
    input.paidOn <= calendarDate.format(new Date()), '请选择有效的实际发放日期，日期不能晚于今天');
  const paidOn = parseIsoDate(input.paidOn);
  check(input.confirmedPaid === true, '请核对实际付款并确认整批已发放');

  return service.db.$transaction(async tx => {
    await lockPayrollBatch(tx, batchId);
    const actor = await new AuthorizationContextLoader(tx).load(service.actor.userId);
    requirePayrollManagement(actor);
    const batch = await tx.payrollBatch.findFirst({
      where: { id: batchId, ownerUserId: actor.userId },
      include: {
        disbursement: true,
        hrBonuses: true,
        instance: { select: { id: true, status: true, applicantId: true } },
        workflow: { select: { id: true, status: true, applicantId: true } },
        caseSettlements: { include: { case: { select: { caseNo: true } } } },
        casePayAdjustments: { include: { settlement: { select: { caseId: true, policyId: true, case: { select: { caseNo: true } } } } } },
      },
    });
    check(batch, '工资批次不存在或不可访问', 404);
    const approval = batch.workflow ?? batch.instance;
    check(approval?.status === 'APPROVED' && approval.applicantId === actor.userId, '请先完成本批次的工资审批', 409);
    check(!await payrollVoidBlocksPayment(tx, batchId), '该工资批次正在作废审核或已作废，不能登记发放', 409);
    const { finance } = await new SettlementService(service.db, actor).rights(tx);
    check(batch.caseSettlements.every(row => finance.includes(row.policyId)) &&
      batch.casePayAdjustments.every(row => finance.includes(row.settlement.policyId)),
    '需要本批次全部结算单和调整记录的财务办理权限', 403);

    if (batch.disbursement) {
      check(batch.disbursement.attachmentId === attachmentId && batch.disbursement.paidOn.getTime() === paidOn.getTime(),
        '本批次已登记发放，请刷新查看已保存的凭证', 409);
      return { batchId };
    }
    await validateHrPayroll(tx, batch);
    check(batch.version === version, '工资批次已变化，请刷新后核对', 409);

    // Payout, import, and void lock the batch before any linked settlement.
    const parentIds = [...new Set([...batch.caseSettlements.map(row => row.id), ...batch.casePayAdjustments.map(row => row.settlementId)])].sort();
    for (const id of parentIds) await tx.$queryRaw`SELECT id FROM case_settlement WHERE id = ${id} FOR UPDATE`;
    const signed = await signedPayrollDirectors(tx, approval.id, !!batch.workflowInstanceId);
    for (const row of batch.caseSettlements) {
      const director = (row.snapshot as { directorId?: string } | null)?.directorId;
      check(row.status === 'IN_PAYROLL' || row.status === 'PAID', `${row.case.caseNo} 的结算状态已变更，请刷新核对`, 409);
      check(director && signed.has(director), `${row.case.caseNo} 缺少结算规则指定主任的审批记录`, 409);
    }
    for (const row of batch.casePayAdjustments) {
      const { caseNo } = row.settlement.case;
      check(row.status === 'IN_PAYROLL' || row.status === 'RECORDED', `${caseNo} 的绩效调整状态已变更，请刷新核对`, 409);
      check(signed.has(row.directorId), `${caseNo} 的绩效调整缺少指定主任的审批记录`, 409);
    }

    const settlements = batch.caseSettlements.filter(row => row.status === 'IN_PAYROLL');
    const adjustments = batch.casePayAdjustments.filter(row => row.status === 'IN_PAYROLL');
    const caseIds = [...new Set([...settlements.map(row => row.caseId), ...adjustments.map(row => row.settlement.caseId)])];
    await lockCaseReceiptLedger(tx, caseIds);
    const totals = await readCaseReceiptTotals(tx, caseIds);
    for (const row of settlements) {
      await requireSettlementReadyForPayment(tx, row, totals.get(row.caseId), `${row.case.caseNo}：`);
    }
    for (const row of adjustments) {
      check(totals.get(row.settlement.caseId)?.net.eq(row.netAmount),
        `${row.settlement.case.caseNo} 的绩效调整净到账已变化，请先核对该调整`, 409);
    }

    await tx.$queryRaw`SELECT id FROM approval_attachment WHERE id = ${attachmentId} FOR UPDATE`;
    const file = await tx.approvalAttachment.findFirst({
      where: { id: attachmentId, ownerUserId: actor.userId, instanceId: null, payrollBatches: { none: {} }, payrollDisbursement: null },
      select: { fileName: true, bytes: true, sha256: true },
    });
    check(file, '发放凭证不可用，请重新上传本人凭证', 409);
    validateApprovalFile(file.fileName, file.bytes);
    check(createHash('sha256').update(file.bytes).digest('hex') === file.sha256, '发放凭证校验失败，请重新上传', 409);

    const settlementIds = settlements.map(row => row.id);
    const adjustmentIds = adjustments.map(row => row.id);
    const paid = await tx.caseSettlement.updateMany({
      where: { id: { in: settlementIds }, payrollId: batchId, status: 'IN_PAYROLL' },
      data: { status: 'PAID', version: { increment: 1 } },
    });
    const recorded = await tx.casePayAdjustment.updateMany({
      where: { id: { in: adjustmentIds }, payrollId: batchId, status: 'IN_PAYROLL' },
      data: { status: 'RECORDED', version: { increment: 1 } },
    });
    check(paid.count === settlementIds.length && recorded.count === adjustmentIds.length, '入薪记录已变化，请刷新核对', 409);
    await tx.hrPayrollBonus.updateMany({ where: { payrollId: batchId, status: 'IN_PAYROLL' }, data: { status: 'PAID', version: { increment: 1 } } });
    await tx.payrollDisbursement.create({ data: { batchId, attachmentId, paidOn, registeredBy: actor.userId } });
    if (settlements.length || adjustments.length) {
      await tx.operationLog.createMany({
        data: [
          ...settlements.map(row => ({
            userId: actor.userId, targetType: 'CASE_PERFORMANCE', targetId: row.id, action: 'CASE_PAY_PAID',
            newValues: JSON.stringify({ batchId, directorId: (row.snapshot as { directorId: string }).directorId, paidOn: input.paidOn }),
          })),
          ...adjustments.map(row => ({
            userId: actor.userId, targetType: 'CASE_PERFORMANCE', targetId: row.settlementId, action: 'CASE_PAY_ADJUSTMENT_RECORD',
            newValues: JSON.stringify({ id: row.id, batchId, status: 'RECORDED', paidOn: input.paidOn }),
          })),
        ],
      });
    }
    await tx.payrollBatch.update({ where: { id: batchId }, data: { version: { increment: 1 } } });
    await tx.operationLog.create({
      data: {
        userId: actor.userId, targetType: 'PAYROLL_BATCH', targetId: batchId, action: 'PAYROLL_DISBURSEMENT',
        newValues: JSON.stringify({
          paidOn: input.paidOn, attachmentId, approvalId: approval.id,
          settlementIds, adjustmentIds, hrBonusIds: batch.hrBonuses.map(r => r.performanceId),
          alreadyPaidSettlementIds: batch.caseSettlements.filter(row => row.status === 'PAID').map(row => row.id),
          alreadyPaidAdjustmentIds: batch.casePayAdjustments.filter(row => row.status === 'RECORDED').map(row => row.id),
        }),
      },
    });
    return { batchId };
  }, { timeout: 30000 });
}
