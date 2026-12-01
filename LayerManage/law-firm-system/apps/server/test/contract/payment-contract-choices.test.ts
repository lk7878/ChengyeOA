import assert from 'node:assert/strict';
import test from 'node:test';
import { financeContractChoices, paymentContractChoices } from '../../app/application/contract/payment-contract-choices';
import { ReceivableService } from '../../app/application/contract/receivable-service';
import { AuthorizationContext } from '../../app/application/authorization/authorization-service';
import { PermissionCode } from '../../app/domain/authorization/authorization-types';
import { clearTestApplicationData, createTestPrisma } from '../helpers/test-database';

test('receipt candidates search business identifiers and use the same finance scope as saving', async () => {
  const db = createTestPrisma();
  try {
    await clearTestApplicationData(db);
    const user = await db.user.create({ data: { username: 'payment-picker', password: 'unused' } });
    const codes: PermissionCode[] = ['payment.create'];
    const actor: AuthorizationContext = { userId: user.id, employeeId: null, isSystemAdmin: false, isSystemSuperAdmin: false,
      permissionCodes: codes, evaluatedAt: new Date(), fieldRules: [], grants: codes.map(code => ({ sourceType: 'ROLE', sourceId: 'test', permissionCode: code, resource: code.split('.')[0], scopeIds: ['ALL'], validUntil: null })) };
    const customer = await db.customer.create({ data: { customerNo: 'CU-PICK', name: '准确客户', phone: '0', phoneHash: '0', createdBy: user.id } });
    const org = await db.organization.create({ data: { id: '4c494d86-b8ae-4df2-ac95-0f14f6f8ceaa', name: '其他组织', code: 'PICK', type: 'DEPARTMENT', path: '/4c494d86-b8ae-4df2-ac95-0f14f6f8ceaa' } });
    const contracts = [];
    for (let i = 0; i < 23; i++) contracts.push(await db.contract.create({ data: { contractType: 'FORMAL', contractNo: `REAL-${String(i).padStart(2, '0')}`, title: `历史编号-${i}`, customerId: customer.id, createdBy: user.id, amount: '100.01', status: i === 22 ? 'PENDING_SIGN' : 'EFFECTIVE', branchId: org.id } }));
    const caseRow = await db.case.create({ data: { caseNo: 'CASE-EXACT', title: '关联案由', caseType: '民事', customerId: customer.id, contractId: contracts[0].id, createdBy: user.id } });
    const query = (keyword = '', page = 1, ctx = actor, id?: string) => paymentContractChoices(db, ctx, { keyword, page, id });
    assert.equal((await query()).total, 22);
    assert.equal((await query('', 2)).list.length, 2);
    assert.equal((await query('准确客户')).total, 22);
    const match = (await query('CASE-EXACT')).list[0];
    assert.equal(match.id, contracts[0].id);
    assert.equal(match.label, 'REAL-00｜准确客户｜CASE-EXACT');
    assert.equal(match.amount, '100.01');
    assert.equal(match.organizationName, '其他组织');
    assert.equal((await query('关联案由')).total, 0);
    assert.equal((await query('历史编号-0')).total, 0);
    assert.equal((await query('', 1, actor, contracts[22].id)).total, 0);
    assert.equal((await query('CASE-EXACT')).total, 1, 'case summary requires no full case permission');
    assert.equal(Object.hasOwn(match, 'caseTitle'), false);
    const single: AuthorizationContext = { ...actor, permissionCodes: [...codes, 'contract.read'], grants: [...actor.grants, {
      sourceType: 'CONTRACT_READ_GRANT', sourceId: contracts[0].id, permissionCode: 'contract.read', resource: 'contract', scopeIds: [], validUntil: null,
    }] };
    assert.equal((await query('', 1, single)).total, 22, 'single-contract full-read grant does not restrict financial summaries');
    const denied = { ...actor, grants: actor.grants.map(g => g.permissionCode === 'payment.create' ? { ...g, scopeIds: [] } : g) };
    assert.equal((await query('', 1, denied)).total, 0);
    const service = (ctx: AuthorizationContext) => new ReceivableService(db, { actorUserId: user.id }, ctx);
    await assert.rejects(service(denied).createPayment({ contractId: contracts[0].id, amount: '1', paidAt: '2026-11-26T00:00:00.000Z' }), { code: 'CONTRACT_NOT_FOUND' });
    assert.ok((await service(single).createPayment({ contractId: contracts[1].id, amount: '1', paidAt: '2026-11-26T00:00:00.000Z' })).id);
    await assert.rejects(service(actor).createPayment({ contractId: contracts[22].id, amount: '1', paidAt: '2026-11-26T00:00:00.000Z' }), { code: 'CONTRACT_STATE_TRANSITION_INVALID' });
    const saved = await service(single).createPayment({ contractId: contracts[0].id, amount: '1', paidAt: '2026-11-26T00:00:00.000Z' });
    assert.equal(saved.contractId, contracts[0].id);
    await db.contract.update({ where: { id: contracts[0].id }, data: { amount: 0, sourceType: 'CASE', terms: JSON.stringify({ fixedAgencyFee: '45000.00' }) } });
    await db.case.update({ where: { id: caseRow.id }, data: { intakeData: { fixedAgencyFee: '46000.00' } } });
    await db.payment.update({ where: { id: saved.id }, data: { amount: 45000 } });
    await db.payment.create({ data: { paymentNo: 'VOID-EXCLUDED', contractId: contracts[0].id, customerId: customer.id, amount: 99, status: 'VOIDED', createdBy: user.id } });
    const pending = (await query('CASE-EXACT')).list[0];
    assert.equal(pending.receivedAmount, '0.00'); assert.equal(pending.pendingAmount, '45000.00');
    assert.equal(pending.amount, '0.00'); assert.equal(pending.outstandingAmount, '0.00');
    assert.equal(pending.registeredAmount, '46000.00'); assert.equal(pending.amountMismatch, true);
    assert.equal(pending.registeredAmountSource, 'CASE_INTAKE');
    assert.equal('intakeData' in pending, false);
    assert.equal((await db.payment.findUniqueOrThrow({ where: { id: saved.id } })).status, 'PENDING');
    const invoiceActor: AuthorizationContext = { ...actor, permissionCodes: ['invoice.create'], grants: actor.grants.map(g => ({ ...g, permissionCode: 'invoice.create', resource: 'invoice' })) };
    const invoiceChoice = async () => (await financeContractChoices(db, invoiceActor, { id: contracts[0].id, keyword: '', page: 1 }, 'invoice.create')).list[0];
    assert.equal((await invoiceChoice()).pendingAmount, '45000.00');
    assert.equal((await invoiceChoice()).registeredAmount, '46000.00');
    await db.case.update({ where: { id: caseRow.id }, data: { intakeData: { fixedAgencyFee: '0.00' } } });
    assert.equal((await invoiceChoice()).registeredAmount, '0.00');
    assert.equal((await invoiceChoice()).amountMismatch, false);
    await db.case.update({ where: { id: caseRow.id }, data: { intakeData: {} } });
    assert.equal((await invoiceChoice()).registeredAmount, undefined, 'a cleared current fee is not replaced by the prior contract snapshot');
    await db.case.update({ where: { id: caseRow.id }, data: { contractId: null } });
    assert.equal((await invoiceChoice()).registeredAmount, '45000.00');
    assert.equal((await invoiceChoice()).registeredAmountSource, 'CONTRACT_SNAPSHOT');
    await db.contract.update({ where: { id: contracts[0].id }, data: { status: 'TERMINATED' } });
    assert.equal((await query('', 1, single)).total, 21);
    await assert.rejects(service(single).createPayment({ contractId: contracts[0].id, amount: '1', paidAt: '2026-11-26T00:00:00.000Z' }), { code: 'CONTRACT_STATE_TRANSITION_INVALID' });
    assert.equal((await db.contract.findUniqueOrThrow({ where: { id: contracts[0].id } })).title, '历史编号-0');
  } finally { await clearTestApplicationData(db); await db.$disconnect(); }
});
