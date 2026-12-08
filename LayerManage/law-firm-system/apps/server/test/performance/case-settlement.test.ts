import { HrPayrollBonusService } from '../../app/application/performance/hr-payroll-bonus';
import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import test from 'node:test';
import ExcelJS from 'exceljs';
import { createTestPrisma, clearTestApplicationData } from '../helpers/test-database';
import { AuthorizationContextLoader } from '../../app/application/authorization/authorization-context-loader';
import { PERMISSION_CATALOG } from '../../app/domain/authorization/permission-catalog';
import { changeContractReadGrant } from '../../scripts/system/contract-read-grant';
import { defaultRule } from '../../app/application/collaboration/worksheet-roles';
import { adjustCasePay } from '../../app/application/performance/settlement-adjustment';
import { SettlementService } from '../../app/application/performance/settlement-service';
import { calculate, D } from '../../app/application/performance/settlement-calculation';
import {
  bindEarnings,
  markPaid,
  releaseEarnings,
} from '../../app/application/performance/settlement-payroll';
import { PayrollVoidService } from '../../app/application/performance/payroll-void';
import { registerPayrollDisbursement } from '../../app/application/performance/payroll-disbursement';
import { ApprovalAttachmentService } from '../../app/application/approval/approval-attachment-service';
import { bindPayroll, PayrollService } from '../../app/application/performance/payroll-service';
import { WorkflowService } from '../../app/application/workflow/workflow-service';
import { PerformanceService } from '../../app/application/performance/performance-service';
import { WorkflowSchema } from '../../app/domain/workflow/schema';

test('decimal formulas, precedence and invalid input', () => {
  assert.equal(calculate('-(0.10 - 金额) * 3 / 2 + 0.01', { 金额: new D('1.10') }).toFixed(2), '1.51');
  for (const invalid of ['基数/0', '基数+', '(基数', '基数()', 'process.exit()', '1 2'])
    assert.throws(() => calculate(invalid, { 基数: new D(10) }));
});

test('team and personal case selection, unique master, allocation, sharing and approved payroll', async () => {
  const db = createTestPrisma();
  try {
    await clearTestApplicationData(db);
    const org = await db.organization.create({
      data: { id: 'HQ', code: 'HQ', name: '测试组织', path: '/HQ', type: 'FIRM' },
    });
    async function person(no: string, perms: string[], admin = false, type = 'PARTNER') {
      const emp = await db.employee.create({
        data: { employeeNo: no, name: no, phone: '0', entryDate: new Date(), type },
      });
      const u = await db.user.create({ data: { username: no, password: 'unused', employeeId: emp.id } });
      const role = await db.role.create({
        data: {
          name: no,
          code: admin ? 'SYSTEM_SUPER_ADMIN' : no,
          type: admin ? 'SYSTEM' : 'BUSINESS',
          permissions: {
            create: PERMISSION_CATALOG.filter((p) => perms.includes(p.code)).map((p) => ({
              permissionId: p.id,
            })),
          },
        },
      });
      await db.userRole.create({ data: { userId: u.id, roleId: role.id, validFrom: new Date(0) } });
      const ctx = await new AuthorizationContextLoader(db).load(u.id);
      ctx.grants = ctx.grants.map((g) => ({ ...g, scopeIds: ['ALL'] }));
      return new SettlementService(db, ctx);
    }
    const admin = await person(
      'admin',
      PERMISSION_CATALOG.map((p) => p.code),
      true,
    );
    const a = await person('A', ['case.read', 'contract.read']),
      b = await person('B', ['case.read']),
      member = await person('M', ['performance.read']);
    const reviewer = await person('主任', ['approval.read', 'approval.process', 'performance.read']);
    const f = await person('财务', [
      'case.read',
      'payroll.read',
      'payroll.create',
      'payroll.update',
      'approval.read',
      'approval.apply',
      'approval.process',
    ]);
    async function team(code: string, lead: SettlementService) {
      const t = await db.professionalTeam.create({
        data: { name: code, code, categoryCode: 'LAW', homeOrganizationId: org.id },
      });
      await db.professionalTeamMember.create({
        data: {
          professionalTeamId: t.id,
          employeeId: lead.actor.employeeId!,
          memberRole: 'LEAD',
          startedAt: new Date(0),
        },
      });
      return t.id;
    }
    const ta = await team('律师一组', a),
      tb = await team('律师二组', b);
    await db.professionalTeamMember.create({
      data: {
        professionalTeamId: ta,
        employeeId: member.actor.employeeId!,
        memberRole: 'LAWYER',
        startedAt: new Date(0),
      },
    });
    const period = '2026-11';
    const policy = {
      version: 0,
      basis: 'received',
      formula: '(基数 - 成本) * 比例 / 100',
      fields: ['成本', '比例', '提成比例'],
      directorId: reviewer.actor.userId,
      financeIds: [f.actor.userId],
    };
    await assert.rejects(a.policy({ ...policy, teamId: ta }), /超级管理员/);
    await assert.rejects(admin.policy({ ...policy, teamId: ta, basis: 'amount' }), /统一按累计净到账/);
    const personalRule = {
      employeeId: a.actor.employeeId!,
      rate: '60',
      formula: '可分配金额 * 个人提成比例 / 100 + (基数 - 成本) * 比例 / 1000',
    };
    await assert.rejects(admin.policy({ ...policy, teamId: tb, memberRules: [personalRule] }), /在职成员/);
    await assert.rejects(admin.policy({ ...policy, teamId: ta, memberRules: [personalRule, personalRule] }), /一条个人规则/);
    await assert.rejects(admin.policy({ ...policy, teamId: ta, memberRules: [{ ...personalRule, formula: '基本工资 + 1' }] }), /无效/);
    await admin.policy({ ...policy, teamId: ta, memberRules: [personalRule] });
    await admin.policy({ ...policy, teamId: tb });
    const customer = await db.customer.create({
      data: { customerNo: 'C', name: '验收', phone: '0', phoneHash: '0', createdBy: a.actor.userId },
    });
    const contract = await db.contract.create({
      data: {
        contractNo: 'HT-001',
        contractType: 'FORMAL',
        title: '合同',
        customerId: customer.id,
        amount: 20000,
        receivedAmount: 16000,
        professionalTeamId: ta,
        createdBy: a.actor.userId,
      },
    });
    const payment = await db.payment.create({ data: {
      paymentNo: randomUUID(), contractId: contract.id, customerId: customer.id, createdBy: a.actor.userId,
      amount: 19000, status: 'CONFIRMED',
    } });
    const originalRefund = await db.refundRequest.create({ data: {
      requestNo: randomUUID(), type: 'REFUND', contractId: contract.id, customerId: customer.id,
      createdBy: f.actor.userId, reason: '合成退费', amount: 3000, actualAmount: 3000, status: 'EXECUTED',
      paymentId: payment.id, allocations: { create: { paymentId: payment.id, amount: 3000 } },
    } });
    const c = await db.case.create({
      data: {
        caseNo: 'CY-001',
        title: '验收案件',
        caseType: '民事',
        contractId: contract.id,
        lawyerId: a.actor.employeeId,
        intakeData: { handlingLawyer: member.actor.employeeId },
        customerId: customer.id,
      },
    });
    const [linkedSource] = await a.sources('', c.id, db, ta);
    assert.equal(linkedSource.lawyer?.id, member.actor.employeeId);
    assert.deepEqual([linkedSource.grossReceived, linkedSource.refunded, linkedSource.received], ['19000.00', '3000.00', '16000.00']);
    async function matter(primary: SettlementService, handling?: SettlementService, received = 16000) {
      const item = await db.case.create({data: {
        caseNo: randomUUID(), title:'测试案件', caseType:'民事', customerId: customer.id, fee:20000,
        lawyerId:primary.actor.employeeId, intakeData: {handlingLawyer:handling?.actor.employeeId ?? null},
      }});
      const registration = await db.caseRegistration.create({ data: {
        caseId: item.id, tableId: randomUUID(), caseVersion: 1, recordVersion: 1, submittedBy: primary.actor.userId,
        reviewerId: reviewer.actor.userId, status: 'APPROVED', contractRequired: false,
      } });
      const task = await db.caseFinanceTask.create({ data: {
        caseId: item.id, registrationId: registration.id, caseNo: item.caseNo, customerName: customer.name,
        customerId: customer.id, createdBy: primary.actor.userId, amount: 20000, snapshot: {},
      } });
      await db.payment.create({ data: {
        paymentNo: randomUUID(), financeTaskId: task.id, caseId: item.id, customerId: customer.id,
        amount: received, status: 'CONFIRMED', createdBy: primary.actor.userId,
      } });
      return item;
    }
    const body = {
      teamId: ta,
      caseId: c.id,
      policyVersion: 1,
      period,
      basisAmount: 16000,
      inputs: { 成本: 1000, 比例: 80 },
      lines: [
        { employeeId: a.actor.employeeId, rate: 70, adjustment: 0, reason: '' },
        { employeeId: member.actor.employeeId, rate: 30, adjustment: 0, reason: '' },
      ],
    };
    // A worksheet-only SELF grant follows the lead lawyer even when another user filed the case.
    const workspace = await db.collabWorkspace.create({ data: {
      organizationId: org.id, ownerId: admin.actor.userId, name: '案件总表工作区',
    } });
    const base = await db.collabBase.create({ data: { workspaceId: workspace.id, name: '案件总表' } });
    const role = await db.role.findUniqueOrThrow({ where: { code: 'A' } });
    const table = await db.collabTable.create({ data: {
      baseId: base.id, name: '案件管理表', source: 'CASES', createdBy: admin.actor.userId,
      rolePolicy: { create: { rules: { [role.id]: { ...defaultRule('READER'),
        business: { permissions: ['case.read'], scopeIds: ['worksheet:self'] } } } } },
    } });
    await db.case.update({ where: { id: c.id }, data: { branchId: org.id } });
    const assigned = await matter(a);
    await db.case.update({ where: { id: assigned.id }, data: { branchId: org.id, createdBy: admin.actor.userId } });
    const worksheetUser = new SettlementService(db, {
      ...a.actor, activeRoleIds: [role.id], permissionCodes: ['case.read'],
      grants: a.actor.grants.filter(g => g.permissionCode === 'case.read').map(g => ({ ...g, scopeIds: [] })),
    });
    assert.equal((await worksheetUser.sources('', assigned.id, db, ta))[0]?.id, assigned.id);
    assert.deepEqual(await worksheetUser.sourceOptions(c.caseNo, ta), [
      { id: c.id, caseNo: c.caseNo, unavailableReason: '缺少关联合同读取权限，暂不能结算' },
    ]);
    assert.deepEqual(await worksheetUser.sourceOptions(contract.contractNo, ta), []);
    await assert.rejects(worksheetUser.save(body), /不可访问/);
    const freshTeamLead = async () => new SettlementService(db, await new AuthorizationContextLoader(db).load(a.actor.userId));
    await changeContractReadGrant(db, 'grant', 'A', contract.contractNo, c.caseNo);
    const [allowed] = await (await freshTeamLead()).sourceOptions(c.caseNo, ta);
    assert.ok(allowed && 'contractId' in allowed && allowed.contractId === contract.id);
    assert.equal((await (await freshTeamLead()).sources('', c.id, db, ta))[0]?.id, c.id);
    await changeContractReadGrant(db, 'revoke', 'A', contract.contractNo);
    assert.deepEqual(await (await freshTeamLead()).sources('', c.id, db, ta), []);
    await db.collabTable.update({ where: { id: table.id }, data: { archived: true } });
    assert.deepEqual(await worksheetUser.sourceOptions(assigned.caseNo, ta), []);
    await assert.rejects(b.save(body), /负责人/);
    await assert.rejects(a.save({ ...body, basisAmount: 20000 }), /不能超过累计净到账/);
    await assert.rejects(a.save({ ...body, basisAmount: 15000 }), /须等于/);
    const id = await a.save(body);
    const initial = (await a.view(period)).rows[0];
    assert.deepEqual(initial.snapshot['customMemberIds'], [personalRule.employeeId]);
    assert.equal(initial.lines.find((line) => line.employeeId === personalRule.employeeId)?.rate.toString(), '60');
    const succeed = async (s: SettlementService, action: string, extra = {}) =>
      s.action(id, {
        action,
        version: (await db.caseSettlement.findUniqueOrThrow({ where: { id } })).version,
        ...extra,
      });
    assert.equal((await a.view(period)).rows[0].snapshot['source'].contractNo, 'HT-001');
    assert.deepEqual((await b.view(period)).rows, []);
    assert.deepEqual((await f.view(period)).rows, []);
    await succeed(a, 'share', { username: 'B', expiresAt: '2099-01-01' });
    assert.deepEqual((await b.view(period)).sharedLines, []);
    await assert.rejects(succeed(b, 'submit'), /记录不可访问/);
    await db.casePayShare.update({ where: { settlementId_userId: { settlementId: id, userId: b.actor.userId } },
      data: { expiresAt: new Date(0) } });
    assert.equal((await a.shares(id)).shares[0].status, 'EXPIRED');
    await succeed(a, 'unshare', { username: 'B' });
    assert.deepEqual((await a.recipients(id, 'B')).map((u) => u.id), [b.actor.userId]);
    await assert.rejects(b.recipients(id, 'A'), /无权/);
    await succeed(a, 'share', { userId: member.actor.userId, expiresAt: '2099-01-01' });
    const readerView = await member.view(period);
    assert.deepEqual(readerView.rows, []);
    assert.deepEqual(readerView.sharedLines, [{
      settlementId: id, employeeId: member.actor.employeeId, name: 'M', employeeNo: 'M', amount: '3600.00',
      rate: '30', adjustment: '0.00', reason: '', teamId: ta, caseNo: c.caseNo, status: 'DRAFT',
    }]);
    await assert.rejects(member.shares(id), /无权管理/);
    await assert.rejects(succeed(member, 'unshare', { userId: member.actor.userId }), /记录不可访问/);
    const sharing = await a.shares(id);
    assert.equal(sharing.canShareEdits, true);
    assert.deepEqual(sharing.shares, [{
      userId: member.actor.userId, username: 'M', name: 'M', expiresAt: new Date('2099-01-01'), canEdit: false, status: 'ACTIVE',
    }]);
    assert.deepEqual((await a.view(period)).policies.find((p) => p.teamId === ta)?.teamInputFields, ['成本', '比例']);
    const over = { ...body, period: '2026-09', caseId: (await matter(a)).id,
      lines: [{ ...body.lines[1], rate: 100, adjustment: 1, reason: '调整' }] };
    assert.equal((await a.save(over, true)).remainingAmount, '-1.00');
    await assert.rejects(a.save(over), /超过可分配金额/);
    assert.equal(await db.caseSettlement.count({ where: { caseId: over.caseId } }), 0);
    for (const existingLead of [false, true]) {
      const lines = existingLead ? [{ ...body.lines[0], adjustment: 10, reason: '奖金' }] : [body.lines[1]];
      const scratch = await a.save({ ...body, period: '2026-10', caseId:(await matter(a)).id, lines });
      const before = await db.casePayLine.findMany({ where: { settlementId: scratch } });
      const gap = existingLead ? '3590.00' : '8400.00';
      const submit = { action: 'submit', version: 1, leaderId: a.actor.employeeId, remainder: gap };
      await assert.rejects(a.action(scratch, { ...submit, remainder: '1.00' }), /核对差额/);
      await assert.rejects(a.action(scratch, { ...submit, leaderId: member.actor.employeeId }), /负责人/);
      await a.action(scratch, submit);
      const billed = await db.casePayLine.findMany({ where: { settlementId: scratch } });
      assert.equal(billed.reduce((sum, line) => sum.add(line.amount), new D(0)).toFixed(2), '12000.00');
      const leader = billed.find((line) => line.employeeId === a.actor.employeeId)!;
      assert.equal(leader.rate.toString(), existingLead ? '60' : '0');
      assert.equal(leader.adjustment.toString(), existingLead ? '3600' : '8400');
      await f.action(scratch, { action: 'return', version: 2, reason: '复核' });
      assert.deepEqual(await db.casePayLine.findMany({ where: { settlementId: scratch } }), before);
      await assert.rejects(a.action(scratch, { action: 'delete', version: 3 }), /已提交过/);
    }
    await succeed(a, 'submit');
    assert.equal((await member.view(period)).sharedLines[0]?.status, 'SUBMITTED');
    await a.action(id, { action: 'unshare', userId: member.actor.userId, version: (await a.shares(id)).version });
    assert.deepEqual((await member.view(period)).sharedLines, []);
    assert.deepEqual((await a.shares(id)).shares, []);
    const revoked = await db.operationLog.findFirstOrThrow({ where: {
      targetId: id, action: 'CASE_PAY_UNSHARE', userId: a.actor.userId,
      newValues: { contains: member.actor.userId },
    } });
    assert.equal(JSON.parse(revoked.newValues!).recipientId, member.actor.userId);
    assert.deepEqual(
      (await f.view(period)).rows[0].lines.map((l) => l.amount.toString()),
      ['8400', '3600'],
    );
    await assert.rejects(succeed(a, 'confirm'), /财务/);
    await db.refundAllocation.updateMany({ where: { refundId: originalRefund.id }, data: { amount: 5000 } });
    await assert.rejects(succeed(f, 'confirm'), /净到账已变化/);
    assert.equal((await f.view(period)).rows[0].needsReceiptRecheck, true);
    await db.refundAllocation.updateMany({ where: { refundId: originalRefund.id }, data: { amount: 3000 } });
    await succeed(f, 'confirm');
    await assert.rejects(a.save({ ...body, period: '2026-12' }), /已有结算主单/);
    const otherCase = await matter(b, undefined, 1000);
    const idB = await b.save({
      ...body,
      teamId: tb,
      caseId: otherCase.id,
      basisAmount: 1000,
      inputs: { 成本: 0, 比例: 100 },
      lines: [{ employeeId: b.actor.employeeId, rate: 100, adjustment: 0, reason: '' }],
    });
    await b.action(idB, { action: 'submit', version: 1 });
    await f.action(idB, { action: 'confirm', version: 2 });
    assert.equal((await f.view(period)).rows.length, 2);
    assert.deepEqual(
      (await a.view(period)).rows.map((r) => r.id),
      [id],
    );
    assert.deepEqual(
      (await b.view(period)).rows.map((r) => r.id),
      [idB],
    );
    const rec = await db.performance.create({
      data: { employeeId: a.actor.employeeId!, type: 'QUARTERLY', period: '2026-12', kpiData: '{}' },
    });
    const metrics = await new PerformanceService(
      db,
      { actorUserId: admin.actor.userId },
      admin.actor,
    ).getBusinessMetrics(rec.id);
    assert.equal(metrics.caseEarnings, '8400.00');
    const book = new ExcelJS.Workbook(),
      sheet = book.addWorksheet('工资');
    sheet.addRows([
      ['员工编号', '基本工资', '案件绩效', '其他应发', '应发合计', '扣款合计', '实发工资'],
      ['M', 5000, null],
      ['A', 3000, null],
      ['B', 2000, null],
    ]);
    for (let row = 2; row <= 4; row++) {
      const base = Number(sheet.getCell(`B${row}`).value);
      sheet.getCell(`E${row}`).value = { formula: `IF(A${row}="","",ROUND(SUM(B${row}:D${row}),2))`, result: base };
      sheet.getCell(`F${row}`).value = row === 2 ? 10 : 0;
      sheet.getCell(`G${row}`).value = { formula: `IF(A${row}="","",ROUND(E${row}-F${row},2))`, result: base - (row === 2 ? 10 : 0) };
    }
    const bytes = Buffer.from(await book.xlsx.writeBuffer());
    const file = await db.approvalAttachment.create({
      data: {
        ownerUserId: f.actor.userId,
        fileName: '工资.xlsx',
        mimeType: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
        bytes,
        fileSize: bytes.length,
        sha256: createHash('sha256').update(bytes).digest('hex'),
      },
    });
    const payroll = new PayrollService(db, { actorUserId: f.actor.userId }, f.actor);
    const batch = await payroll.save({ period, title: '工资验收', attachmentId: file.id });
    assert.equal((await f.view(period)).canImportPayroll, true);
    const unassigned = new SettlementService(db, {
      ...b.actor, permissionCodes: [...b.actor.permissionCodes, 'payroll.read', 'payroll.update', 'approval.apply'],
    });
    assert.equal((await unassigned.view(period)).canImportPayroll, false);
    await assert.rejects(bindEarnings(unassigned, batch.id, { ids: [id, idB], version: 1 }));
    await db.refundAllocation.updateMany({ where: { refundId: originalRefund.id }, data: { amount: 5000 } });
    await assert.rejects(bindEarnings(f, batch.id, { ids: [id, idB], version: 1 }), /净到账已变化/);
    await db.refundAllocation.updateMany({ where: { refundId: originalRefund.id }, data: { amount: 3000 } });
    // A formula failure must roll back the file revision, batch and all settlement links.
    const badBook = new ExcelJS.Workbook();
    await badBook.xlsx.load(Uint8Array.from(bytes).buffer);
    badBook.worksheets[0].getCell('E4').value = { formula: 'B4+D4', result: 2000 };
    const invalidBytes = Buffer.from(await badBook.xlsx.writeBuffer());
    await db.approvalAttachment.update({ where: { id: file.id }, data: { bytes: invalidBytes } });
    const attachmentCount = await db.approvalAttachment.count();
    await assert.rejects(bindEarnings(f, batch.id, { ids: [id, idB], version: 1 }), /E4.*无法安全重算/);
    assert.equal(await db.approvalAttachment.count(), attachmentCount);
    assert.equal((await payroll.get(batch.id)).version, 1);
    assert.equal((await payroll.get(batch.id)).attachmentId, file.id);
    assert.equal(await db.caseSettlement.count({ where: { payrollId: batch.id } }), 0);
    assert.equal(await db.operationLog.count({ where: { action: 'CASE_PAY_PAYROLL' } }), 0);
    await db.approvalAttachment.update({ where: { id: file.id }, data: { bytes } });
    await Promise.all([1, 2].map(() => bindEarnings(f, batch.id, { ids: [id, idB], version: 1 })));
    assert.equal(await db.operationLog.count({ where: { action: 'CASE_PAY_PAYROLL' } }), 1);
    assert.equal((await payroll.get(batch.id)).draftEditable, false);
    await assert.rejects(payroll.changePeriod(batch.id, { period: '2026-12', version: 2 }), { code: 'PAYROLL_DRAFT_LOCKED' });
    await assert.rejects(payroll.remove(batch.id, { version: 2 }), { code: 'PAYROLL_DRAFT_LOCKED' });
    await releaseEarnings(f, batch.id, { version: 2 });
    assert.equal((await payroll.get(batch.id)).draftEditable, false);
    await assert.rejects(payroll.remove(batch.id, { version: 3 }), { code: 'PAYROLL_DRAFT_LOCKED' });
    assert.equal((await payroll.get(batch.id)).attachmentId, file.id);
    assert.equal((await f.view(period)).rows[0].status, 'CONFIRMED');
    await bindEarnings(f, batch.id, { version: 3, ids: [id, idB] });
    let merged = await db.payrollBatch.findUniqueOrThrow({
      where: { id: batch.id },
      include: { attachment: true },
    });
    await book.xlsx.load(Uint8Array.from(merged.attachment.bytes).buffer);
    assert.deepEqual(book.worksheets[0].getRow(2).values.slice(1, 4), ['M', 5000, 3600]);
    assert.deepEqual(book.worksheets[0].getRow(3).values.slice(1, 4), ['A', 3000, 8400]);
    assert.deepEqual(book.worksheets[0].getRow(4).values.slice(1, 4), ['B', 2000, 1000]);
    assert.deepEqual([2, 3, 4].map(r => book.worksheets[0].getCell(`E${r}`).result), [8600, 11400, 3000]);
    assert.deepEqual([2, 3, 4].map(r => book.worksheets[0].getCell(`G${r}`).result), [8590, 11400, 3000]);
    assert.equal(merged.attachment.sourceId, file.id);
    assert.deepEqual((await db.approvalAttachment.findUniqueOrThrow({ where: { id: file.id } })).bytes, bytes);
    await assert.rejects(
      payroll.save({ period, title: '修改', attachmentId: file.id, version: merged.version }, batch.id),
    );
    const hrAward = await db.performance.create({ data: { employeeId: a.actor.employeeId!, period, type: 'MONTHLY', status: 'CONFIRMED', kpiData: '{}', bonus: '123.45' } });
    await new HrPayrollBonusService(db, admin.actor).confirm(hrAward.id, { version: 1, payPeriod: period, financeUserId: f.actor.userId });
    const hrPayroll = new HrPayrollBonusService(db, f.actor);
    await hrPayroll.bind(batch.id, { version: merged.version, ids: [hrAward.id] });
    await assert.rejects(releaseEarnings(f, batch.id, { version: merged.version + 1 }), /先撤销人事/);
    merged = await db.payrollBatch.findUniqueOrThrow({ where: { id: batch.id }, include: { attachment: true } });
    const hrBook = new ExcelJS.Workbook(); await hrBook.xlsx.load(Uint8Array.from(merged.attachment.bytes).buffer);
    assert.equal(hrBook.worksheets[0].getCell('D3').value, 123.45);
    assert.equal(hrBook.worksheets[0].getCell('E3').result, 11523.45);
    assert.equal(hrBook.worksheets[0].getCell('G3').result, 11523.45);
    async function recordPayment(settlementId: string, payrollId: string) {
      const row = await db.caseSettlement.findUniqueOrThrow({ where: { id: settlementId } });
      return markPaid(f, settlementId, { payrollId, version: row.version });
    }
    await assert.rejects(recordPayment(id, batch.id), /审批/);
    const schema: WorkflowSchema = {
      fields: [{ key: 'title', label: '标题', type: 'text' }],
      nodes: [
        { id: 's', name: '开始', type: 'START', x: 0, y: 0 },
        {
          id: 'r',
          name: '主任审核',
          type: 'APPROVAL',
          x: 100,
          y: 0,
          rule: { type: 'USER', ids: [reviewer.actor.userId] },
          mode: 'ALL',
        },
        { id: 'e', name: '结束', type: 'END', x: 200, y: 0 },
      ],
      edges: [
        { id: '1', from: 's', to: 'r' },
        { id: '2', from: 'r', to: 'e' },
      ],
      settings: { allowCorrection: false },
    };
    const definition = await new WorkflowService(db, admin.actor).saveDefinition(undefined, {
      name: '主任工资审批',
      schema,
      publish: true,
    });
    // Submission must not freeze stale cached salary values into approval snapshots.
    const staleBook = new ExcelJS.Workbook();
    await staleBook.xlsx.load(Uint8Array.from(merged.attachment.bytes).buffer);
    staleBook.worksheets[0].getCell('G2').value = { formula: 'E2-F2', result: 4990 };
    const staleBytes = Buffer.from(await staleBook.xlsx.writeBuffer());
    await db.approvalAttachment.update({ where: { id: merged.attachmentId }, data: {
      bytes: staleBytes, sha256: createHash('sha256').update(staleBytes).digest('hex'),
    } });
    await assert.rejects(db.$transaction(tx => bindPayroll(tx, batch.id, merged.version,
      'not-created', [merged.attachmentId], { actorUserId: f.actor.userId }, period)), /G2.*8590.00/);
    const workflowCount = await db.workflowInstance.count();
    await assert.rejects(new WorkflowService(db, f.actor).start({
      definitionId: definition.id, title: '拒绝过期金额', content: { title: '工资' },
      payrollBatchId: batch.id, payrollVersion: merged.version,
    }, randomUUID()), /G2.*8590.00/);
    assert.equal(await db.workflowInstance.count(), workflowCount);
    assert.equal((await payroll.get(batch.id)).version, merged.version);
    await db.approvalAttachment.update({ where: { id: merged.attachmentId }, data: {
      bytes: merged.attachment.bytes, sha256: merged.attachment.sha256,
    } });
    const instance = await new WorkflowService(db, f.actor).start(
      {
        definitionId: definition.id,
        title: '工资',
        content: { title: '工资' },
        payrollBatchId: batch.id,
        payrollVersion: merged.version,
      },
      randomUUID(),
    );
    await new WorkflowService(db, reviewer.actor).act(
      instance.id,
      { action: 'APPROVE', version: instance.version },
      randomUUID(),
    );
    const financeVoid = new PayrollVoidService(db, f.actor);
    const reviewerVoid = new PayrollVoidService(db, reviewer.actor);
    async function submitVoid(payrollId: string) {
      const current = await payroll.get(payrollId);
      return financeVoid.submit(payrollId, { version: current.version, reason: '测试整批更正', confirmedUnpaid: true });
    }
    const initialApproved = await payroll.get(batch.id);
    await assert.rejects(financeVoid.submit(batch.id, {
      version: initialApproved.version, reason: '缺少确认', confirmedUnpaid: false,
    }), /未发放/);
    await assert.rejects(new PayrollVoidService(db, admin.actor).submit(batch.id, {
      version: initialApproved.version, reason: '越权申请', confirmedUnpaid: true,
    }), /不可访问/);
    const withdrawn = await submitVoid(batch.id);
    assert.equal((await f.view(period)).batches.find(row => row.id === batch.id)?.status, 'VOID_PENDING');
    await assert.rejects(recordPayment(id, batch.id), /作废审核/);
    await assert.rejects(financeVoid.decide(withdrawn.id, { action: 'approve', version: 1, confirmedUnpaid: true }), /不可访问/);
    await financeVoid.decide(withdrawn.id, { action: 'withdraw', version: 1 });
    assert.equal((await f.view(period)).batches.find(row => row.id === batch.id)?.status, 'APPROVED');
    const rejected = await submitVoid(batch.id);
    await reviewerVoid.decide(rejected.id, { action: 'reject', version: 1, reason: '测试退回' });
    const requested = await submitVoid(batch.id);
    assert.deepEqual((await reviewerVoid.assigned()).map(item => item.id), [requested.id]);
    assert.equal((await new WorkflowService(db, reviewer.actor).detail(instance.id)).payrollVoidStatus, 'PENDING');
    const reviewerGrant = await db.rolePermission.findFirstOrThrow({ where: {
      permission: { code: 'approval.process' },
      role: { userRoles: { some: { userId: reviewer.actor.userId } } },
    } });
    await db.rolePermission.delete({ where: { id: reviewerGrant.id } });
    await assert.rejects(reviewerVoid.decide(requested.id, { action: 'approve', version: 1, confirmedUnpaid: true }),
      { code: 'PERMISSION_DENIED' });
    await db.rolePermission.create({ data: reviewerGrant });
    await assert.rejects(submitVoid(batch.id), /已有作废流程/);
    const outcomesVoid = await Promise.allSettled([1, 2].map(() =>
      reviewerVoid.decide(requested.id, { action: 'approve', version: 1, confirmedUnpaid: true })));
    const approvedVoid = outcomesVoid.find(result => result.status === 'fulfilled');
    assert.ok(approvedVoid?.value.replacementId);
    assert.equal(outcomesVoid.filter(result => result.status === 'fulfilled').length, 1);
    const replacementId = approvedVoid.value.replacementId;
    const invalidated = await payroll.get(batch.id);
    assert.equal(invalidated.instance?.status, 'APPROVED');
    assert.equal(invalidated.attachmentId, merged.attachmentId);
    assert.equal(invalidated.voidRequest?.status, 'APPROVED');
    assert.equal((await new WorkflowService(db, reviewer.actor).detail(instance.id)).payrollVoidStatus, 'APPROVED');
    assert.equal(invalidated.voidRequest?.replacementId, replacementId);
    const replacement = await payroll.get(replacementId);
    assert.equal(replacement.correctionOf?.id, batch.id);
    assert.equal(replacement.draftEditable, true);
    assert.equal(replacement.canDeleteDraft, false);
    const original = await db.approvalAttachment.findUniqueOrThrow({ where: { id: replacement.attachmentId } });
    assert.deepEqual(original.bytes, bytes);
    await assert.rejects(payroll.remove(replacementId, { version: replacement.version }), { code: 'PAYROLL_CORRECTION_LINKED' });
    const wrongMonth = await payroll.changePeriod(replacementId, { version: replacement.version, period: '2026-12' });
    await assert.rejects(bindEarnings(f, replacementId, { version: wrongMonth.version, ids: [id, idB] }));
    const rightMonth = await payroll.changePeriod(replacementId, { version: wrongMonth.version, period });
    assert.equal((await f.view(period)).rows.find(row => row.id === id)?.status, 'CONFIRMED');
    await assert.rejects(recordPayment(id, batch.id), /批次已变更/);
    await bindEarnings(f, replacementId, { version: rightMonth.version, ids: [id, idB] });
    await assert.rejects(recordPayment(id, batch.id), /批次已变更/);
    await assert.rejects(recordPayment(id, replacementId), /审批/);
    assert.equal((await db.hrPayrollBonus.findUniqueOrThrow({ where: { performanceId: hrAward.id } })).status, 'CONFIRMED');
    await hrPayroll.bind(replacementId, { version: (await payroll.get(replacementId)).version, ids: [hrAward.id] });
    const resubmission = await new WorkflowService(db, f.actor).start({
      definitionId: definition.id, title: '更正工资', content: { title: '更正工资' },
      payrollBatchId: replacementId, payrollVersion: (await payroll.get(replacementId)).version,
    }, randomUUID());
    await new WorkflowService(db, reviewer.actor).act(resubmission.id, { action: 'APPROVE', version: resubmission.version }, randomUUID());
    await admin.policy({ ...policy, teamId: ta, version: 1, memberRules: [] });
    await assert.rejects(a.save({ ...body, period: '2027-01', caseId: (await matter(a)).id }), /对应规则/);
    const fallbackId = await a.save({ ...body, period: '2027-01', caseId:(await matter(a)).id, policyVersion: 2 });
    const fallback = await db.caseSettlement.findUniqueOrThrow({ where: { id: fallbackId }, include: { lines: true } });
    assert.equal(fallback.lines.find((line) => line.employeeId === personalRule.employeeId)?.rate.toString(), '70');
    assert.deepEqual(fallback.snapshot['customMemberIds'], []);
    assert.equal((await a.view(period)).rows[0].snapshot['policyVersion'], 1);
    // A solo lawyer has no team membership. Primary and handling assignments both use employee IDs.
    const solo = await person('Solo', ['case.read', 'contract.read']);
    const stranger = await person('Other', ['case.read', 'contract.read']);
    const soloCase = await matter(solo, a, 1000);
    const handledCase = await matter(stranger, solo, 1000);
    const personalPolicy = { ...policy, mode:'personal', formula:'基数', fields:[] };
    await solo.policy({ basis: 'received', mode: 'personal', version: 0, employeeId: solo.actor.employeeId,
      memberDefaultsOnly: true, memberRules: [] });
    const personalLines = [
      { employeeId:solo.actor.employeeId, rate:60, adjustment:0, reason:'' },
      { employeeId:member.actor.employeeId, rate:30, adjustment:5, reason:'奖励' },
    ];
    const soloBody = { mode:'personal', caseId:soloCase.id, period:'2027-02', policyVersion:1,
      basisAmount:1000, inputs:{}, lines:personalLines, allocatedCost:100 };
    const options = (s: SettlementService, id: string, scope: string | null = null) => s.sources('', id, db, scope);
    assert.equal((await options(solo,soloCase.id)).length,1);
    assert.equal((await options(solo,handledCase.id)).length,1);
    assert.equal((await options(stranger,soloCase.id)).length,0);
    assert.equal((await options(a,c.id)).length,0);
    assert.equal((await options(a,otherCase.id,ta)).length,0);
    assert.equal((await options(a,soloCase.id,ta)).length,1);
    await assert.rejects(options(solo,soloCase.id,ta),/负责人/);
    await assert.rejects(a.save({...body, policyVersion:2, caseId:otherCase.id,basisAmount:1000}),/不可访问/);
    await assert.rejects(stranger.save(soloBody),/不可访问/);
    await assert.rejects(solo.save({...body,policyVersion:2,caseId:soloCase.id}),/负责人/);
    await assert.rejects(a.save({...soloBody,caseId:c.id}),/不可访问/);
    await assert.rejects(solo.save(soloBody),/成本/);
    await solo.cost({mode:'personal', period:soloBody.period,version:0,amount:150});
    const personalId = await solo.save(soloBody);
    const personal = await db.caseSettlement.findUniqueOrThrow({where:{id:personalId},include:{lines:true}});
    assert.equal(personal.policyId,'personal:'+solo.actor.employeeId);
    assert.deepEqual(personal.lines.map(l=>l.amount.toFixed(2)).sort(),['275.00','540.00']);
    assert.equal((await stranger.view(soloBody.period)).rows.length,0);
    assert.equal((await solo.sources(soloCase.caseNo))[0].existing?.id,personalId);
    await assert.rejects(solo.save({...soloBody,caseId:handledCase.id}),/剩余可分摊成本/);
    await assert.rejects(solo.save({...soloBody,period:'2027-03',allocatedCost:0}),/已有结算主单/);
    await assert.rejects(a.save({...body,policyVersion:2,caseId:soloCase.id}),/已有结算主单/);
    const submitPersonal = () => solo.action(personalId, {
      action: 'submit', version: 1, remainder: '85.00', leaderId: solo.actor.employeeId,
    });
    const beforeRouting = await solo.view(soloBody.period);
    assert.equal(beforeRouting.firmAuthorization.config, null);
    assert.match(beforeRouting.rows[0].routingStatus?.message ?? '', /律所基础授权缺少启用的财务账号及启用的工资审批主任/);
    await assert.rejects(submitPersonal(), /律所基础授权缺少/);
    const firmRouting = { scopeId: 'personal', version: 0, directorId: reviewer.actor.userId, financeIds: [f.actor.userId] };
    assert.equal((await admin.view(soloBody.period)).firmAuthorization.config?.routingVersion, 0);
    await assert.rejects(solo.routing(firmRouting), /仅超级管理员/);
    await admin.routing({ ...firmRouting, financeIds: [] });
    await assert.rejects(submitPersonal(), /律所基础授权缺少启用的财务账号。/);
    await assert.rejects(admin.routing(firmRouting), /授权已变更/);
    await admin.routing({ ...firmRouting, version: 1 });
    assert.equal((await solo.view(soloBody.period)).rows[0].routingStatus?.message, null);
    assert.equal(await db.casePayPolicy.findUnique({ where: { scopeId: 'personal' } }), null);
    assert.deepEqual(await db.caseSettlement.findUniqueOrThrow({ where: { id: personalId }, include: { lines: true } }), personal);
    assert.equal(await db.operationLog.count({ where: { targetId: 'personal', action: 'CASE_PAY_ROUTING' } }), 2);
    await submitPersonal();
    const submittedPersonal = (await f.view(soloBody.period)).rows.find(row => row.id === personalId);
    assert.equal(submittedPersonal?.canFinance, true);
    assert.equal(submittedPersonal?.snapshot['firmPolicyVersion'], 0);
    await admin.policy({ basis: 'received', mode: 'personal', version: 0, formula: '基数', fields: [] });
    assert.deepEqual((await admin.view(soloBody.period)).firmAuthorization.config?.financeIds, firmRouting.financeIds);
    await f.action(personalId,{action:'return',version:2,reason:'退回核对'});
    assert.deepEqual((await db.casePayLine.findMany({where:{settlementId:personalId}})).map(l=>l.adjustment.toString()).sort(),['0','5']);
    const raceCase = await matter(a,b);
    const teamBodyB = {...body, teamId:tb, caseId:raceCase.id, lines:[{...body.lines[1], employeeId:b.actor.employeeId}]};
    assert.equal((await options(b,raceCase.id,tb)).length,1);
    const outcomes = await Promise.allSettled([
      b.save(teamBodyB),
      a.save({...body,policyVersion:2,caseId:raceCase.id}),
      b.save({...soloBody,caseId:raceCase.id,allocatedCost:0}),
    ]);
    assert.equal(outcomes.filter(r=>r.status==='fulfilled').length,1);
    assert.match(String(outcomes.find(r=>r.status==='rejected')?.reason),/已有结算主单/);
    assert.equal(await db.caseSettlement.count({where:{caseId:raceCase.id}}),1);
    await recordPayment(id, replacementId);
    const files = new ApprovalAttachmentService(db, { actorUserId: f.actor.userId }, f.actor);
    const proof1 = await files.upload('合成发放回单.pdf', Buffer.from('%PDF-1.4 synthetic'));
    const registeredInput = {
      version: (await payroll.get(replacementId)).version, paidOn: '2020-12-01',
      attachmentId: proof1.id, confirmedPaid: true,
    };
    await assert.rejects(registerPayrollDisbursement(admin, replacementId, registeredInput), /不可访问/);
    await assert.rejects(registerPayrollDisbursement(f, replacementId, { ...registeredInput, confirmedPaid: false }), /确认整批/);
    await assert.rejects(registerPayrollDisbursement(f, replacementId, { ...registeredInput, version: 99 }), /批次已变化/);
    const earlier = await db.caseSettlement.findUniqueOrThrow({ where: { id } });
    const otherPayment = await db.payment.findFirstOrThrow({ where: { caseId: otherCase.id } });
    await db.payment.update({ where: { id: otherPayment.id }, data: { amount: 800 } });
    await assert.rejects(registerPayrollDisbursement(f, replacementId, registeredInput),
      new RegExp(otherCase.caseNo + '：案件净到账'));
    assert.equal(await db.payrollDisbursement.count({ where: { batchId: replacementId } }), 0);
    assert.equal((await db.caseSettlement.findUniqueOrThrow({ where: { id: idB } })).status, 'IN_PAYROLL');
    await db.payment.update({ where: { id: otherPayment.id }, data: { amount: otherPayment.amount } });
    const disbursements = await Promise.all([1, 2].map(() => registerPayrollDisbursement(f, replacementId, registeredInput)));
    assert.deepEqual(disbursements, [{ batchId: replacementId }, { batchId: replacementId }]);
    assert.deepEqual(await db.caseSettlement.findUniqueOrThrow({ where: { id } }), earlier);
    assert.equal((await db.caseSettlement.findUniqueOrThrow({ where: { id: idB } })).status, 'PAID');
    assert.deepEqual((await payroll.get(replacementId)).paymentSummary, { settlements: 2, adjustments: 0, settled: 2, adjusted: 0, bonuses: 1, bonusesPaid: 1 });
    assert.equal((await payroll.get(replacementId)).disbursement?.attachment.id, proof1.id);
    assert.equal((await payroll.get(replacementId)).disbursement?.registeredByName, '财务');
    assert.equal(await db.operationLog.count({ where: { targetId: replacementId, action: 'PAYROLL_DISBURSEMENT' } }), 1);
    assert.equal(await db.operationLog.count({ where: { targetId: id, action: 'CASE_PAY_PAID' } }), 1);
    assert.equal((await files.download(proof1.id)).fileName, '合成发放回单.pdf');
    await assert.rejects(files.remove(proof1.id), { code: 'APPROVAL_FILE_FROZEN' });
    await assert.rejects(registerPayrollDisbursement(f, replacementId, { ...registeredInput, paidOn: '2020-12-02' }), /已登记发放/);
    assert.equal((await f.view(period)).rows.find(row => row.id === id)?.status, 'PAID');
    await assert.rejects(submitVoid(replacementId), /已有发放登记/);
    assert.equal(await db.operationLog.count({ where: { action: 'CASE_PAY_PAYROLL' } }), 3);
    const manager = await person('治理负责人', ['performance.casePolicy.manage']);
    const assistant = await person('协作合伙人', ['case.read', 'contract.read']);
    const financeWithCaseAccess = await person('有案件读取的财务', ['case.read', 'performance.read'], false, 'FINANCE');
    assert.equal((await financeWithCaseAccess.view(period)).canPersonal, false);
    await assert.rejects(financeWithCaseAccess.policy({ ...personalPolicy, employeeId: financeWithCaseAccess.actor.employeeId }), /对应负责人/);
    const structured = { basis: 'received', mode: 'personal', version: 1, configuration: {
      deductionCodes: ['专项费用'], specialDeductionCodes: ['专项费用'], minimumRate: '20', distributionRate: '100',
    }};
    await manager.policy(structured);
    await assert.rejects(manager.routing({ scopeId: 'personal' }), /超级管理员/);
    await assert.rejects(assistant.policy({ ...structured, employeeId: solo.actor.employeeId }), /对应负责人/);
    await assert.rejects(a.policy({ ...structured, mode: 'team', teamId: tb }), /对应负责人/);
    await assert.rejects(solo.policy({ ...structured, employeeId: solo.actor.employeeId, financeIds: [solo.actor.userId] }), /独立配置/);
    await solo.policy({ ...structured, employeeId: solo.actor.employeeId, memberRules: [{ employeeId: solo.actor.employeeId, rate: 80 }] });
    await a.policy({ ...structured, version: 2, mode: 'team', teamId: ta, configuration: { distributionRate: '100' } });
    for (const scopeId of ['personal:' + solo.actor.employeeId, ta]) {
      const route = await db.casePayPolicy.findUniqueOrThrow({ where: { scopeId } });
      await admin.routing({ scopeId, version: route.routingVersion, directorId: reviewer.actor.userId,
        financeIds: [f.actor.userId], exceptionReviewerId: reviewer.actor.userId });
    }
    const newCase = await matter(solo, undefined, 1000);
    const newPlan = { ...soloBody, caseId: newCase.id, period: '2027-04', policyVersion: 2,
      allocatedCost: 0, deductions: [{ code: '专项费用', amount: 50, reason: '测试专项费用' }],
      lines: [{ employeeId: solo.actor.employeeId, rate: 100, adjustment: 0, reason: '本案指定比例' }] };
    const template = await db.casePayPolicy.findUniqueOrThrow({ where: { scopeId: 'personal:' + solo.actor.employeeId } });
    // Editing member defaults cannot overwrite approval, the legacy calculation, or firm limits.
    await solo.policy({ basis: 'received', mode: 'personal', employeeId: solo.actor.employeeId, version: 2,
      memberDefaultsOnly: true, memberRules: [{ employeeId: solo.actor.employeeId, rate: '80' }], formula: '基数 * 2' });
    const updatedTemplate = await db.casePayPolicy.findUniqueOrThrow({ where: { scopeId: template.scopeId } });
    assert.equal(updatedTemplate.formula, template.formula);
    assert.deepEqual(updatedTemplate.configuration, template.configuration);
    assert.deepEqual(updatedTemplate.financeIds, template.financeIds);

    const distributionCase = await matter(solo, undefined, 25000);
    const distribution = { ...newPlan, caseId: distributionCase.id, period: '2027-05', policyVersion: 3,
      basisAmount: '25000.00', caseDistributionRate: '50', deductions: [],
      lines: [{ employeeId: solo.actor.employeeId, rate: 40, adjustment: 0, reason: '本案使用四成' }] };
    assert.deepEqual(await solo.save(distribution, true), {
      pool: '12500.00', allocatedAmount: '5000.00', remainingAmount: '7500.00',
      lines: [{ employeeId: solo.actor.employeeId, amount: '5000.00' }],
    });
    assert.equal(await db.caseSettlement.count({ where: { caseId: distributionCase.id } }), 0);
    await assert.rejects(solo.save({ ...distribution, caseDistributionRate: '100.001' }), /0% 至 100%/);
    await assert.rejects(solo.save({ ...distribution, lines: [{ ...distribution.lines[0], rate: '', reason: '' }] }), /比例须为有效数字/);
    const distributionId = await solo.save(distribution);
    await assert.rejects(solo.save({ ...distribution, period: '2027-06' }), /已有结算主单/);
    const [viewed] = (await solo.view(distribution.period)).rows;
    assert.equal(viewed.snapshot.caseDistributionRate, '50');
    assert.equal(viewed.remainingAmount, '7500.00');
    await solo.action(distributionId, { action: 'submit', version: 1, leaderId: solo.actor.employeeId, remainder: '7500.00' });
    const [submitted] = (await solo.view(distribution.period)).rows;
    assert.equal(submitted.allocatedAmount, '12500.00');
    assert.equal(submitted.remainingAmount, '0.00');
    await assert.rejects(solo.action(distributionId, { action: 'submit', version: 2 }), /无法提交/);

    const scoped = await solo.save({ ...newPlan, policyVersion: 3 });
    const scopedRow = await db.caseSettlement.findUniqueOrThrow({ where: { id: scoped } });
    assert.equal(scopedRow.responsibleEmployeeId, solo.actor.employeeId);
    await solo.action(scoped, { action: 'share', userId: assistant.actor.userId, canEdit: true, expiresAt: '2099-01-01', version: 1 });
    assert.equal((await assistant.view(newPlan.period)).rows[0]?.canSettle, true);
    await assert.rejects(assistant.action(scoped, { action: 'submit', version: 2 }), /负责人/);
    await solo.policy({ ...structured, employeeId: solo.actor.employeeId, version: 3, configuration: { distributionRate: '90' } });
    const edit = { ...newPlan, policyVersion: 3, id: scoped, version: 2, planReason: '保持草稿规则' };
    assert.equal(await assistant.save(edit), scoped);
    await assert.rejects(assistant.save(edit), /草稿已变更/);
    const pinned = await db.caseSettlement.findUniqueOrThrow({ where: { id: scoped }, include: { lines: true } });
    assert.equal(pinned.snapshot['policyVersion'], 3);
    assert.equal(pinned.pool.toFixed(2), '950.00');
    assert.ok(await db.operationLog.count({ where: { targetId: scoped, action: 'CASE_PAY_SAVE', oldValues: { not: null } } }));
    await solo.action(scoped, { action: 'submit', version: 3 });
    assert.deepEqual((await assistant.view(newPlan.period)).rows, []);
    assert.equal((await solo.shares(scoped)).shares[0].canEdit, false);
    await assert.rejects(assistant.save({ ...edit, version: 4 }), /案件或关联合同不可访问/);
    await f.action(scoped, { action: 'confirm', version: 4 });
    assert.equal((await reviewer.view(newPlan.period)).rows.find(r => r.id === scoped)?.status, 'EXCEPTION_REVIEW');
    await assert.rejects(f.action(scoped, { action: 'review', version: 5, reason: '越权' }), /独立专项审核人/);
    await reviewer.action(scoped, { action: 'review-return', version: 5, reason: '测试退回原因' });
    const recalculatedId = await solo.save({ ...edit, policyVersion: 4, version: 6, recalculate: true, deductions: [] });
    const recalculated = await db.caseSettlement.findUniqueOrThrow({ where: { id: recalculatedId } });
    assert.equal(recalculated.snapshot['policyVersion'], 4);
    assert.equal(recalculated.pool.toFixed(2), '900.00');
    await solo.action(scoped, { action: 'submit', version: 7 });
    await f.action(scoped, { action: 'confirm', version: 8 });
    await reviewer.action(scoped, { action: 'review', version: 9, reason: '测试批准偏离基础比例' });

    async function adjustmentDraft(lines: { employeeId: string | null; amount: number; reason: string }[]) {
      return adjustCasePay(a, id, { action: 'create', period: '2026-12', reason: '历史差额', changes: lines });
    }
    const author = a.actor.employeeId;
    const comp = member.actor.employeeId;
    await assert.rejects(adjustmentDraft([{ employeeId: author, amount: 5000, reason: '超额' }]), /超过当前可分配金额/);
    const correctionId = await adjustmentDraft([
      { employeeId: author, amount: -100, reason: '扣回差额' },
      { employeeId: comp, amount: 70, reason: '补发差额' },
    ]);
    await assert.rejects(adjustmentDraft([{ employeeId: author, amount: -1, reason: '重复' }]), /已有办理/);
    await adjustCasePay(f, id, { action: 'finance-confirm', id: correctionId, version: 1, reason: '财务已核对' });
    await adjustCasePay(reviewer, id, { action: 'approve', id: correctionId, version: 2, reason: '审核通过' });
    const adjustmentBatch = await payroll.save({ period: '2026-12', title: '绩效调整测试', attachmentId: file.id });
    await bindEarnings(f, adjustmentBatch.id, { adjustmentIds: [correctionId], version: 1 });
    await releaseEarnings(f, adjustmentBatch.id, { version: 2 });
    await bindEarnings(f, adjustmentBatch.id, { adjustmentIds: [correctionId], version: 3 });
    const adjusted = await db.payrollBatch.findUniqueOrThrow({ where: { id: adjustmentBatch.id }, include: { attachment: true } });
    await book.xlsx.load(Uint8Array.from(adjusted.attachment.bytes).buffer);
    assert.equal(book.worksheets[0].getRow(2).getCell(3).value, 70);
    assert.equal(book.worksheets[0].getRow(3).getCell(3).value, -100);
    assert.equal(book.worksheets[0].getCell('G2').result, 5060);
    assert.equal(book.worksheets[0].getCell('G3').result, 2900);
    const secondApproval = await new WorkflowService(db, f.actor).start({
      definitionId: definition.id, title: '调整工资', content: { title: '调整工资' },
      payrollBatchId: adjustmentBatch.id, payrollVersion: adjusted.version,
    }, randomUUID());
    await new WorkflowService(db, reviewer.actor).act(secondApproval.id, { action: 'APPROVE', version: secondApproval.version }, randomUUID());
    const pendingAdjustmentVoid = await submitVoid(adjustmentBatch.id);
    const recordAdjustment = (payrollId: string, version: number) => adjustCasePay(f, id, {
      action: 'record', id: correctionId, version, payrollId, reason: '核对发放凭据',
    });
    await assert.rejects(recordAdjustment(adjustmentBatch.id, 6), /作废审核/);
    const voidAdjustment = await reviewerVoid.decide(pendingAdjustmentVoid.id, {
      action: 'approve', version: 1, confirmedUnpaid: true,
    });
    const restored = await db.casePayAdjustment.findUniqueOrThrow({ where: { id: correctionId } });
    assert.equal(restored.status, 'APPROVED');
    assert.equal(restored.payrollId, null);
    const adjustmentReplacement = await payroll.get(voidAdjustment.replacementId!);
    await bindEarnings(f, adjustmentReplacement.id, { adjustmentIds: [correctionId], version: adjustmentReplacement.version });
    const correctionApproval = await new WorkflowService(db, f.actor).start({
      definitionId: definition.id, title: '更正调整工资', content: { title: '更正调整工资' },
      payrollBatchId: adjustmentReplacement.id, payrollVersion: (await payroll.get(adjustmentReplacement.id)).version,
    }, randomUUID());
    await new WorkflowService(db, reviewer.actor).act(correctionApproval.id, { action: 'APPROVE', version: correctionApproval.version }, randomUUID());
    const race = await Promise.allSettled([
      submitVoid(adjustmentReplacement.id),
      recordAdjustment(adjustmentReplacement.id, restored.version + 1),
    ]);
    assert.equal(race.filter(result => result.status === 'fulfilled').length, 1);
    if (race[0].status === 'fulfilled') {
      await financeVoid.decide(race[0].value.id, { action: 'withdraw', version: 1 });
      await recordAdjustment(adjustmentReplacement.id, restored.version + 1);
    }
    await assert.rejects(submitVoid(adjustmentReplacement.id), /已有发放登记/);
    const finishedAdjustment = await db.casePayAdjustment.findUniqueOrThrow({ where: { id: correctionId } });
    const historicalBatch = await payroll.get(adjustmentReplacement.id);
    assert.deepEqual(historicalBatch.paymentSummary, { settlements: 0, adjustments: 1, settled: 0, adjusted: 1, bonuses: 0, bonusesPaid: 0 });
    assert.equal(historicalBatch.canRegisterDisbursement, true);
    const proof2 = await files.upload('合成历史回单.pdf', Buffer.from('%PDF-1.4 historical'));
    const historicalInput = { ...registeredInput, version: historicalBatch.version };
    await assert.rejects(registerPayrollDisbursement(f, adjustmentReplacement.id, historicalInput), /凭证不可用/);
    await registerPayrollDisbursement(f, adjustmentReplacement.id, { ...historicalInput, attachmentId: proof2.id });
    assert.deepEqual(await db.casePayAdjustment.findUniqueOrThrow({ where: { id: correctionId } }), finishedAdjustment);
    assert.equal((await payroll.get(adjustmentReplacement.id)).canRegisterDisbursement, false);
    assert.equal((await payroll.get(adjustmentReplacement.id)).disbursement?.attachment.id, proof2.id);
    assert.equal((await db.casePayAdjustment.findUniqueOrThrow({ where: { id: correctionId } })).status, 'RECORDED');
    const adjustedMetrics = await new PerformanceService(db, { actorUserId: admin.actor.userId }, admin.actor)
      .getBusinessMetrics(rec.id);
    assert.equal(adjustedMetrics.caseEarnings, '8300.00');
    assert.deepEqual((await db.casePayLine.findMany({ where: { settlementId: id }, orderBy: { employeeNo: 'asc' } }))
      .map(line => line.amount.toFixed(2)), ['8400.00', '3600.00']);

    const bulkAdjustment = await adjustmentDraft([{ employeeId: author, amount: -1, reason: '批量登记测试' }]);
    await adjustCasePay(f, id, { action: 'finance-confirm', id: bulkAdjustment, version: 1, reason: '财务已核对' });
    await adjustCasePay(reviewer, id, { action: 'approve', id: bulkAdjustment, version: 2, reason: '审核通过' });
    const monthlyAdjustment = await payroll.save({ period: '2026-12', title: '整批登记调整测试', attachmentId: file.id });
    await bindEarnings(f, monthlyAdjustment.id, { adjustmentIds: [bulkAdjustment], version: 1 });
    const toPay = await new WorkflowService(db, f.actor).start({
      definitionId: definition.id, title: '整批登记调整测试', content: { title: '工资' },
      payrollBatchId: monthlyAdjustment.id, payrollVersion: (await payroll.get(monthlyAdjustment.id)).version,
    }, randomUUID());
    await new WorkflowService(db, reviewer.actor).act(toPay.id, { action: 'APPROVE', version: toPay.version }, randomUUID());
    const proof3 = await files.upload('合成调整回单.pdf', Buffer.from('%PDF-1.4 adjustment'));
    const pendingBulk = await submitVoid(monthlyAdjustment.id);
    const registerAdjustments = async () => registerPayrollDisbursement(f, monthlyAdjustment.id, {
      ...registeredInput, version: (await payroll.get(monthlyAdjustment.id)).version, attachmentId: proof3.id,
    });
    await assert.rejects(registerAdjustments(), /作废审核/);
    await financeVoid.decide(pendingBulk.id, { action: 'withdraw', version: 1 });
    await registerAdjustments();
    assert.equal((await db.casePayAdjustment.findUniqueOrThrow({ where: { id: bulkAdjustment } })).status, 'RECORDED');

  } finally {
    await clearTestApplicationData(db);
    await db.$disconnect();
  }
});
