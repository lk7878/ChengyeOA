import { lockPayrollBatch, payrollVoidBlocksPayment } from './payroll-batch-lock';
import { adjustmentLines, requireCurrentAdjustmentReceipts } from './settlement-adjustment';
import { lockCaseReceiptLedger, readCaseReceiptTotals } from '../finance/case-net-receipts';
import { requireCurrentSettlementReceipts, settlementReceiptIsCurrent } from './settlement-receipt-basis';
import { createHash } from 'node:crypto';
import { validateApprovalFile } from '../../domain/approval/approval-file-validation';
import ExcelJS from 'exceljs';
import { check } from '../../domain/workflow/schema';
import { object, text } from '../collaboration/collaboration-policy';
import { requirePayrollManagement } from './payroll-access';
import { D } from './settlement-calculation';
import { SettlementService, payLog } from './settlement-service';

export async function bindEarnings(service: SettlementService, batchId: string, raw: unknown) {
  requirePayrollManagement(service.actor);
  const b = object(raw);
  const inputs = b.ids ?? [];
  const adjustmentInputs = b.adjustmentIds ?? [];
  check(Array.isArray(inputs) && Array.isArray(adjustmentInputs) && inputs.length + adjustmentInputs.length > 0 &&
    inputs.length + adjustmentInputs.length <= 1000, '请选择要入薪的结算单或调整记录');
  const ids = [...new Set(inputs.map(id => text(id)))].sort();
  const adjustmentIds = [...new Set(adjustmentInputs.map(id => text(id)))].sort();
  return service.db.$transaction(
    async (tx) => {
      await tx.$queryRaw`SELECT id FROM payroll_batch WHERE id=${batchId} FOR UPDATE`;
      const batch = await tx.payrollBatch.findFirst({
        where: { id: batchId, ownerUserId: service.actor.userId },
        include: { attachment: true },
      });
      check(batch && !batch.instanceId && !batch.workflowInstanceId, '工资草稿不可用', 409);
      const access = await service.rights(tx);
      const parents = await tx.casePayAdjustment.findMany({
        where: { id: { in: adjustmentIds } }, select: { settlementId: true },
      });
      for (const id of [...new Set([...ids, ...parents.map(row => row.settlementId)])].sort()) {
        await tx.$queryRaw`SELECT id FROM case_settlement WHERE id=${id} FOR UPDATE`;
      }
      const rows = await tx.caseSettlement.findMany({
        where: { id: { in: ids }, policyId: { in: access.finance }, period: batch.period },
        include: { lines: true },
      });
      const adjustments = await tx.casePayAdjustment.findMany({
        where: { id: { in: adjustmentIds }, settlement: { policyId: { in: access.finance } }, period: batch.period },
        include: { settlement: { select: { caseId: true } } },
      });
      check(rows.length === ids.length && adjustments.length === adjustmentIds.length, '无权限或所属月份不同', 403);
      await lockCaseReceiptLedger(tx, [...rows.map(row => row.caseId), ...adjustments.map(row => row.settlement.caseId)]);
      await requireCurrentSettlementReceipts(tx, rows);
      await requireCurrentAdjustmentReceipts(tx, adjustments);
      if (rows.every(row => row.payrollId === batchId) && adjustments.every(row => row.payrollId === batchId)) {
        const count = await tx.caseSettlement.count({ where: { payrollId: batchId } }) +
          await tx.casePayAdjustment.count({ where: { payrollId: batchId } });
        check(count === ids.length + adjustmentIds.length, '已入薪记录与本次清单不一致', 409);
        return batch.id;
      }
      check(batch.version === b.version, '工资表已更新，请刷新', 409);
      check(
        !(await tx.caseSettlement.count({ where: { payrollId: batchId } })) &&
          !(await tx.casePayAdjustment.count({ where: { payrollId: batchId } })),
        '此工资表已导入，请在导入前一次选齐全部结算单',
        409,
      );
      const totals = new Map<string, InstanceType<typeof D>>();
      for (const row of rows) {
        check(row.status === 'CONFIRMED' || row.status === 'IN_PAYROLL', '仅已确认记录可入薪');
        if (row.payrollId) {
          const old = await tx.payrollBatch.findUnique({
            where: { id: row.payrollId },
            include: { workflow: true, instance: true },
          });
          check(
            ['REJECTED', 'WITHDRAWN'].includes((old?.workflow ?? old?.instance)?.status ?? ''),
            '记录已经计入其他工资批次',
            409,
          );
        }
        for (const line of row.lines)
          totals.set(line.employeeNo, (totals.get(line.employeeNo) ?? new D(0)).add(line.amount));
      }
      for (const row of adjustments) {
        check(row.status === 'APPROVED' && !row.payrollId, '调整记录须审批通过，且只能入薪一次', 409);
        for (const line of adjustmentLines(row)) {
          totals.set(line.employeeNo, (totals.get(line.employeeNo) ?? new D(0)).add(line.amount));
        }
      }
      const people = await tx.employee.findMany({
        where: { employeeNo: { in: [...totals.keys()] } },
        select: { id: true, employeeNo: true },
      });
      for (const line of [...rows.flatMap(row => row.lines), ...adjustments.flatMap(adjustmentLines)]) {
        const matches = people.filter(p => p.employeeNo === line.employeeNo);
        check(matches.length === 1 && matches[0].id === line.employeeId,
          '员工编号已变更或被复用，请财务核对：' + line.employeeNo);
      }
      validateApprovalFile(batch.attachment.fileName, batch.attachment.bytes);
      const book = new ExcelJS.Workbook();
      try {
        await book.xlsx.load(Uint8Array.from(batch.attachment.bytes).buffer);
      } catch {
        check(false, '工资附件无法读取，请先上传有效的 XLSX 工资草稿');
      }
      const sheets = book.worksheets
        .map((sheet) => {
          const heads = new Map<string, number[]>();
          sheet.getRow(1).eachCell((cell, i) => {
            const label = cell.text.trim();
            heads.set(label, [...(heads.get(label) ?? []), i]);
          });
          return { sheet, no: heads.get('员工编号'), pay: heads.get('案件绩效') };
        })
        .filter((s) => s.no && s.pay);
      check(
        sheets.length === 1 && sheets[0].no?.length === 1 && sheets[0].pay?.length === 1,
        '工资表须有且仅有一张工作表首行包含“员工编号”和“案件绩效”两列',
      );
      const { sheet, no, pay } = sheets[0],
        seen = new Set<string>();
      sheet.eachRow((row, i) => {
        if (i === 1) return;
        const employeeNo = row.getCell(no[0]).text.trim(),
          total = totals.get(employeeNo);
        if (!total) return;
        const cell = row.getCell(pay[0]);
        check(!seen.has(employeeNo), '工资表有重复员工编号：' + employeeNo);
        check(
          cell.value == null || cell.value === 0 || cell.value === '',
          '工资表已有案件绩效，请核对后使用空白绩效列',
        );
        check(total.abs().lt('10000000000000'), '金额超过电子表格精度');
        cell.value = total.toNumber();
        cell.numFmt = '0.00';
        seen.add(employeeNo);
      });
      check(seen.size === totals.size, '工资表缺少分配明细中的员工编号');
      book.calcProperties.fullCalcOnLoad = true;
      const bytes = Buffer.from(await book.xlsx.writeBuffer());
      validateApprovalFile(batch.attachment.fileName, bytes);
      const attachment = await tx.approvalAttachment.create({
        data: {
          ownerUserId: service.actor.userId,
          sourceId: batch.attachmentId,
          fileName: batch.attachment.fileName,
          mimeType: batch.attachment.mimeType,
          fileSize: bytes.length,
          bytes,
          sha256: createHash('sha256').update(bytes).digest('hex'),
        },
      });
      await tx.payrollBatch.update({
        where: { id: batchId },
        data: { attachmentId: attachment.id, version: { increment: 1 } },
      });
      await tx.caseSettlement.updateMany({
        where: { id: { in: ids } },
        data: { status: 'IN_PAYROLL', payrollId: batchId, version: { increment: 1 } },
      });
      await tx.casePayAdjustment.updateMany({ where: { id: { in: adjustmentIds } },
        data: { status: 'IN_PAYROLL', payrollId: batchId, version: { increment: 1 } } });
      await payLog(tx, service.actor, batchId, 'CASE_PAY_PAYROLL', {
        ids, adjustmentIds,
        attachmentId: attachment.id,
        sourceAttachmentId: batch.attachmentId,
      });
      return batch.id;
    },
    { timeout: 30000 },
  );
}
export async function markPaid(service: SettlementService, id: string, raw: unknown) {
  const { payrollId, version } = object(raw);
  check(typeof payrollId === 'string' && payrollId && Number.isSafeInteger(version), '请刷新结算单后重新登记发放', 409);
  return service.db.$transaction(async (tx) => {
    await lockPayrollBatch(tx, payrollId);
    await tx.$queryRaw`SELECT id FROM case_settlement WHERE id=${id} FOR UPDATE`;
    const r = await service.rights(tx);
    const row = await tx.caseSettlement.findFirst({ where: { id, policyId: { in: r.finance } } });
    check(row, '未找到可登记的记录', 404);
    check(row.payrollId === payrollId, '工资批次已变更，请刷新后核对', 409);
    if (row.status === 'PAID') return;
    check(row.status === 'IN_PAYROLL' && row.version === version, '结算单已变更，请刷新后核对', 409);
    check(!await payrollVoidBlocksPayment(tx, payrollId), '该工资批次正在作废审核或已作废，不能登记发放', 409);
    await lockCaseReceiptLedger(tx, [row.caseId]);
    const current = (await readCaseReceiptTotals(tx, [row.caseId])).get(row.caseId);
    if (!settlementReceiptIsCurrent(row, current)) {
      const correction = await tx.casePayAdjustment.findFirst({
        where: { settlementId: id, status: 'RECORDED' },
        orderBy: [{ createdAt: 'desc' }, { id: 'desc' }], select: { netAmount: true },
      });
      check(current && correction?.netAmount.eq(current.net),
        '案件净到账已变化，请办理已审批工资的绩效调整后再登记原批次', 409);
    }
    const batch = await tx.payrollBatch.findUnique({
      where: { id: row.payrollId },
      include: { workflow: true, instance: true },
    });
    check((batch?.workflow ?? batch?.instance)?.status === 'APPROVED', '请先完成工资审批', 409);
    const directorId = text(object(row.snapshot).directorId);
    const approved = batch.workflowInstanceId
      ? await tx.workflowTask.count({
          where: { instanceId: batch.workflowInstanceId, assigneeId: directorId, status: 'APPROVED' },
        })
      : await tx.approvalTask.count({
          where: { instanceId: batch.instanceId, processedBy: directorId, status: 'APPROVED' },
        });
    check(approved, '该批次缺少结算规则指定主任的审批记录', 409);
    await tx.caseSettlement.update({ where: { id }, data: { status: 'PAID', version: { increment: 1 } } });
    await payLog(tx, service.actor, id, 'CASE_PAY_PAID', { batchId: batch.id, directorId });
  });
}

// Undo a whole import to preserve other wage components and the exact original workbook.
export async function releaseEarnings(service: SettlementService, batchId: string, raw: unknown) {
  const version = object(raw).version;
  requirePayrollManagement(service.actor);
  return service.db.$transaction(async (tx) => {
    await tx.$queryRaw`SELECT id FROM payroll_batch WHERE id=${batchId} FOR UPDATE`;
    const batch = await tx.payrollBatch.findFirst({
      where: { id: batchId, ownerUserId: service.actor.userId },
      include: { attachment: true, instance: true, workflow: true },
    });
    check(batch && batch.version === version, '工资批次不可用或已更新', 409);
    const state = (batch.workflow ?? batch.instance)?.status ?? 'DRAFT';
    check(['DRAFT', 'WITHDRAWN', 'REJECTED'].includes(state), '审批中或已通过的工资表不可撤销入薪', 409);
    const rights = await service.rights(tx);
    const rows = await tx.caseSettlement.findMany({
      where: { payrollId: batchId },
      select: { id: true, policyId: true, status: true },
    });
    const adjustments = await tx.casePayAdjustment.findMany({ where: { payrollId: batchId },
      select: { id: true, status: true, settlement: { select: { policyId: true } } } });
    check((rows.length || adjustments.length) &&
      rows.every(r => r.status === 'IN_PAYROLL' && rights.finance.includes(r.policyId)) &&
      adjustments.every(r => r.status === 'IN_PAYROLL' && rights.finance.includes(r.settlement.policyId)),
      '须具有该批次全部结算单和调整记录的财务授权', 403);
    if (state === 'DRAFT') {
      check(batch.attachment.sourceId, '缺少导入前的工资草稿', 409);
      await tx.payrollBatch.update({
        where: { id: batchId },
        data: { attachmentId: batch.attachment.sourceId, version: { increment: 1 } },
      });
    }
    const released = await tx.caseSettlement.updateMany({
      where: { payrollId: batchId, status: 'IN_PAYROLL' },
      data: { payrollId: null, status: 'CONFIRMED', version: { increment: 1 } },
    });
    check(rows.length === released.count, '其他财务操作已更新结算单，请刷新重试', 409);
    const releasedAdjustments = await tx.casePayAdjustment.updateMany({
      where: { payrollId: batchId, status: 'IN_PAYROLL' },
      data: { payrollId: null, status: 'APPROVED', version: { increment: 1 } },
    });
    check(adjustments.length === releasedAdjustments.count, '调整记录已更新，请刷新重试', 409);
    await payLog(tx, service.actor, batchId, 'CASE_PAY_RELEASE', {
      adjustmentIds: adjustments.map(row => row.id),
      ids: rows.map((r) => r.id),
      attachmentId: batch.attachmentId,
    });
  });
}
