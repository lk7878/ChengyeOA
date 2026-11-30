import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { randomUUID as key } from 'node:crypto';
import { createTestPrisma, clearTestApplicationData } from '../helpers/test-database';

test('financial case column migration preserves custom views, field identities, extension values and real business amounts', async () => {
  const db = createTestPrisma();
  try {
    await clearTestApplicationData(db);
    const user = await db.user.create({ data: { username: key(), password: 'unused' } });
    const orgId = key();
    await db.organization.create({ data: { id: orgId, name: '合成所', code: key(), type: 'FIRM', path: '/' + orgId } });
    const ws = await db.collabWorkspace.create({ data: { name: '合成财务', organizationId: orgId, ownerId: user.id } });
    const base = await db.collabBase.create({ data: { name: '合成工作表', workspaceId: ws.id } });
    const customer = await db.customer.create({ data: { customerNo: key(), name: '合成客户', phone: '0', phoneHash: '0', createdBy: user.id } });
    const contract = await db.contract.create({ data: { contractNo: 'SYNTHETIC-UNCHANGED', title: '合成合同', contractType: 'FORMAL', customerId: customer.id, amount: 0, createdBy: user.id } });
    const payment = await db.payment.create({ data: { paymentNo: key(), contractId: contract.id, customerId: customer.id, amount: 45000, status: 'PENDING', createdBy: user.id } });
    const fixtures = [];
    for (const source of ['PAYMENTS', 'INVOICES']) {
      const table = await db.collabTable.create({ data: { baseId: base.id, name: source, source, createdBy: user.id, schemaVersion: 7 } });
      const field = await db.collabField.create({ data: { tableId: table.id, name: '保留说明', type: 'TEXT', position: 9 } });
      const config = { visibleFields: [field.id], filter: { fieldId: field.id, operator: 'contains', value: '保留' }, widths: { [field.id]: 240 }, sorts: [{ fieldId: field.id, direction: 'asc' }] };
      const view = await db.collabView.create({ data: { tableId: table.id, name: '个人自定义视图', ownerId: user.id, config, version: 4 } });
      await db.collabExtension.create({ data: { tableId: table.id, recordId: payment.id, values: { [field.id]: '保留原文' }, updatedBy: user.id } });
      fixtures.push({ table, field, view, config });
    }
    const sql = await readFile('prisma/migrations/20261201010000_finance_case_fields/migration.sql', 'utf8');
    await db.$transaction(async tx => { for (const statement of sql.split(';').filter(s => s.trim())) await tx.$executeRawUnsafe(statement); });
    for (const { table, field, view, config } of fixtures) {
      const newField = await db.collabField.findUniqueOrThrow({ where: { id: 'finance-case:' + table.id } });
      assert.equal(newField.name, '案件编号'); assert.equal((newField.options as { businessKey: string }).businessKey, 'caseId');
      assert.equal((await db.collabField.findUniqueOrThrow({ where: { id: field.id } })).name, '保留说明');
      const after = await db.collabView.findUniqueOrThrow({ where: { id: view.id } });
      assert.deepEqual(after.config, { ...config, visibleFields: [...config.visibleFields, newField.id] });
      assert.equal(after.version, 5);
      assert.equal((await db.collabTable.findUniqueOrThrow({ where: { id: table.id } })).schemaVersion, 8);
      assert.deepEqual((await db.collabExtension.findFirstOrThrow({ where: { tableId: table.id } })).values, { [field.id]: '保留原文' });
    }
    assert.equal((await db.payment.findUniqueOrThrow({ where: { id: payment.id } })).status, 'PENDING');
    assert.equal((await db.payment.findUniqueOrThrow({ where: { id: payment.id } })).amount.toFixed(2), '45000.00');
    assert.equal((await db.contract.findUniqueOrThrow({ where: { id: contract.id } })).amount.toFixed(2), '0.00');
  } finally { await clearTestApplicationData(db); await db.$disconnect(); }
});
