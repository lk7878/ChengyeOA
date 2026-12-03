import { lockPayrollBatch, payrollVoidBlocksPayment } from './payroll-batch-lock';
import type { CasePayAdjustment, Prisma } from '@prisma/client';
import { check } from '../../domain/workflow/schema';
import { object, text } from '../collaboration/collaboration-policy';
import { lockCaseReceiptLedger, readCaseReceiptTotals } from '../finance/case-net-receipts';
import { activeEmployee, personFields } from './settlement-scope';
import { calculate, decimal, D } from './settlement-calculation';
import { effectiveRouting } from './settlement-policy-terms';
import { SettlementService, payLog, payPeriod } from './settlement-service';

type AdjustmentLine = { employeeId: string; name: string; employeeNo: string; amount: string; reason: string };
export function adjustmentLines(row: Pick<CasePayAdjustment, 'changes'>) {
  return row.changes as AdjustmentLine[];
}

export async function requireCurrentAdjustmentReceipts(
  tx: Prisma.TransactionClient,
  rows: { netAmount: Prisma.Decimal; settlement: { caseId: string } }[],
) {
  if (!rows.length) return;
  const ids = [...new Set(rows.map(row => row.settlement.caseId))];
  await lockCaseReceiptLedger(tx, ids);
  const totals = await readCaseReceiptTotals(tx, ids);
  check(rows.every(row => totals.get(row.settlement.caseId)?.net.eq(row.netAmount)),
    '调整记录所属案件净到账已变化，请退回并重新发起调整', 409);
}

export async function adjustCasePay(service: SettlementService, settlementId: string, raw: unknown) {
  const b = object(raw);
  const action = text(b.action);
  const userId = service.actor.userId;
  return service.db.$transaction(async tx => {
    if (action === 'record') {
      check(typeof b.payrollId === 'string' && b.payrollId, '请刷新调整记录后重新登记发放', 409);
      await lockPayrollBatch(tx, b.payrollId);
    }
    await tx.$queryRaw`SELECT id FROM case_settlement WHERE id=${settlementId} FOR UPDATE`;
    const access = await service.rights(tx);
    const original = await tx.caseSettlement.findFirst({
      where: { AND: [{ id: settlementId }, access.visible] },
      include: { lines: true, adjustments: true, policy: true,
        payroll: { select: { instance: { select: { status: true } }, workflow: { select: { status: true } } } },
        case: { select: { lawyerId: true } } },
    });
    check(original, '结算记录不可访问', 404);
    const finance = access.finance.includes(original.policyId);
    const originalApproved = original.status === 'IN_PAYROLL' &&
      (original.payroll?.workflow ?? original.payroll?.instance)?.status === 'APPROVED';
    if (action === 'create') {
      const responsible = service.managesRow(access, original) ||
        !!access.employeeId && original.teamId !== null && access.memberTeams.includes(original.teamId) && original.case.lawyerId === access.employeeId;
      check(finance || responsible, '仅结算负责人或获授权财务可发起调整', 403);
      check(original.status === 'PAID' || originalApproved, '仅工资已审批或已发放的结算可发起调整', 409);
      if (original.payrollId) {
        check(!await payrollVoidBlocksPayment(tx, original.payrollId), '原工资批次正在作废审核或已作废', 409);
      }
      check(!original.adjustments.some(row => !['RETURNED', 'RECORDED'].includes(row.status)),
        '本案已有办理中的调整', 409);
      const period = payPeriod(b.period);
      check(period >= original.period, '调整月份不能早于原结算月份');
      const reason = text(b.reason, 300);
      const routing = effectiveRouting(original.policy, access.firmRouting);
      check(routing?.directorId && routing.exceptionReviewerId && routing.exceptionReviewerId !== userId &&
        !routing.financeIds.includes(routing.exceptionReviewerId) &&
        await tx.user.count({ where: { id: routing.exceptionReviewerId, status: 'ENABLED' } }),
      '请配置独立专项审核人与工资审批主任后再发起调整', 409);
      check(Array.isArray(b.changes) && b.changes.length >= 1 && b.changes.length <= 200, '请录入人员调整明细');
      const amounts = new Map(original.lines.map(line => [line.employeeId, line.amount]));
      for (const previous of original.adjustments.filter(row => row.status === 'RECORDED')) {
        for (const line of adjustmentLines(previous)) {
          amounts.set(line.employeeId, (amounts.get(line.employeeId) ?? new D(0)).add(line.amount));
        }
      }
      const input = b.changes.map(object);
      const people = await tx.employee.findMany({
        where: { id: { in: input.map(line => text(line.employeeId)) },
          OR: [activeEmployee, { id: { in: [...amounts.keys()] } }] }, select: personFields,
      });
      const seen = new Set<string>();
      const changes = input.map(line => {
        const person = people.find(p => p.id === line.employeeId);
        check(person && !seen.has(person.id), '人员无效或重复');
        if (original.teamId && !amounts.has(person.id)) {
          check(false, '团队结算调整仅可选择曾有本案分配记录的成员');
        }
        seen.add(person.id);
        const amount = decimal(line.amount, '调整金额');
        check(!amount.isZero(), '调整金额不能为零');
        const revised = (amounts.get(person.id) ?? new D(0)).add(amount);
        check(revised.gte(0), '调整后个人案件绩效不能为负');
        amounts.set(person.id, revised);
        return { employeeId: person.id, name: person.name, employeeNo: person.employeeNo,
          amount: amount.toFixed(2), reason: text(line.reason, 300) };
      });
      await lockCaseReceiptLedger(tx, [original.caseId]);
      const totals = await readCaseReceiptTotals(tx, [original.caseId]);
      const net = totals.get(original.caseId)?.net ?? new D(0);
      const snapshot = object(original.snapshot);
      const inputs = Object.fromEntries(Object.entries(object(snapshot.inputs ?? {}))
        .map(([key, value]) => [key, decimal(value, key, 4)]));
      const deductions = (snapshot.deductions ?? []) as { amount: string }[];
      const expenses = deductions.reduce((sum, item) => sum.add(item.amount), original.allocatedCost);
      const gross = net.gt(0) ? calculate(text(snapshot.formula, 250), { ...inputs, 基数: net }, false, true) : new D(0);
      const available = D.max(0, D.min(net, gross.sub(expenses)));
      check([...amounts.values()].reduce((sum, value) => sum.add(value), new D(0)).lte(available),
        '调整后累计分配超过当前可分配金额', 409);
      const row = await tx.casePayAdjustment.create({ data: { settlementId, period, reason, changes,
        netAmount: net, createdBy: userId, reviewerId: routing.exceptionReviewerId, directorId: routing.directorId } });
      await payLog(tx, service.actor, settlementId, 'CASE_PAY_ADJUSTMENT_CREATE', row);
      return row.id;
    }
    const row = original.adjustments.find(item => item.id === b.id);
    check(row && row.version === b.version, '调整记录已变更，请刷新', 409);
    const reason = text(b.reason, 300);
    let status: string;
    if (action === 'finance-confirm') {
      check(finance && row.createdBy !== userId && row.reviewerId !== userId && row.status === 'SUBMITTED',
        '需要由另一名获授权财务人员核对', 403);
      await requireCurrentAdjustmentReceipts(tx, [{ ...row, settlement: original }]);
      status = 'REVIEW';
    } else if (action === 'approve') {
      check(row.status === 'REVIEW' && row.reviewerId === userId && row.financeCheckedBy !== userId && row.createdBy !== userId,
        '仅指定专项审核人可审批此调整', 403);
      await requireCurrentAdjustmentReceipts(tx, [{ ...row, settlement: original }]);
      status = 'APPROVED';
    } else if (action === 'return') {
      check((finance && ['SUBMITTED', 'REVIEW', 'APPROVED'].includes(row.status) ||
        row.reviewerId === userId && row.status === 'REVIEW') && !row.payrollId, '当前调整不可退回', 403);
      status = 'RETURNED';
    } else if (action === 'record') {
      check(finance && row.status === 'IN_PAYROLL' && row.payrollId, '当前调整不可登记发放', 403);
      check(row.payrollId === b.payrollId, '工资批次已变更，请刷新后核对', 409);
      check(!await payrollVoidBlocksPayment(tx, row.payrollId), '该工资批次正在作废审核或已作废，不能登记发放', 409);
      await requireCurrentAdjustmentReceipts(tx, [{ ...row, settlement: original }]);
      const batch = await tx.payrollBatch.findUniqueOrThrow({ where: { id: row.payrollId }, include: { workflow: true, instance: true } });
      check((batch.workflow ?? batch.instance)?.status === 'APPROVED', '请先完成工资审批', 409);
      status = 'RECORDED';
    } else check(false, '未知调整操作');
    await tx.casePayAdjustment.update({ where: { id: row.id }, data: { status, version: { increment: 1 },
      ...(action === 'finance-confirm' ? { financeCheckedBy: userId } : {}) } });
    await payLog(tx, service.actor, settlementId, 'CASE_PAY_ADJUSTMENT_' + action.toUpperCase(),
      { id: row.id, reason, status, version: row.version + 1, changes: row.changes }, { status: row.status, version: row.version });
    return row.id;
  });
}
