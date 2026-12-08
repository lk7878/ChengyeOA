import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import test from 'node:test';
import ExcelJS from 'exceljs';
import { createTestPrisma, clearTestApplicationData } from '../helpers/test-database';
import { AuthorizationContextLoader } from '../../app/application/authorization/authorization-context-loader';
import { PERMISSION_CATALOG } from '../../app/domain/authorization/permission-catalog';
import { HrPayrollBonusService } from '../../app/application/performance/hr-payroll-bonus';
import { PayrollService, bindPayroll } from '../../app/application/performance/payroll-service';
import { PayrollVoidService } from '../../app/application/performance/payroll-void';
import { PerformanceService } from '../../app/application/performance/performance-service';
import { SettlementService } from '../../app/application/performance/settlement-service';
import { registerPayrollDisbursement } from '../../app/application/performance/payroll-disbursement';
import { bindEarnings, releaseEarnings } from '../../app/application/performance/settlement-payroll';
import { WorkflowService } from '../../app/application/workflow/workflow-service';
import { WorkflowSchema } from '../../app/domain/workflow/schema';

const db = createTestPrisma();
test.beforeEach(async () => { await clearTestApplicationData(db); });
test.after(async () => { await clearTestApplicationData(db); await db.$disconnect(); });
async function fixture() {
  async function person(no: string, permissions: string[], admin = false) {
    const employee = await db.employee.create({ data: { employeeNo: no, name: no, phone: '0', type: 'PARTNER', entryDate: new Date() } });
    const user = await db.user.create({ data: { username: no, password: 'unused', employeeId: employee.id } });
    const role = await db.role.create({ data: { name: no, code: admin ? 'SYSTEM_SUPER_ADMIN' : no, type: admin ? 'SYSTEM' : 'BUSINESS', permissions: { create: PERMISSION_CATALOG.filter(p => permissions.includes(p.code)).map(p => ({ permissionId: p.id })) } } });
    await db.userRole.create({ data: { userId: user.id, roleId: role.id, validFrom: new Date(0) } });
    const actor = await new AuthorizationContextLoader(db).load(user.id);
    actor.grants = actor.grants.map(g => ({ ...g, scopeIds: ['ALL'] }));
    return actor;
  }
  const admin = await person('admin', PERMISSION_CATALOG.map(p => p.code), true);
  const hr = await person('hr', ['performance.read', 'performance.confirm']);
  const finance = await person('finance', ['payroll.read', 'payroll.create', 'payroll.update', 'approval.apply', 'approval.read']);
  const other = await person('other', ['payroll.read', 'payroll.create', 'payroll.update', 'approval.apply']);
  const reviewer = await person('reviewer', ['approval.read', 'approval.process']);
  const hrService = new HrPayrollBonusService(db, hr), service = new HrPayrollBonusService(db, finance);
  const payroll = new PayrollService(db, { actorUserId: finance.userId }, finance);
  async function award(period = '2026-11', amount = '250.10', employeeId = hr.employeeId!, status = 'CONFIRMED') {
    return db.performance.create({ data: { employeeId, createdBy: hr.userId, period, type: 'MONTHLY', status, bonus: amount, kpiData: '{}' } });
  }
  async function confirm(id: string, payPeriod = '2026-12') {
    return hrService.confirm(id, { version: 1, payPeriod, financeUserId: finance.userId });
  }
  async function batch(no = 'hr', extra = 500, period = '2026-12') {
    const book = new ExcelJS.Workbook(), sheet = book.addWorksheet('工资');
    sheet.addRow(['员工编号', '基本工资', '案件绩效', '其他应发', '应发合计', '扣款合计', '实发工资']);
    sheet.addRow([no, 1500, 800, extra, { formula: 'B2+C2+D2', result: 2000 }, 10, { formula: 'E2-F2', result: 1990 }]);
    const bytes = Buffer.from(await book.xlsx.writeBuffer());
    const file = await db.approvalAttachment.create({ data: { ownerUserId: finance.userId, fileName: '合成工资.xlsx', mimeType: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet', bytes, fileSize: bytes.length, sha256: createHash('sha256').update(bytes).digest('hex') } });
    return payroll.save({ title: '人事奖金测试', period, attachmentId: file.id });
  }
  async function values(id: string) {
    const b = await db.payrollBatch.findUniqueOrThrow({ where: { id }, include: { attachment: true } });
    const book = new ExcelJS.Workbook(); await book.xlsx.load(Uint8Array.from(b.attachment.bytes).buffer);
    const s = book.worksheets[0]; return { batch: b, extra: s.getCell('D2').value, gross: s.getCell('E2').result, net: s.getCell('G2').result };
  }
  const schema: WorkflowSchema = { fields: [], nodes: [
    { id: 's', name: '开始', type: 'START', x: 0, y: 0 },
    { id: 'r', name: '审核', type: 'APPROVAL', x: 100, y: 0, rule: { type: 'USER', ids: [reviewer.userId] }, mode: 'ALL' },
    { id: 'e', name: '结束', type: 'END', x: 200, y: 0 },
  ], edges: [{ id: '1', from: 's', to: 'r' }, { id: '2', from: 'r', to: 'e' }], settings: { allowCorrection: false } };
  async function start(id: string) {
    const definition = await new WorkflowService(db, admin).saveDefinition(undefined, { name: randomUUID(), schema, publish: true });
    return new WorkflowService(db, finance).start({ definitionId: definition.id, title: '测试工资', content: {}, payrollBatchId: id, payrollVersion: (await payroll.get(id)).version }, randomUUID());
  }
  async function approve(id: string) {
    const instance = await start(id);
    await new WorkflowService(db, reviewer).act(instance.id, { action: 'APPROVE', version: instance.version }, randomUUID());
    return instance;
  }
  return { admin, hr, finance, other, reviewer, hrService, service, payroll, award, confirm, batch, values, start, approve };
}

test('HR confirmation scopes, finance recipient, period, employee matching and preserved extra pay; concurrent retry is idempotent', async () => {
  const f = await fixture(); const a = await f.award();
  await assert.rejects(new HrPayrollBonusService(db, f.finance).confirm(a.id, { version: 1, payPeriod: '2026-12', financeUserId: f.finance.userId }));
  await assert.rejects(f.hrService.confirm(a.id, { version: 1, payPeriod: '2026-12', financeUserId: f.hr.userId }), /不具备/);
  await assert.rejects(new HrPayrollBonusService(db, { ...f.hr, grants: [] }).confirm(a.id, { version: 1, payPeriod: '2026-12', financeUserId: f.finance.userId }), /无权/);
  const options = await f.hrService.financeOptions(); assert.ok(options.some(o => o.id === f.finance.userId)); assert.ok(!options.some(o => o.id === f.hr.userId));
  await Promise.all([f.confirm(a.id), f.confirm(a.id)]);
  assert.equal(await db.hrPayrollBonus.count(), 1);
  assert.equal((await new PerformanceService(db, { actorUserId: f.hr.userId }, f.hr).getPerformance(a.id)).payrollBonus?.amount, '250.10');
  const pending = await f.award('2026-10', '100', f.hr.employeeId!, 'PENDING'); await assert.rejects(f.confirm(pending.id), /完成考核/);
  const zero = await f.award('2026-09', '0'); await assert.rejects(f.confirm(zero.id), /大于零/);
  const second = await f.award('2026-08', '0.20'); await f.confirm(second.id);
  const b = await f.batch(); const wrong = await f.batch('hr', 500, '2026-11');
  assert.equal((await f.service.candidates(b.id)).length, 2);
  await assert.rejects(new HrPayrollBonusService(db, f.other).candidates(b.id));
  await assert.rejects(f.service.bind(wrong.id, { version: 1, ids: [a.id] }), /月份/);
  const missing = await f.batch('unknown'); await assert.rejects(f.service.bind(missing.id, { version: 1, ids: [a.id] }), /缺少/);
  assert.equal((await f.payroll.get(missing.id)).version, 1);
  await db.employee.update({ where: { id: f.hr.employeeId! }, data: { employeeNo: 'renamed' } });
  await assert.rejects(f.service.bind(b.id, { version: 1, ids: [a.id] }), /编号已变更/);
  await db.employee.update({ where: { id: f.hr.employeeId! }, data: { employeeNo: 'hr' } });
  const source = await db.approvalAttachment.findUniqueOrThrow({ where: { id: b.attachmentId } });
  await Promise.all([1, 2].map(() => f.service.bind(b.id, { version: 1, ids: [a.id, second.id] })));
  const v = await f.values(b.id); assert.equal(v.extra, 750.3); assert.equal(v.gross, 3050.3); assert.equal(v.net, 3040.3);
  assert.deepEqual((await db.approvalAttachment.findUniqueOrThrow({ where: { id: source.id } })).bytes, source.bytes);
  assert.equal(await db.operationLog.count({ where: { action: 'HR_BONUS_PAYROLL' } }), 1);
  await assert.rejects(f.service.bind(b.id, { version: 2, ids: [a.id] }), /已导入/);
  const another = await f.batch(); await assert.rejects(f.service.bind(another.id, { version: 1, ids: [a.id] }), /重复/);
  const settlement = new SettlementService(db, f.finance);
  await assert.rejects(bindEarnings(settlement, b.id, { version: 2, ids: ['unimportant'] }), /先撤销人事/);
  await assert.rejects(releaseEarnings(settlement, b.id, { version: 2 }), /先撤销人事/);
  await assert.rejects(f.payroll.remove(b.id, { version: 2 }), { code: 'PAYROLL_DRAFT_LOCKED' });
  await f.service.release(b.id, { version: 2 });
  assert.equal((await f.payroll.get(b.id)).attachmentId, source.id);
  assert.equal((await f.service.candidates(b.id)).length, 2);
  await f.service.bind(b.id, { version: 3, ids: [a.id] }); assert.equal((await f.values(b.id)).extra, 750.1);
});

test('competing payroll batches cannot consume the same award and failed workbooks roll back', async () => {
  const f = await fixture(), a = await f.award(); await f.confirm(a.id);
  const b = await f.batch(), c = await f.batch();
  const races = await Promise.allSettled([b, c].map(r => f.service.bind(r.id, { version: 1, ids: [a.id] })));
  assert.equal(races.filter(r => r.status === 'fulfilled').length, 1);
  assert.equal(await db.payrollHrBonusImport.count(), 1);
  const linked = await db.hrPayrollBonus.findUniqueOrThrow({ where: { performanceId: a.id } });
  await f.service.release(linked.payrollId!, { version: 2 });
  const invalid = await f.batch('hr', 0.001);
  await assert.rejects(f.service.bind(invalid.id, { version: 1, ids: [a.id] }), /精度/);
  assert.equal((await f.payroll.get(invalid.id)).version, 1);
  assert.equal((await db.hrPayrollBonus.findUniqueOrThrow({ where: { performanceId: a.id } })).status, 'CONFIRMED');
});

test('HR-only payroll validates persisted totals, freezes approvals, voids to original workbook, and registers paid exactly once', async () => {
  const f = await fixture(), a = await f.award(); await f.confirm(a.id);
  const b = await f.batch(); await f.service.bind(b.id, { version: 1, ids: [a.id] });
  const initial = await f.values(b.id);
  const book = new ExcelJS.Workbook(); await book.xlsx.load(Uint8Array.from(initial.batch.attachment.bytes).buffer);
  book.worksheets[0].getCell('G2').value = 999; const stale = Buffer.from(await book.xlsx.writeBuffer());
  await db.approvalAttachment.update({ where: { id: initial.batch.attachmentId }, data: { bytes: stale, sha256: createHash('sha256').update(stale).digest('hex') } });
  await assert.rejects(f.start(b.id), /G2/);
  await assert.rejects(db.$transaction(tx => bindPayroll(tx, b.id, 2, 'unused', [initial.batch.attachmentId], { actorUserId: f.finance.userId }, '2026-12')), /G2/);
  await db.approvalAttachment.update({ where: { id: initial.batch.attachmentId }, data: { bytes: initial.batch.attachment.bytes, sha256: initial.batch.attachment.sha256 } });
  await f.approve(b.id); await assert.rejects(f.service.release(b.id, { version: (await f.payroll.get(b.id)).version }), /审批中或已通过/);
  const voider = new PayrollVoidService(db, f.finance), reviewer = new PayrollVoidService(db, f.reviewer);
  const request = await voider.submit(b.id, { version: (await f.payroll.get(b.id)).version, reason: '合成测试更正', confirmedUnpaid: true });
  const result = await reviewer.decide(request.id, { version: 1, action: 'approve', confirmedUnpaid: true });
  assert.ok(result.replacementId);
  const replacement = await f.values(result.replacementId!); assert.equal(replacement.extra, 500);
  assert.equal((await f.payroll.get(b.id)).attachmentId, initial.batch.attachmentId);
  assert.equal((await db.hrPayrollBonus.findUniqueOrThrow({ where: { performanceId: a.id } })).status, 'CONFIRMED');
  await f.service.bind(result.replacementId!, { version: 1, ids: [a.id] }); await f.approve(result.replacementId!);
  const proof = Buffer.from('%PDF-1.4 synthetic'); const file = await db.approvalAttachment.create({ data: { ownerUserId: f.finance.userId, fileName: '合成回单.pdf', mimeType: 'application/pdf', bytes: proof, fileSize: proof.length, sha256: createHash('sha256').update(proof).digest('hex') } });
  const input = { version: (await f.payroll.get(result.replacementId!)).version, paidOn: '2020-12-01', attachmentId: file.id, confirmedPaid: true };
  await Promise.all([1, 2].map(() => registerPayrollDisbursement(new SettlementService(db, f.finance), result.replacementId!, input)));
  assert.equal((await db.hrPayrollBonus.findUniqueOrThrow({ where: { performanceId: a.id } })).status, 'PAID');
  const paid = await f.payroll.get(result.replacementId!); assert.equal(paid.paymentSummary.bonusesPaid, 1); assert.equal(paid.canRequestVoid, false);
  await assert.rejects(f.service.release(result.replacementId!, { version: paid.version }), /审批中或已通过/);
  const fresh = await f.batch(); await assert.rejects(f.service.bind(fresh.id, { version: 1, ids: [a.id] }), /重复/);
});

test('rejected payroll release preserves submitted attachment and permits reimport into a new draft', async () => {
  const f = await fixture(), a = await f.award(); await f.confirm(a.id);
  const b = await f.batch(); await f.service.bind(b.id, { version: 1, ids: [a.id] });
  const before = await f.payroll.get(b.id), instance = await f.start(b.id);
  await new WorkflowService(db, f.reviewer).act(instance.id, { action: 'REJECT', version: instance.version, remark: '合成退回' }, randomUUID());
  const current = await f.payroll.get(b.id); await f.service.release(b.id, { version: current.version });
  assert.equal((await f.payroll.get(b.id)).attachmentId, before.attachmentId);
  assert.ok((await db.payrollHrBonusImport.findUniqueOrThrow({ where: { batchId: b.id } })).releasedAt);
  const fresh = await f.batch(); await f.service.bind(fresh.id, { version: 1, ids: [a.id] }); assert.equal((await f.values(fresh.id)).gross, 3050.1);
});
