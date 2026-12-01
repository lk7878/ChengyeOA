import { RegistrationRecallService, registrationRecallInfo } from '../../app/application/case/registration-recall';
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import { randomUUID as key } from 'node:crypto';
import { createTestPrisma, clearTestApplicationData } from '../helpers/test-database';
import { PERMISSION_CATALOG } from '../../app/domain/authorization/permission-catalog';
import { AuthorizationContextLoader } from '../../app/application/authorization/authorization-context-loader';
import { CollaborationService } from '../../app/application/collaboration/collaboration-service';
import { CaseRegistrationService } from '../../app/application/case/registration-service';
import { WorkflowService } from '../../app/application/workflow/workflow-service';

import { CaseFinanceService, createFinanceHandoff } from '../../app/application/finance/case-finance-service';
import { ReceivableService } from '../../app/application/contract/receivable-service';

for (const grantMode of ['direct', 'worksheet'] as const) test(`no-contract registration hands off only finance fields with ${grantMode} authorization, preserving scope and receipt/invoice actions`, async () => {
  const db = createTestPrisma();
  const filePaths: string[] = [];
  try {
    await clearTestApplicationData(db);
    async function person(name: string, roleCode: string, permissions: string[]) {
      const employee = await db.employee.create({ data: { employeeNo: name, name, phone: '0', type: 'LAWYER', entryDate: new Date() } });
      const user = await db.user.create({ data: { username: name, password: 'unused', employeeId: employee.id } });
      const role = await db.role.create({ data: { name, code: roleCode, type: roleCode === 'SYSTEM_SUPER_ADMIN' ? 'SYSTEM' : 'BUSINESS', permissions: { create: PERMISSION_CATALOG.filter(p => (grantMode !== 'worksheet' || roleCode !== 'FINANCE') && permissions.includes(p.code)).map(p => ({ permissionId: p.id })) } } });
      const scope = await db.dataScope.create({ data: { name: name + '范围', scopeType: roleCode === 'FINANCE' ? 'ORG' : roleCode === 'MANAGER' ? 'ALL' : 'SELF', ...(roleCode === 'FINANCE' ? { organizationId: orgId, includeDescendants: true } : {}) } });
      await db.roleDataScope.create({ data: { roleId: role.id, resource: 'case', dataScopeId: scope.id } });
      for (const resource of ['payment', 'invoice']) await db.roleDataScope.create({ data: { roleId: role.id, resource, dataScopeId: scope.id } });
      await db.userRole.create({ data: { userId: user.id, roleId: role.id, validFrom: new Date(0) } });
      return await new AuthorizationContextLoader(db).load(user.id);
    }
    const permissions = ['case.read', 'case.create', 'case.update', 'case.delete', 'case.close', 'customer.read', 'approval.read', 'approval.apply', 'approval.process'];
    const admin = await person('admin', 'SYSTEM_SUPER_ADMIN', permissions);
    const lawyer = await person('chengyelj', 'LAWYER', permissions);
    const other = await person('chengyelzh', 'OTHER_LAWYER', permissions);
    const manager = await person('chengyelmj', 'MANAGER', permissions);
    await db.caseSource.create({ data: { name: '门市' } });
    const orgId = key();
    await db.organization.create({ data: { id: orgId, code: orgId, name: '隔离审批测试', type: 'FIRM', path: '/' + orgId } });
    const owner = new CollaborationService(db, admin);
    const workspace = await owner.createWorkspace({ name: '案件', organizationId: orgId }, key());
    const base = await owner.createBase(workspace.id, { name: '案件' }, key());
    const table = await owner.createTable(base.id, { name: '案件登记', source: 'CASES' }, key());
    for (const actor of [lawyer, other, manager]) await db.collabMember.create({ data: { workspaceId: workspace.id, principalId: actor.userId, role: 'EDITOR', rowScope: actor.userId === manager.userId ? 'ALL' : 'SELF' } });
    const customer = await db.customer.create({ data: { customerNo: key(), name: '合成客户', phone: '0', phoneHash: key(), createdBy: lawyer.userId } });
    const row = await db.case.create({ data: { caseNo: key(), title: '合成登记案件', caseType: '合同纠纷', branchId: orgId, customerId: customer.id, createdBy: lawyer.userId, registrationRequired: true, fee: '0', intakeData:{fixedAgencyFee:'1000',region:'已审核地区',signedDate:'2026-11-01',caseSource:'门市'} } });

    let finance = await person('finance_test', 'FINANCE', ['payment.read', 'payment.create', 'payment.confirm', 'payment.void', 'invoice.complete']);
    const outsider = await person('finance_other', 'FINANCE_SELF', ['payment.read', 'payment.create', 'payment.confirm', 'invoice.complete']);
    const paymentTable = await owner.createTable(base.id, { name: '收款记录', source: 'PAYMENTS' }, key());
    for (const actor of [finance, outsider]) await db.collabMember.create({ data: { workspaceId: workspace.id, principalId: actor.userId, role: 'READER', rowScope: 'ALL' } });
    if (grantMode === 'worksheet') {
      const { defaultRule } = await import('../../app/application/collaboration/worksheet-roles');
      const role = await db.role.findUniqueOrThrow({ where: { code: 'FINANCE' } });
      const scope = await db.roleDataScope.findFirstOrThrow({ where: { roleId: role.id, resource: 'payment' } });
      const invoiceTable = await owner.createTable(base.id, { name: '发票记录', source: 'INVOICES' }, key());
      for (const [tableId, permissions] of [
        [paymentTable.id, ['payment.read', 'payment.create', 'payment.confirm', 'payment.void']],
        [invoiceTable.id, ['invoice.read', 'invoice.complete']],
      ] as const) await db.worksheetRolePolicy.create({ data: { tableId, rules: {
        [role.id]: { ...defaultRule('MANAGER'), business: { permissions: [...permissions], scopeIds: [scope.dataScopeId] } },
      } } });
      finance = await new AuthorizationContextLoader(db).load(finance.userId);
      assert.ok(finance.permissionCodes.includes('payment.create'), 'standalone page permission must match the table grant');
      assert.ok(!finance.permissionCodes.includes('contract.read'), 'finance grant does not grant contract details');
      assert.ok(!finance.permissionCodes.includes('refund.approve'), 'unselected special actions stay denied');
    }
    const service = new CaseRegistrationService(db, lawyer);
    const info = await service.detail(table.id, row.id);
    await assert.rejects(service.submit(table.id, row.id, { version: info.version, reviewerId: manager.userId, contractRequired: false, numberCode: 'MS' }));
    const submitted = await service.submit(table.id, row.id, { version: info.version, reviewerId: manager.userId, contractRequired: false });
    const review = new WorkflowService(db, manager);
    const pending = await review.detail(submitted.workflowInstanceId), decisionKey = key();
    assert.equal(await db.caseFinanceTask.count(), 0);
    await review.act(pending.id, { action: 'APPROVE', version: pending.version }, decisionKey);
    await review.act(pending.id, { action: 'APPROVE', version: pending.version }, decisionKey);
    const accepted = await db.case.findUniqueOrThrow({ where: { id: row.id } });
    assert.equal(accepted.status, 'ACCEPTED'); assert.equal(accepted.contractId, null);
    assert.equal(await db.contract.count(), 0); assert.equal(await db.caseContractNumber.count(), 0); assert.equal(await db.caseSealRequest.count(), 0);
    assert.equal(await db.caseFinanceTask.count(), 1); assert.equal(await db.payment.count(), 0);
    const task = await db.caseFinanceTask.findUniqueOrThrow({ where: { caseId: row.id } });
    const financial = new CaseFinanceService(db, finance), denied = new CaseFinanceService(db, outsider);
    assert.equal((await financial.list({})).total, 1);
    assert.equal((await denied.list({})).total, 0);
    await assert.rejects(denied.detail(task.id));
    const childId = key(), unrelatedId = key();
    await db.organization.createMany({ data: [
      { id: childId, code: childId, name: '总所下属部门', type: 'DEPARTMENT', level: 2, parentId: orgId, path: `/${orgId}/${childId}` },
      { id: unrelatedId, code: unrelatedId, name: '其他分所', type: 'FIRM', path: `/${unrelatedId}` },
    ] });
    await db.caseFinanceTask.update({ where: { id: task.id }, data: { branchId: childId } });
    assert.equal((await financial.list({})).total, 1, 'descendant department remains in scope');
    await db.caseFinanceTask.update({ where: { id: task.id }, data: { branchId: unrelatedId } });
    assert.equal((await financial.list({})).total, 0, 'other organization must stay hidden');
    await assert.rejects(financial.detail(task.id));
    await assert.rejects(financial.createPayment(task.id, { amount: '1', payerName: '越权测试', paidAt: '2026-11-30', idempotencyKey: key() }));
    await db.caseFinanceTask.update({ where: { id: task.id }, data: { branchId: orgId } });
    const detail = await financial.detail(task.id);
    assert.equal(detail.amount, '1000.00'); assert.equal(detail.contractId, null);
    assert.equal('title' in (detail.snapshot as object), false);
    assert.equal('attachments' in (detail.snapshot as object), false);
    await createFinanceHandoff(db, row.id, task.registrationId, lawyer.userId);
    assert.equal(await db.notification.count({ where: { userId: finance.userId, relatedId: task.id } }), 1);
    assert.equal(await db.notification.count({ where: { userId: outsider.userId, relatedId: task.id } }), 0);
    const recall = new RegistrationRecallService(db, manager);
    const recallInfo = await registrationRecallInfo(db, manager, pending.id);
    assert.ok(recallInfo && !recallInfo.blockedReason);
    await recall.recall(table.id, row.id, { registrationId: recallInfo.registrationId, version: recallInfo.version, reason: '补充无需合同案件的登记信息' });
    assert.equal((await financial.list({})).total, 0);
    await assert.rejects(financial.detail(task.id));
    await assert.rejects(financial.createPayment(task.id, { amount: '1', payerName: '暂停期间不得录入', paidAt: '2026-11-30', idempotencyKey: key() }));
    const nextInfo = await service.detail(table.id, row.id);
    assert.equal(nextInfo.canSubmit, true);
    const nextSubmission = await service.submit(table.id, row.id, { version: nextInfo.version, reviewerId: manager.userId, contractRequired: false });
    const nextReview = await review.detail(nextSubmission.workflowInstanceId);
    await review.act(nextReview.id, { action: 'APPROVE', version: nextReview.version }, key());
    assert.equal((await financial.list({})).total, 1);
    assert.equal(await db.caseFinanceTask.count(), 1);
    assert.equal((await db.caseFinanceTask.findUniqueOrThrow({ where: { caseId: row.id } })).id, task.id);
    const input = { amount: '600', payerName: '合成付款人', paidAt: '2026-11-29', idempotencyKey: key() };
    await assert.rejects(denied.createPayment(task.id, input));
    const receipt = await financial.createPayment(task.id, input);
    assert.equal((await db.payment.findUniqueOrThrow({ where: { id: receipt.id } })).caseId, row.id);
    assert.equal((await financial.createPayment(task.id, input)).id, receipt.id);
    assert.equal((await db.payment.findUniqueOrThrow({ where: { id: receipt.id } })).status, 'PENDING');
    await db.caseFinanceTask.update({ where: { id: task.id }, data: { amount: 500 } });
    await assert.rejects(financial.changePayment(receipt.id, 'confirm'), /当前审批的约定金额/);
    assert.equal((await db.payment.findUniqueOrThrow({ where: { id: receipt.id } })).status, 'PENDING');
    await db.caseFinanceTask.update({ where: { id: task.id }, data: { amount: 1000 } });
    await assert.rejects(financial.createPayment(task.id, { ...input, amount: '500', idempotencyKey: key() }));
    const results = await Promise.allSettled([1, 2].map(() => financial.createPayment(task.id, { ...input, amount: '300', idempotencyKey: key() })));
    assert.equal(results.filter(r => r.status === 'fulfilled').length, 1);
    const receivables = new ReceivableService(db, { actorUserId: finance.userId }, finance);
    const confirmed = await receivables.confirmPayment(receipt.id, {});
    assert.equal(confirmed.status, 'CONFIRMED');
    await receivables.confirmPayment(receipt.id, {});
    const data = { version: confirmed.version, invoiceNo: 'SYNTHETIC-INVOICE', attachments: [{ fileName: '测试发票.txt', fileType: 'text/plain', category: '收款凭证', base64: Buffer.from('合成测试发票').toString('base64') }] };
    await assert.rejects(denied.invoice(receipt.id, data));
    await financial.invoice(receipt.id, data);
    const issued = await financial.detail(task.id), invoice = issued.receipts.find(r => r.id === receipt.id)!;
    filePaths.push(...invoice.invoiceFiles.map(f => f.id));
    assert.equal(invoice.invoiceStatus, 'ISSUED');
    assert.equal((await financial.file(receipt.id, invoice.invoiceFiles[0].id)).buffer.toString(), '合成测试发票');
    await assert.rejects(denied.file(receipt.id, invoice.invoiceFiles[0].id));
    await assert.rejects(financial.invoice(receipt.id, data));
    await assert.rejects(financial.changePayment(receipt.id, 'void', '测试冲销'), /发票/);
    assert.equal((await receivables.listPayments({})).total, 2);
    assert.equal((await receivables.listPayments({ caseNo: row.caseNo })).total, 2);
    assert.equal((await new CollaborationService(db, finance).query(paymentTable.id, {})).records.length, 2);
    assert.equal((await new CollaborationService(db, outsider).query(paymentTable.id, {})).records.length, 0);
    if (grantMode === 'worksheet') {
      await db.collabTable.update({ where: { id: paymentTable.id }, data: { archived: true } });
      const archivedActor = await new AuthorizationContextLoader(db).load(finance.userId);
      assert.ok(!archivedActor.permissionCodes.includes('payment.create'));
      await assert.rejects(financial.detail(task.id));
      await db.collabTable.update({ where: { id: paymentTable.id }, data: { archived: false } });
      const policy = await db.worksheetRolePolicy.findUniqueOrThrow({ where: { tableId: paymentTable.id } });
      await db.worksheetRolePolicy.update({ where: { tableId: paymentTable.id }, data: { rules: {} } });
      await assert.rejects(financial.detail(task.id), 'policy removal takes effect even for an already constructed service');
      await db.worksheetRolePolicy.update({ where: { tableId: paymentTable.id }, data: { rules: policy.rules! } });
      assert.equal((await financial.list({})).total, 1);
    }
    await db.userRole.updateMany({ where: { userId: finance.userId }, data: { revokedAt: new Date(), revokedByUserId: admin.userId, revokeReason: '隔离测试撤销财务人员读取权限' } });
    await assert.rejects(financial.detail(task.id));
    await assert.rejects(financial.file(receipt.id, invoice.invoiceFiles[0].id));
    assert.equal(await db.contract.count(), 0);
  } finally {
    for (const file of filePaths) await fs.rm(path.join(process.cwd(), 'var/storage/case-files', file), { force: true });
    await clearTestApplicationData(db); await db.$disconnect();
  }
});
