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
import { caseFinancePage } from '../../app/application/finance/case-finance-progress';
import { InvoiceService } from '../../app/application/finance/invoice-service';
import { createInvoiceReviewerFixture, issuedInvoiceFixture } from '../helpers/invoice-reviewer';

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
    assert.equal((await financial.detail(task.id)).progress.pendingReceipt, true);
    await assert.rejects(financial.changeRequirement(task.id, { item: 'collection', required: false, reason: '测试部分收款' }), /仅应收为零/);
    await assert.rejects(denied.changeRequirement(task.id, { item: 'invoice', required: false, reason: '范围外' }));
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
    assert.equal(issued.progress.needsCollection, true);
    assert.equal(issued.progress.needsInvoice, false);
    assert.equal(issued.progress.completed, false);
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
    const outstanding = issued.receipts.find(r => r.status === 'PENDING')!;
    await financial.changePayment(outstanding.id, 'confirm');
    const finalReceipt = await financial.createPayment(task.id, { ...input, amount: '100', idempotencyKey: key() });
    await financial.changePayment(finalReceipt.id, 'confirm');
    const ready = (await financial.detail(task.id)).progress;
    assert.equal(ready.needsCollection, false);
    assert.equal(ready.needsInvoice, true);
    await financial.changeRequirement(task.id, { item: 'invoice', required: false, reason: '测试确认剩余部分无需开票' });
    assert.equal((await financial.list({})).total, 0);
    assert.equal((await financial.list({ view: 'completed', keyword: row.caseNo })).total, 1);
    assert.equal((await financial.list({ view: 'completed', page: 2 })).total, 1);
    assert.equal((await denied.list({ view: 'completed' })).total, 0);
    assert.equal((await financial.detail(task.id)).receipts.length, 3);
    await financial.changeRequirement(task.id, { item: 'invoice', required: true, reason: '测试客户需要发票' });
    assert.equal((await financial.list({})).total, 1);
    for (const id of [outstanding.id, finalReceipt.id]) {
      const saved = await db.payment.findUniqueOrThrow({ where: { id } });
      await financial.invoice(id, { ...data, version: saved.version, invoiceNo: key() });
    }
    filePaths.push(...(await financial.detail(task.id)).receipts.filter(r => r.id !== receipt.id).flatMap(r => r.invoiceFiles.map(f => f.id)));
    assert.equal((await financial.list({})).total, 0);
    await db.payment.update({ where: { id: receipt.id }, data: { invoiceFiles: [] } });
    const historical = await financial.detail(task.id);
    assert.equal(historical.progress.missingInvoiceFiles, true);
    assert.equal(historical.progress.needsInvoice, false);
    assert.equal((await financial.list({})).total, 1);
    const version = historical.receipts.find(r => r.id === receipt.id)!.version;
    await assert.rejects(financial.invoice(receipt.id, { ...data, version, invoiceNo: 'OTHER' }), /原发票号码/);
    await financial.invoice(receipt.id, { ...data, version });
    filePaths.push(...(await financial.detail(task.id)).receipts.find(r => r.id === receipt.id)!.invoiceFiles.map(f => f.id));
    assert.equal((await financial.list({})).total, 0);
    assert.equal(await db.operationLog.count({ where: { targetId: task.id, action: 'CASE_FINANCE_REQUIREMENT' } }), 2);
    await db.userRole.updateMany({ where: { userId: finance.userId }, data: { revokedAt: new Date(), revokedByUserId: admin.userId, revokeReason: '隔离测试撤销财务人员读取权限' } });
    await assert.rejects(financial.detail(task.id));
    await assert.rejects(financial.file(receipt.id, invoice.invoiceFiles[0].id));
    assert.equal(await db.contract.count(), 0);
  } finally {
    for (const file of filePaths) await fs.rm(path.join(process.cwd(), 'var/storage/case-files', file), { force: true });
    await clearTestApplicationData(db); await db.$disconnect();
  }
});

test('contract progress accounts for legacy invoices, executed refunds and an explicit zero-fee decision', async () => {
  const db = createTestPrisma();
  try {
    await clearTestApplicationData(db);
    const actor = await db.user.create({ data: { username: 'case-finance-progress', password: 'unused' } });
    const role = await db.role.create({ data: { name: '财务测试管理员', code: 'SYSTEM_SUPER_ADMIN', type: 'SYSTEM',
      permissions: { create: PERMISSION_CATALOG.filter(p =>
        ['payment.read', 'payment.create', 'payment.confirm', 'invoice.create', 'invoice.complete'].includes(p.code))
        .map(p => ({ permissionId: p.id })) } } });
    await db.userRole.create({ data: { userId: actor.id, roleId: role.id, validFrom: new Date(0) } });
    const financeActor = await new AuthorizationContextLoader(db).load(actor.id);
    const finance = new CaseFinanceService(db, financeActor);
    const customer = await db.customer.create({ data: { customerNo: key(), name: '合成客户', phone: '0', phoneHash: key(), createdBy: actor.id } });
    const contract = await db.contract.create({ data: { contractNo: key(), contractType: 'FORMAL',
      title: '合成合同', customerId: customer.id, amount: 45000, createdBy: actor.id } });
    async function task(amount: number, contractId?: string) {
      const row = await db.case.create({ data: { caseNo: key(), title: '合成案件', caseType: '民事',
        status: 'ACCEPTED', customerId: customer.id, contractId } });
      const registration = await db.caseRegistration.create({ data: { caseId: row.id, tableId: key(),
        caseVersion: 1, recordVersion: 1, submittedBy: actor.id, reviewerId: actor.id, status: 'APPROVED' } });
      return db.caseFinanceTask.create({ data: { caseId: row.id, registrationId: registration.id, caseNo: row.caseNo,
        customerId: customer.id, customerName: customer.name, createdBy: actor.id, amount, snapshot: {} } });
    }
    const contracted = await task(45000, contract.id);
    const payment = await db.payment.create({ data: { paymentNo: key(), contractId: contract.id, customerId: customer.id,
      caseId: contracted.caseId, createdBy: actor.id, status: 'CONFIRMED', amount: 45000 } });
    const invoice = await db.invoiceRequest.create({ data: { requestNo: key(), contractId: contract.id,
      customerId: customer.id, createdBy: actor.id, status: 'COMPLETED', amount: 45000, invoiceNo: key() } });
    await db.refundRequest.create({ data: { requestNo: key(), type: 'REFUND', contractId: contract.id,
      paymentId: payment.id, customerId: customer.id, amount: 20000, actualAmount: 20000,
      reason: '合成退款', status: 'EXECUTED', createdBy: actor.id } });
    const [pending] = (await caseFinancePage(db, [contracted.id], 'pending')).items;
    assert.equal(pending.progress.confirmed, '45000.00');
    assert.equal(pending.progress.invoiceTarget, '25000.00');
    assert.equal(pending.progress.issued, '45000.00');
    assert.equal(pending.progress.needsCollection, false);
    assert.equal(pending.progress.missingInvoiceFiles, true);
    await db.invoiceFile.create({ data: { invoiceRequestId: invoice.id, fileName: '合成发票.pdf', sha256: key(),
      bytes: Buffer.from('synthetic') } });
    assert.equal((await caseFinancePage(db, [contracted.id], 'completed')).total, 1);
    await db.payment.update({ where: { id: payment.id }, data: { status: 'VOIDED' } });
    assert.equal((await caseFinancePage(db, [contracted.id], 'pending')).total, 1);

    const signed = await db.contract.create({ data: { contractNo: key(), contractType: 'FORMAL',
      title: '合成三千元合同', customerId: customer.id, amount: 3000, status: 'SIGNED', createdBy: actor.id } });
    const handoff = await task(3000, signed.id);
    const query = { keyword: handoff.caseNo };
    assert.equal((await finance.list(query)).items[0]?.progress.needsCollection, true);
    assert.equal((await finance.list({ ...query, view: 'completed' })).total, 0);
    const receivables = new ReceivableService(db, { actorUserId: actor.id }, financeActor);
    const receipt = await receivables.createPayment({
      contractId: signed.id, amount: '3000.00', paidAt: '2026-11-30T00:00:00.000Z',
    });
    assert.equal((await finance.list(query)).items[0]?.progress.pendingReceipt, true);
    await receivables.confirmPayment(receipt.id, {});
    assert.equal((await finance.list(query)).items[0]?.progress.needsInvoice, true);
    const reviewer = await createInvoiceReviewerFixture(db);
    const issuer = new InvoiceService(db, { actorUserId: actor.id }, financeActor);
    const approver = new InvoiceService(db, { actorUserId: reviewer.id }, {
      ...financeActor, userId: reviewer.id, isSystemAdmin: false, isSystemSuperAdmin: false,
      permissionCodes: [], grants: [],
    });
    const request = await issuer.createInvoice({ reviewerId: reviewer.id, contractId: signed.id, amount: '3000.00' });
    await approver.approveInvoice(request.id, {});
    assert.equal((await finance.list(query)).items[0]?.progress.pendingInvoice, true);
    await issuer.completeInvoice(request.id, { invoiceNo: key(), attachments: [issuedInvoiceFixture] });
    assert.equal((await finance.list(query)).total, 0);
    assert.equal((await finance.list({ ...query, view: 'completed' })).items[0]?.id, handoff.id);

    const free = await task(0);
    assert.equal((await finance.detail(free.id)).progress.completed, false);
    await finance.changeRequirement(free.id, { item: 'collection', required: false, reason: '测试公益案件免收费' });
    await finance.changeRequirement(free.id, { item: 'invoice', required: false, reason: '测试无需开票' });
    assert.equal((await finance.list({ view: 'completed', keyword: free.caseNo })).total, 1);
    await db.caseFinanceTask.update({ where: { id: free.id }, data: { amount: 300 } });
    assert.equal((await finance.detail(free.id)).progress.needsCollection, true);
    await db.payment.create({ data: { paymentNo: key(), customerId: customer.id, caseId: free.caseId, financeTaskId: free.id,
      createdBy: actor.id, status: 'CONFIRMED', amount: 300 } });
    assert.equal((await finance.detail(free.id)).progress.needsInvoice, true);
  } finally {
    await clearTestApplicationData(db); await db.$disconnect();
  }
});
