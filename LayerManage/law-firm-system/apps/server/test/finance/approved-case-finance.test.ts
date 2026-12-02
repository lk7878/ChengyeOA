import { createInvoiceReviewerFixture, issuedInvoiceFixture } from '../helpers/invoice-reviewer';
import { financeCaseChoices } from '../../app/application/finance/finance-case-choices';
import assert from 'node:assert/strict';
import test from 'node:test';
import { randomUUID } from 'node:crypto';
import { createTestPrisma, clearTestApplicationData } from '../helpers/test-database';
import { AuthorizationContext } from '../../app/application/authorization/authorization-service';
import { financeContractChoices } from '../../app/application/contract/payment-contract-choices';
import { ReceivableService } from '../../app/application/contract/receivable-service';
import { InvoiceService } from '../../app/application/finance/invoice-service';
import { WorksheetFinance } from '../../app/application/finance/worksheet-finance';
import { correctLegacyCaseContractAmount } from '../../app/application/contract/contract-amount-correction';

test('approved case permits finance before signature, with scope, state, confirmation and amount safeguards', async () => {
  const db = createTestPrisma();
  try {
    await clearTestApplicationData(db);
    const user = await db.user.create({ data: { username: 'approved-finance-test', password: 'unused' } });
    const permissionCodes: AuthorizationContext['permissionCodes'] = ['payment.create', 'payment.read', 'payment.confirm', 'invoice.create', 'invoice.read', 'invoice.approve', 'invoice.complete'];
    const actor: AuthorizationContext = { userId: user.id, employeeId: null, isSystemAdmin: false, isSystemSuperAdmin: false,
      permissionCodes, evaluatedAt: new Date(), fieldRules: [], grants: permissionCodes.map(permissionCode => ({ sourceType: 'ROLE', sourceId: 'test', permissionCode, resource: permissionCode.split('.')[0], scopeIds: ['ALL'], validUntil: null })) };
    const customer = await db.customer.create({ data: { customerNo: 'FINANCE-TEST', name: '合成客户', phone: '0', phoneHash: '0', createdBy: user.id } });
    const contract = await db.contract.create({ data: { contractNo: 'TEST-MS260001', title: '合成合同', contractType: 'FORMAL', sourceType: 'CASE', amount: '1000', customerId: customer.id, createdBy: user.id, status: 'PENDING_SIGN' } });
    const row = await db.case.create({ data: { caseNo: 'TEST-APPROVED', title: '合成案件', caseType: '民事', customerId: customer.id, contractId: contract.id, status: 'ACCEPTED', createdBy: user.id } });
    const registration = await db.caseRegistration.create({ data: { caseId: row.id, tableId: randomUUID(), caseVersion: 1, recordVersion: 1, submittedBy: user.id, reviewerId: user.id, status: 'PENDING' } });
    const payment = new ReceivableService(db, { actorUserId: user.id }, actor);
    const reviewer = await createInvoiceReviewerFixture(db);
    const reviewerId = reviewer.id;
    const invoice = new InvoiceService(db, { actorUserId: user.id }, actor);
    const invoiceReview = new InvoiceService(db, { actorUserId: reviewerId }, {
      ...actor, userId: reviewerId, grants: [], permissionCodes: [],
    });
    const input = { contractId: contract.id, amount: '100', paidAt: '2026-11-30T00:00:00.000Z' };
    const choices = (ctx = actor, permission: 'payment.create' | 'invoice.create' = 'payment.create') => financeContractChoices(db, ctx, { id: contract.id, page: 1, keyword: '' }, permission);
    assert.equal((await choices()).unavailableReason, 'BUSINESS_STATE');
    await assert.rejects(payment.createPayment(input), { code: 'CONTRACT_STATE_TRANSITION_INVALID' });
    await assert.rejects(invoice.createInvoice({ reviewerId, contractId: contract.id, amount: '100' }), { code: 'CONTRACT_STATE_TRANSITION_INVALID' });
    await db.caseRegistration.update({ where: { id: registration.id }, data: { status: 'APPROVED' } });
    await db.contract.update({ where: { id: contract.id }, data: { amount: 0 } });
    await assert.rejects(payment.createPayment(input), { code: 'PAYMENT_CONTRACT_AMOUNT_INVALID' });
    await assert.rejects(invoice.createInvoice({ reviewerId, contractId: contract.id, amount: '100' }), { code: 'PAYMENT_CONTRACT_AMOUNT_INVALID' });
    assert.equal(await db.payment.count(), 0);
    assert.equal(await db.invoiceRequest.count(), 0);
    await db.contract.update({ where: { id: contract.id }, data: { amount: 1000 } });
    for (const permission of ['payment.create', 'invoice.create'] as const) {
      const available = await choices(actor, permission);
      assert.equal(available.total, 1);
      assert.equal(available.list[0].status, 'PENDING_SIGN');
      assert.equal(available.unavailableReason, undefined);
    }
    const denied = { ...actor, grants: actor.grants.map(g => ({ ...g, scopeIds: [] })) };
    assert.equal((await choices(denied)).unavailableReason, 'NOT_ACCESSIBLE');
    await assert.rejects(new ReceivableService(db, { actorUserId: user.id }, denied).createPayment(input), { code: 'CONTRACT_NOT_FOUND' });
    await assert.rejects(new InvoiceService(db, { actorUserId: user.id }, denied).createInvoice({ reviewerId, contractId: contract.id, amount: '100' }), { code: 'CONTRACT_NOT_FOUND' });
    const caseChoices = await financeCaseChoices(db, actor, { page: 1, keyword: String(row.contractDisplayId).padStart(3, '0') }, 'payment.create');
    assert.equal(caseChoices.list[0].id, row.id);
    assert.equal('title' in caseChoices.list[0], false);
    assert.equal((await financeCaseChoices(db, denied, { page: 1, keyword: '' }, 'payment.create')).total, 0);
    await assert.rejects(payment.createPayment({ ...input, caseId: randomUUID() }), { code: 'FINANCE_CASE_MISMATCH' });
    await assert.rejects(invoice.createInvoice({ reviewerId, contractId: contract.id, caseId: randomUUID(), amount: '100' }), { code: 'FINANCE_CASE_MISMATCH' });
    const receipt = await payment.createPayment({ ...input, caseId: row.id });
    assert.equal((await db.payment.findUniqueOrThrow({ where: { id: receipt.id } })).caseId, row.id);
    assert.equal(receipt.status, 'PENDING');
    assert.equal((await db.contract.findUniqueOrThrow({ where: { id: contract.id } })).receivedAmount.toFixed(2), '0.00');
    const confirmed = await payment.confirmPayment(receipt.id, {});
    assert.equal(confirmed.status, 'CONFIRMED');
    const worksheet = new WorksheetFinance(db, actor);
    await db.$transaction(tx => worksheet.payment(tx, receipt.id, confirmed.version, { amount: '120' }, 'edit'));
    assert.equal((await db.contract.findUniqueOrThrow({ where: { id: contract.id } })).receivedAmount.toFixed(2), '120.00');
    const excess = await payment.createPayment({ ...input, amount: '1000' });
    await assert.rejects(payment.confirmPayment(excess.id, {}), { code: 'PAYMENT_AMOUNT_EXCEEDED' });
    assert.equal((await db.payment.findUniqueOrThrow({ where: { id: excess.id } })).status, 'PENDING');
    const issued = await invoice.createInvoice({ reviewerId, contractId: contract.id, caseId: row.id, amount: '100' });
    assert.equal((await db.invoiceRequest.findUniqueOrThrow({ where: { id: issued.id } })).caseId, row.id);
    await invoiceReview.approveInvoice(issued.id, {});
    assert.equal((await invoice.completeInvoice(issued.id, { invoiceNo: 'SYNTHETIC-001', attachments: [issuedInvoiceFixture] })).status, 'COMPLETED');
    await assert.rejects(invoice.createInvoice({ reviewerId, contractId: contract.id, amount: '1000' }), { code: 'INVOICE_AMOUNT_EXCEEDED' });
    const awaitingInvoice = await invoice.createInvoice({ reviewerId, contractId: contract.id, amount: '10' });
    for (const status of ['DRAFT', 'PENDING_APPROVAL', 'VOID', 'TERMINATED']) {
      await db.contract.update({ where: { id: contract.id }, data: { status } });
      assert.equal((await choices()).unavailableReason, 'BUSINESS_STATE');
      await assert.rejects(payment.createPayment(input), { code: 'CONTRACT_STATE_TRANSITION_INVALID' });
      await assert.rejects(invoice.createInvoice({ reviewerId, contractId: contract.id, amount: '10' }), { code: 'CONTRACT_STATE_TRANSITION_INVALID' });
      await assert.rejects(invoiceReview.approveInvoice(awaitingInvoice.id, {}), { code: 'CONTRACT_STATE_TRANSITION_INVALID' });
    }
    await db.contract.update({ where: { id: contract.id }, data: { status: 'PENDING_SIGN' } });
    await db.case.update({ where: { id: row.id }, data: { deletedAt: new Date() } });
    assert.equal((await choices()).total, 0);
    await assert.rejects(payment.createPayment(input), { code: 'CONTRACT_STATE_TRANSITION_INVALID' });
    await db.case.update({ where: { id: row.id }, data: { deletedAt: null, status: 'PENDING' } });
    assert.equal((await choices()).total, 0);
  } finally { await clearTestApplicationData(db); await db.$disconnect(); }
});

test('legacy correction repairs a verified 3000 contract once and preserves financial source records', async () => {
  const db = createTestPrisma();
  try {
    await clearTestApplicationData(db);
    const user = await db.user.create({ data: { username: 'amount-correction-test', password: 'unused' } });
    const customer = await db.customer.create({ data: { customerNo: randomUUID(), name: '合成客户', phone: '0',
      phoneHash: randomUUID(), createdBy: user.id } });
    const intake = { fixedAgencyFee: '3000.00', baseAgencyFee: '3000.00' };
    const matter = await db.case.create({ data: { caseNo: randomUUID(), title: '合成案件', caseType: '民事',
      status: 'ACCEPTED', intakeData: intake, customerId: customer.id } });
    const contract = await db.contract.create({ data: { contractNo: randomUUID(), title: '合成合同', contractType: 'FORMAL',
      status: 'SIGNED', sourceType: 'CASE', sourceId: matter.id, amount: 0, terms: JSON.stringify(intake),
      customerId: customer.id, createdBy: user.id } });
    await db.case.update({ where: { id: matter.id }, data: { contractId: contract.id } });
    const registration = await db.caseRegistration.create({ data: { caseId: matter.id, caseVersion: 1, recordVersion: 1,
      tableId: randomUUID(), submittedBy: user.id, reviewerId: user.id, status: 'APPROVED' } });
    const file = await db.caseFile.create({ data: { caseId: matter.id, category: '合同附件', fileName: '签署合同.pdf',
      fileType: 'application/pdf', filePath: randomUUID(), fileSize: 10, uploadedBy: user.id } });
    const seal = await db.caseSealRequest.create({ data: { contractId: contract.id, caseId: matter.id, registrationId: registration.id,
      assigneeId: user.id, submittedBy: user.id, status: 'STAMPED', snapshot: { intake }, stampedFileIds: [file.id] } });
    const operator = { origin: 'AUTHORIZED_MAINTENANCE' as const, userId: null };
    const input = { version: contract.version, amount: '3000', reason: '测试核对签署原件' };
    await assert.rejects(correctLegacyCaseContractAmount(db, contract.id, { ...input, amount: '4000' }, operator), /一致印证/);
    const zeroVerification = await db.operationLog.create({ data: {
      targetId: seal.id, targetType: 'CASE_SEAL', action: 'CASE_CONTRACT_STAMPED', newValues: JSON.stringify({ signedAmount: '0.00' }),
    } });
    await assert.rejects(correctLegacyCaseContractAmount(db, contract.id, input, operator), /盖章时已核对/);
    await db.operationLog.delete({ where: { id: zeroVerification.id } });
    const payment = await db.payment.create({ data: { paymentNo: randomUUID(), customerId: customer.id,
      contractId: contract.id, createdBy: user.id, amount: 10 } });
    await assert.rejects(correctLegacyCaseContractAmount(db, contract.id, input, operator), /已有收款/);
    await db.payment.update({ where: { id: payment.id }, data: { status: 'CANCELLED' } });
    const corrected = await correctLegacyCaseContractAmount(db, contract.id, input, operator);
    assert.equal(corrected.amount, '3000.00');
    assert.equal(corrected.changed, true);
    assert.deepEqual(await correctLegacyCaseContractAmount(db, contract.id, input, operator), { ...corrected, changed: false });
    const event = await db.operationLog.findUniqueOrThrow({ where: { id: corrected.auditId } });
    assert.equal(JSON.parse(event.oldValues!).amount, '0.00');
    assert.equal(JSON.parse(event.newValues!).amount, '3000.00');
    assert.equal(JSON.parse(event.newValues!).reason, input.reason);
    assert.equal((await db.payment.findUniqueOrThrow({ where: { id: payment.id } })).status, 'CANCELLED');
    const permissions = ['payment.create', 'invoice.create'] as const;
    const admin: AuthorizationContext = { userId: user.id, employeeId: null, isSystemAdmin: true, isSystemSuperAdmin: true,
      permissionCodes: [...permissions], fieldRules: [], evaluatedAt: new Date(),
      grants: permissions.map(permissionCode => ({ sourceType: 'ROLE', sourceId: 'test', permissionCode,
        resource: permissionCode.split('.')[0], scopeIds: ['ALL'], validUntil: null })) };
    const args = { id: contract.id, page: 1, keyword: '' };
    assert.equal((await financeContractChoices(db, admin, args, 'payment.create')).list[0].outstandingAmount, '3000.00');
    assert.equal((await financeContractChoices(db, admin, args, 'invoice.create')).list[0].remainingInvoiceAmount, '3000.00');
  } finally { await clearTestApplicationData(db); await db.$disconnect(); }
});
