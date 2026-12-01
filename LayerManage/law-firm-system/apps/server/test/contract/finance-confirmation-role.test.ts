import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID as key } from 'node:crypto';
import { configureFinanceConfirmation } from '../../scripts/system/finance-confirmation-role';
import { createTestPrisma, clearTestApplicationData } from '../helpers/test-database';
import { AuthorizationContextLoader } from '../../app/application/authorization/authorization-context-loader';
import { ReceivableService } from '../../app/application/contract/receivable-service';

test('verified branch finance role can confirm own receipts, with explicit action, audit and cross-branch denial', async () => {
  const db = createTestPrisma();
  try {
    await clearTestApplicationData(db);
    const rootId = key(), branchId = key(), foreignId = key(), deptId = key();
    await db.organization.createMany({ data: [
      { id: rootId, name: '合成机构', code: key(), type: 'FIRM', path: '/' + rootId },
      { id: branchId, name: '合成总所', code: key(), type: 'BRANCH', parentId: rootId, level: 1, path: `/${rootId}/${branchId}` },
      { id: foreignId, name: '其他分所', code: key(), type: 'BRANCH', parentId: rootId, level: 1, path: `/${rootId}/${foreignId}` },
      { id: deptId, name: '财务部', code: key(), type: 'DEPARTMENT', parentId: branchId, level: 2, path: `/${rootId}/${branchId}/${deptId}` },
    ] });
    const position = await db.position.create({ data: { name: '财务', code: key(), organizationId: deptId, categoryCode: 'FINANCE' } });
    const role = await db.role.create({ data: { name: '合成总所财务', code: key(), type: 'BUSINESS' } });
    const users = [];
    for (let i = 0; i < 2; i++) {
      const emp = await db.employee.create({ data: { name: '合成财务' + i, employeeNo: key(), phone: '0', type: 'ADMIN', status: 'FORMAL', entryDate: new Date('2020-01-01') } });
      await db.employeeAssignment.create({ data: { employeeId: emp.id, positionId: position.id, organizationId: deptId, assignmentType: 'PRIMARY', startedAt: new Date('2020-01-01') } });
      const user = await db.user.create({ data: { username: key(), password: 'unused', employeeId: emp.id } });
      await db.userRole.create({ data: { roleId: role.id, userId: user.id } }); users.push(user);
    }
    const input = { roleId: role.id, organizationId: branchId, expectedVersion: 1, expectedMemberIds: users.map(u => u.id), reason: '合成测试：已授权本所财务自行确认' };
    await assert.rejects(configureFinanceConfirmation(db, { ...input, expectedMemberIds: [users[0].id] }, true), /成员已变化/);
    await assert.rejects(configureFinanceConfirmation(db, { ...input, organizationId: foreignId }, true), /非本所/);
    await assert.rejects(configureFinanceConfirmation(db, { ...input, organizationId: rootId }, true), /总分所/);
    assert.equal((await configureFinanceConfirmation(db, input)).applied, false);
    assert.equal(await db.rolePermission.count({ where: { roleId: role.id } }), 0);
    const result = await configureFinanceConfirmation(db, input, true);
    assert.equal(result.version, 2);
    assert.equal(await db.rolePermission.count({ where: { roleId: role.id } }), 1);
    assert.equal((await configureFinanceConfirmation(db, { ...input, expectedVersion: 2 }, true)).changed, false);
    assert.equal(await db.operationLog.count({ where: { action: 'GRANT_SCOPED_PAYMENT_CONFIRM', targetId: role.id } }), 1);
    const customer = await db.customer.create({ data: { customerNo: key(), name: '合成客户', phone: '0', phoneHash: '0', createdBy: users[0].id } });
    const contract = await db.contract.create({ data: { contractNo: key(), title: '合成合同', contractType: 'FORMAL', customerId: customer.id, amount: 45000, status: 'SIGNED', branchId: deptId, createdBy: users[0].id } });
    const pending = await db.payment.create({ data: { paymentNo: key(), contractId: contract.id, customerId: customer.id, amount: 45000, createdBy: users[0].id } });
    const actor = await new AuthorizationContextLoader(db).load(users[0].id);
    assert.equal(actor.isSystemAdmin, false); assert.equal(actor.isSystemSuperAdmin, false);
    assert.ok(actor.permissionCodes.includes('payment.confirm'));
    const service = new ReceivableService(db, { actorUserId: users[0].id }, actor);
    assert.equal((await db.payment.findUniqueOrThrow({ where: { id: pending.id } })).status, 'PENDING', 'permission configuration does not confirm receipts');
    await db.contract.update({ where: { id: contract.id }, data: { branchId: foreignId } });
    await assert.rejects(service.confirmPayment(pending.id, {}), { code: 'PAYMENT_NOT_FOUND' });
    await db.contract.update({ where: { id: contract.id }, data: { branchId: deptId, amount: 0 } });
    await assert.rejects(service.confirmPayment(pending.id, {}), { code: 'PAYMENT_CONTRACT_AMOUNT_INVALID' });
    assert.equal((await db.payment.findUniqueOrThrow({ where: { id: pending.id } })).confirmedAt, null);
    assert.equal(await db.operationLog.count({ where: { action: 'PAYMENT_CONFIRM', targetId: pending.id } }), 0);
    await db.contract.update({ where: { id: contract.id }, data: { amount: 45000 } });
    const confirmed = await service.confirmPayment(pending.id, {});
    assert.equal(confirmed.status, 'CONFIRMED'); assert.equal(confirmed.confirmedBy, users[0].id); assert.ok(confirmed.confirmedAt);
    assert.equal((await db.contract.findUniqueOrThrow({ where: { id: contract.id } })).receivedAmount.toFixed(2), '45000.00');
    await service.confirmPayment(pending.id, {});
    assert.equal(await db.operationLog.count({ where: { action: 'PAYMENT_CONFIRM', targetId: pending.id } }), 1);
    const second = await new AuthorizationContextLoader(db).load(users[1].id);
    assert.ok(second.permissionCodes.includes('payment.confirm'));
    await db.userRole.updateMany({ where: { userId: users[1].id, roleId: role.id }, data: { revokedAt: new Date(), revokedByUserId: users[0].id, revokeReason: '合成测试撤销财务确认权限' } });
    assert.ok(!(await new AuthorizationContextLoader(db).load(users[1].id)).permissionCodes.includes('payment.confirm'));
  } finally { await clearTestApplicationData(db); await db.$disconnect(); }
});
