import { createInvoiceReviewerFixture } from '../helpers/invoice-reviewer';
import assert from 'node:assert/strict';
import test from 'node:test';
import { randomUUID } from 'node:crypto';
import { clearTestApplicationData, createTestPrisma } from '../helpers/test-database';
import { financeContractChoices } from '../../app/application/contract/payment-contract-choices';
import { AuthorizationContextLoader } from '../../app/application/authorization/authorization-context-loader';
import { ReceivableService } from '../../app/application/contract/receivable-service';
import { InvoiceService } from '../../app/application/finance/invoice-service';
import { ContractService } from '../../app/application/contract/contract-service';
import { PERMISSION_CATALOG } from '../../app/domain/authorization/permission-catalog';

for (const mode of ['role', 'worksheet'] as const) test(`finance ${mode} grant automatically reads only scoped summaries, creates receipts/invoices and revokes immediately`, async () => {
  const db = createTestPrisma();
  try {
    await clearTestApplicationData(db);
    const org = randomUUID(), child = randomUUID(), outside = randomUUID();
    await db.organization.createMany({ data: [
      { id: org, code: 'HQ', name: '总所', type: 'FIRM', path: '/' + org },
      { id: child, code: 'CHILD', name: '下属部门', type: 'DEPARTMENT', level: 2, parentId: org, path: `/${org}/${child}` },
      { id: outside, code: 'OTHER', name: '其他所', type: 'FIRM', path: '/' + outside },
    ] });
    const user = await db.user.create({ data: { username: 'summary-finance', password: 'unused' } });
    const owner = await db.user.create({ data: { username: 'original-owner', password: 'unused' } });
    const permissions = ['payment.read', 'payment.create', 'invoice.read', 'invoice.create'];
    const role = await db.role.create({ data: { code: 'FINANCE-SUMMARY', name: '财务', type: 'BUSINESS',
      permissions: { create: PERMISSION_CATALOG.filter(p => mode === 'role' && permissions.includes(p.code)).map(p => ({ permissionId: p.id })) } } });
    const scope = await db.dataScope.create({ data: { name: '总所及下属部门', scopeType: 'ORG', organizationId: org, includeDescendants: true } });
    for (const resource of ['payment', 'invoice']) await db.roleDataScope.create({ data: { roleId: role.id, resource, dataScopeId: scope.id } });
    await db.userRole.create({ data: { userId: user.id, roleId: role.id, validFrom: new Date(0) } });
    if (mode === 'worksheet') {
      const { defaultRule } = await import('../../app/application/collaboration/worksheet-roles');
      const workspace = await db.collabWorkspace.create({ data: { name: '财务工作区', organizationId: org, ownerId: owner.id } });
      const base = await db.collabBase.create({ data: { name: '财务', workspaceId: workspace.id } });
      for (const source of ['PAYMENTS', 'INVOICES']) {
        const table = await db.collabTable.create({ data: { name: source, baseId: base.id, source, createdBy: owner.id } });
        await db.worksheetRolePolicy.create({ data: { tableId: table.id, rules: { [role.id]: { ...defaultRule('MANAGER'), business: {
          permissions: permissions.filter(p => p.startsWith(source === 'PAYMENTS' ? 'payment.' : 'invoice.')), scopeIds: [scope.id],
        } } } } });
      }
      // Deliberately no workspace membership: financial authorization is sufficient.
    }
    const loader = new AuthorizationContextLoader(db), actor = await loader.load(user.id);
    assert.ok(!actor.permissionCodes.includes('contract.read'));
    assert.ok(!actor.permissionCodes.includes('case.read'));
    const customer = await db.customer.create({ data: { customerNo: 'SUMMARY-CU', name: '测试付款人', phone: '0', phoneHash: 'summary', createdBy: owner.id } });
    const contracts = [];
    for (const [i, branchId] of [org, child, outside].entries()) {
      const contract = await db.contract.create({ data: { contractNo: `SUMMARY-${i}`, contractType: 'FORMAL', title: '不应泄露的合同标题', terms: '秘密条款', paymentTerms: '分期付款', amount: '1000', receivedAmount: '0', status: 'EFFECTIVE', branchId, customerId: customer.id, createdBy: owner.id } });
      await db.case.create({ data: { caseNo: `CASE-SUMMARY-${i}`, title: '不应泄露的案情', caseType: '民事', customerId: customer.id, contractId: contract.id, createdBy: owner.id, branchId } });
      contracts.push(contract);
    }
    for (const permission of ['payment.read', 'payment.create', 'invoice.read', 'invoice.create'] as const) {
      const result = await financeContractChoices(db, actor, { page: 1, keyword: '' }, permission);
      assert.equal(result.total, 2);
      assert.equal((await financeContractChoices(db, actor, { page: 1, keyword: '', id: contracts[2].id }, permission)).total, 0);
      const encoded = JSON.stringify(result);
      for (const secret of ['秘密条款', '不应泄露', 'phoneHash', 'attachments', 'createdBy']) assert.ok(!encoded.includes(secret));
    }
    assert.equal((await financeContractChoices(db, actor, { page: 1, keyword: 'CASE-SUMMARY-1' }, 'payment.create')).total, 1);
    const audit = { actorUserId: user.id };
    await assert.rejects(new ContractService(db, audit, actor).getContract(contracts[0].id), { code: 'PERMISSION_DENIED' });
    const payment = new ReceivableService(db, audit, actor), invoice = new InvoiceService(db, audit, actor);
    const paid = await payment.createPayment({ contractId: contracts[1].id, caseNo: 'CASE-SUMMARY-1', amount: '10.00', paidAt: '2026-11-30T00:00:00.000Z' });
    assert.equal(paid.status, 'PENDING');
    const { id: reviewerId } = await createInvoiceReviewerFixture(db);
    assert.equal((await invoice.createInvoice({ reviewerId, contractId: contracts[1].id, caseNo: 'CASE-SUMMARY-1', amount: '10.00' })).status, 'PENDING');
    await assert.rejects(payment.createPayment({ contractId: contracts[2].id, amount: '10.00', paidAt: '2026-11-30T00:00:00.000Z' }), { code: 'CONTRACT_NOT_FOUND' });
    await assert.rejects(invoice.createInvoice({ reviewerId, contractId: contracts[2].id, amount: '10.00' }), { code: 'CONTRACT_NOT_FOUND' });
    await assert.rejects(payment.createPayment({ contractId: contracts[0].id, caseNo: 'CASE-SUMMARY-1', amount: '10.00', paidAt: '2026-11-30T00:00:00.000Z' }), { code: 'FINANCE_CASE_MISMATCH' });
    const reader = { ...actor, permissionCodes: actor.permissionCodes.filter(p => !p.endsWith('.create')), grants: actor.grants.filter(g => !g.permissionCode.endsWith('.create')) };
    assert.equal((await financeContractChoices(db, reader, { page: 1, keyword: '' }, 'payment.read')).total, 2);
    await assert.rejects(financeContractChoices(db, reader, { page: 1, keyword: '' }, 'payment.create'), { code: 'PERMISSION_DENIED' });
    await assert.rejects(new ReceivableService(db, audit, reader).createPayment({ contractId: contracts[0].id, amount: '10.00' }), { code: 'PERMISSION_DENIED' });
    await db.userRole.deleteMany({ where: { userId: user.id } });
    const revoked = await loader.load(user.id);
    await assert.rejects(financeContractChoices(db, revoked, { page: 1, keyword: '' }, 'payment.read'), { code: 'PERMISSION_DENIED' });
    assert.equal(await db.contractReadGrant.count(), 0);
    assert.equal((await db.contract.findUniqueOrThrow({ where: { id: contracts[0].id } })).contractNo, 'SUMMARY-0');
  } finally { await clearTestApplicationData(db); await db.$disconnect(); }
});
