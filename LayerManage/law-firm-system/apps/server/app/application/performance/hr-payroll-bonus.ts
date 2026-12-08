import { Prisma, PrismaClient } from '@prisma/client';
import ExcelJS from 'exceljs';
import { createHash } from 'node:crypto';
import { AuthorizationContextLoader } from '../authorization/authorization-context-loader';
import { AuthorizationContext, AuthorizationService } from '../authorization/authorization-service';
import { performanceScope } from './performance-scope';
import { canManagePayroll, requirePayrollManagement } from './payroll-access';
import { assertExactKeys, normalizeRequiredText, normalizeVersion } from '../../domain/master-data/master-data-validation';
import { check } from '../../domain/workflow/schema';
import { validateApprovalFile } from '../../domain/approval/approval-file-validation';
import { checkPayrollTotals, payrollLayout, validatePayrollTotals } from './payroll-workbook';

function audit(tx: Prisma.TransactionClient, userId: string, targetId: string, action: string, detail: object) {
  return tx.operationLog.create({ data: { userId, targetType: 'HR_PAYROLL_BONUS', targetId, action, newValues: JSON.stringify(detail) } });
}

// All payroll mutations lock the batch first. Award confirmation only locks its performance record.
export async function validateHrPayroll(tx: Prisma.TransactionClient, batch: { id: string; attachmentId: string; ownerUserId: string }) {
  const imported = await tx.payrollHrBonusImport.findUnique({ where: { batchId: batch.id } });
  const bonuses = await tx.hrPayrollBonus.findMany({ where: { payrollId: batch.id } });
  if (!imported && !bonuses.length) return;
  check(imported && !imported.releasedAt && imported.resultAttachmentId === batch.attachmentId && bonuses.length > 0,
    '人事奖金入薪关联已变化，请刷新核对', 409);
  check(bonuses.every(row => row.status === 'IN_PAYROLL' && row.financeUserId === batch.ownerUserId), '人事奖金状态或财务经办人不一致', 409);
  const file = await tx.approvalAttachment.findUniqueOrThrow({ where: { id: batch.attachmentId } });
  check(createHash('sha256').update(file.bytes).digest('hex') === file.sha256, '工资表校验失败', 409);
  await validatePayrollTotals(file.bytes);
}

export class HrPayrollBonusService {
  constructor(private db: PrismaClient, private actor: AuthorizationContext) {}

  async financeOptions() {
    new AuthorizationService().requireAction(this.actor, 'performance.confirm');
    const users = await this.db.user.findMany({ where: { status: 'ENABLED' }, select: { id: true, username: true, employee: { select: { name: true } } }, orderBy: { username: 'asc' } });
    const loader = new AuthorizationContextLoader(this.db);
    const result: { id: string; label: string }[] = [];
    for (const user of users) {
      if (canManagePayroll(await loader.load(user.id))) result.push({ id: user.id, label: `${user.employee?.name ?? user.username}（${user.username}）` });
    }
    return result;
  }

  async confirm(id: string, input: unknown) {
    assertExactKeys(input, ['version', 'payPeriod', 'financeUserId']);
    const version = normalizeVersion(input.version);
    const payPeriod = normalizeRequiredText(input.payPeriod, 7, 7);
    const financeUserId = normalizeRequiredText(input.financeUserId, 1, 100);
    check(/^\d{4}-(0[1-9]|1[0-2])$/.test(payPeriod), '请选择有效的入薪月份');
    const scope = await performanceScope(this.db, this.actor, 'performance.confirm');
    return this.db.$transaction(async tx => {
      await tx.$queryRaw`SELECT id FROM performance WHERE id=${id} FOR UPDATE`;
      const row = await tx.performance.findFirst({ where: { AND: [{ id }, scope] }, include: { employee: true, payrollBonus: true } });
      check(row, '绩效记录不存在或无权确认奖金', 404);
      if (row.payrollBonus) {
        check(row.payrollBonus.payPeriod === payPeriod && row.payrollBonus.financeUserId === financeUserId, '奖金已确认，请核对既有入薪月份和财务经办人', 409);
        return row.payrollBonus;
      }
      check(row.version === version && row.status === 'CONFIRMED', '请先完成考核确认，并刷新记录', 409);
      check(row.bonus && row.bonus.gt(0) && row.bonus.lt('10000000000000') && row.bonus.decimalPlaces() <= 2, '仅大于零且精确到分的奖金可以入薪');
      check(row.employee.employeeNo && !row.employee.deletedAt, '员工信息不可用，请先核对员工编号');
      const finance = await tx.user.findFirst({ where: { id: financeUserId, status: 'ENABLED' } });
      check(finance && canManagePayroll(await new AuthorizationContextLoader(tx).load(financeUserId)), '指定账号不具备工资办理权限', 403);
      const bonus = await tx.hrPayrollBonus.create({ data: {
        performanceId: id, employeeId: row.employeeId, employeeNo: row.employee.employeeNo, employeeName: row.employee.name,
        amount: row.bonus, payPeriod, financeUserId, confirmedBy: this.actor.userId,
      } });
      await tx.performance.update({ where: { id }, data: { version: { increment: 1 } } });
      await audit(tx, this.actor.userId, id, 'HR_BONUS_CONFIRM', { amount: bonus.amount.toFixed(2), payPeriod, financeUserId });
      return bonus;
    });
  }

  async candidates(batchId: string) {
    requirePayrollManagement(this.actor);
    const batch = await this.db.payrollBatch.findFirst({ where: { id: batchId, ownerUserId: this.actor.userId } });
    check(batch && !batch.instanceId && !batch.workflowInstanceId, '工资草稿不存在或不可导入', 409);
    return this.db.hrPayrollBonus.findMany({
      where: { financeUserId: this.actor.userId, payPeriod: batch.period, status: 'CONFIRMED', payrollId: null },
      include: { performance: { select: { period: true, type: true } } }, orderBy: [{ employeeNo: 'asc' }, { confirmedAt: 'asc' }],
    });
  }

  async bind(batchId: string, input: unknown) {
    requirePayrollManagement(this.actor);
    assertExactKeys(input, ['version', 'ids']);
    const version = normalizeVersion(input.version);
    check(Array.isArray(input.ids) && input.ids.length > 0 && input.ids.length <= 1000, '请选择本次全部入薪奖金');
    const ids = [...new Set(input.ids.map(id => normalizeRequiredText(id, 1, 100)))].sort();
    return this.db.$transaction(async tx => {
      await tx.$queryRaw`SELECT id FROM payroll_batch WHERE id=${batchId} FOR UPDATE`;
      const batch = await tx.payrollBatch.findFirst({ where: { id: batchId, ownerUserId: this.actor.userId }, include: { attachment: true, hrBonusImport: true } });
      check(batch && !batch.instanceId && !batch.workflowInstanceId, '工资草稿不可用', 409);
      for (const id of ids) await tx.$queryRaw`SELECT "performanceId" FROM hr_payroll_bonus WHERE "performanceId"=${id} FOR UPDATE`;
      const rows = await tx.hrPayrollBonus.findMany({ where: { performanceId: { in: ids }, financeUserId: this.actor.userId, payPeriod: batch.period } });
      check(rows.length === ids.length, '奖金不存在、月份不符或未指定给当前财务经办人', 403);
      if (batch.hrBonusImport && !batch.hrBonusImport.releasedAt) {
        check(rows.every(r => r.payrollId === batchId && r.status === 'IN_PAYROLL') &&
          await tx.hrPayrollBonus.count({ where: { payrollId: batchId } }) === ids.length, '此工资表已导入人事奖金；如需改选，请先撤销本次人事奖金入薪', 409);
        await validateHrPayroll(tx, batch);
        return { id: batchId };
      }
      check(batch.version === version, '工资表已更新，请刷新', 409);
      check(!batch.hrBonusImport && rows.every(r => r.status === 'CONFIRMED' && !r.payrollId), '奖金已入薪或已发放，不能重复计入', 409);
      const people = await tx.employee.findMany({ where: { employeeNo: { in: rows.map(r => r.employeeNo) } }, select: { id: true, employeeNo: true } });
      check(rows.every(r => people.filter(p => p.employeeNo === r.employeeNo && p.id === r.employeeId).length === 1), '员工编号已变更，请核对人事奖金记录', 409);
      const totals = new Map<string, Prisma.Decimal>();
      for (const r of rows) totals.set(r.employeeNo, (totals.get(r.employeeNo) ?? new Prisma.Decimal(0)).add(r.amount));
      validateApprovalFile(batch.attachment.fileName, batch.attachment.bytes);
      check(createHash('sha256').update(batch.attachment.bytes).digest('hex') === batch.attachment.sha256, '工资表校验失败', 409);
      const book = new ExcelJS.Workbook();
      try { await book.xlsx.load(Uint8Array.from(batch.attachment.bytes).buffer); } catch { check(false, '工资附件无法读取'); }
      const { sheet, columns } = payrollLayout(book);
      const seen = new Set<string>();
      sheet.eachRow((row, i) => {
        if (i === 1) return;
        const employeeNo = row.getCell(columns.员工编号).text.trim(), total = totals.get(employeeNo);
        if (!total) return;
        check(!seen.has(employeeNo), '工资表有重复员工编号：' + employeeNo);
        const cell = row.getCell(columns.其他应发);
        const value = cell.value == null || cell.value === '' ? 0 : cell.value;
        check(typeof value === 'number' && Number.isFinite(value), '其他应发须为数值或空白，请先将公式核算为金额：' + employeeNo);
        const original = new Prisma.Decimal(value);
        check(original.decimalPlaces() <= 2 && original.abs().lt('10000000000000'), '其他应发金额精度无效：' + employeeNo);
        const sum = original.add(total);
        check(sum.abs().lt('10000000000000'), '金额超过电子表格精度');
        cell.value = sum.toNumber(); cell.numFmt = '0.00'; seen.add(employeeNo);
      });
      check(seen.size === totals.size, '工资表缺少奖金对应的员工编号');
      checkPayrollTotals(book, true); checkPayrollTotals(book);
      book.calcProperties.fullCalcOnLoad = true;
      const bytes = Buffer.from(await book.xlsx.writeBuffer());
      validateApprovalFile(batch.attachment.fileName, bytes);
      const file = await tx.approvalAttachment.create({ data: { ownerUserId: this.actor.userId, sourceId: batch.attachmentId,
        fileName: batch.attachment.fileName, mimeType: batch.attachment.mimeType, bytes, fileSize: bytes.length,
        sha256: createHash('sha256').update(bytes).digest('hex') } });
      await tx.payrollHrBonusImport.create({ data: { batchId, sourceAttachmentId: batch.attachmentId, resultAttachmentId: file.id } });
      await tx.payrollBatch.update({ where: { id: batchId }, data: { attachmentId: file.id, version: { increment: 1 } } });
      await tx.hrPayrollBonus.updateMany({ where: { performanceId: { in: ids } }, data: { payrollId: batchId, status: 'IN_PAYROLL', version: { increment: 1 } } });
      await audit(tx, this.actor.userId, batchId, 'HR_BONUS_PAYROLL', { ids, sourceAttachmentId: batch.attachmentId, attachmentId: file.id });
      return { id: batchId };
    }, { timeout: 30000 });
  }

  async release(batchId: string, input: unknown) {
    requirePayrollManagement(this.actor);
    assertExactKeys(input, ['version']);
    const version = normalizeVersion(input.version);
    return this.db.$transaction(async tx => {
      await tx.$queryRaw`SELECT id FROM payroll_batch WHERE id=${batchId} FOR UPDATE`;
      const batch = await tx.payrollBatch.findFirst({ where: { id: batchId, ownerUserId: this.actor.userId }, include: { workflow: true, instance: true, hrBonusImport: true, hrBonuses: true } });
      check(batch && batch.version === version && batch.hrBonusImport && !batch.hrBonusImport.releasedAt, '人事奖金入薪状态已更新，请刷新', 409);
      const state = (batch.workflow ?? batch.instance)?.status ?? 'DRAFT';
      check(['DRAFT', 'WITHDRAWN', 'REJECTED'].includes(state), '审批中或已通过的工资表不可撤销入薪', 409);
      await validateHrPayroll(tx, batch);
      await tx.hrPayrollBonus.updateMany({ where: { payrollId: batchId }, data: { payrollId: null, status: 'CONFIRMED', version: { increment: 1 } } });
      await tx.payrollBatch.update({ where: { id: batchId }, data: { version: { increment: 1 }, ...(state === 'DRAFT' ? { attachmentId: batch.hrBonusImport.sourceAttachmentId } : {}) } });
      if (state === 'DRAFT') await tx.payrollHrBonusImport.delete({ where: { batchId } });
      else await tx.payrollHrBonusImport.update({ where: { batchId }, data: { releasedAt: new Date() } });
      await audit(tx, this.actor.userId, batchId, 'HR_BONUS_RELEASE', { ids: batch.hrBonuses.map(r => r.performanceId), preservedSubmittedFile: state !== 'DRAFT' });
      return { id: batchId };
    }, { timeout: 30000 });
  }
}
