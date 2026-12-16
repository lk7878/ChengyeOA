import assert from 'node:assert/strict';
import test from 'node:test';
import { randomUUID } from 'node:crypto';
import { PrismaClient } from '@prisma/client';
import { AuthorizationContext } from '../../app/application/authorization/authorization-service';
import { FieldManagement } from '../../app/application/collaboration/field-management';
import { createTestPrisma, clearTestApplicationData } from '../helpers/test-database';
import { withFailingCollaborationOutbox } from '../helpers/collaboration-outbox-failure';

let db: PrismaClient, admin: FieldManagement, manager: FieldManagement, reader: FieldManagement;
let tableId: string, baseId: string, titleId: string;
const actor = (userId: string, superAdmin = false): AuthorizationContext => ({ userId, employeeId: null, isSystemSuperAdmin: superAdmin, isSystemAdmin: false,
  grants: [], fieldRules: [], permissionCodes: [], evaluatedAt: new Date() });
const version = async () => (await db.collabTable.findUniqueOrThrow({ where: { id: tableId } })).schemaVersion;
const add = async (name = '自定义说明') => admin.saveField(tableId, undefined, { name, type: 'TEXT', version: await version() }, randomUUID());
const change = async (id: string, action: string, extra = {}) => admin.changeField(tableId, id, { action, version: await version(), ...extra }, randomUUID());
const record = async (id: string, value: string) => admin.saveRecord(tableId, undefined, { schemaVersion: await version(), values: { [titleId]: value, [id]: value } }, randomUUID());

test.before(() => { db = createTestPrisma(); });
test.beforeEach(async () => {
  await clearTestApplicationData(db);
  const oid = randomUUID();
  const org = await db.organization.create({ data: { id: oid, code: randomUUID(), name: '字段测试', type: 'FIRM', path: '/' + oid } });
  const users = await Promise.all(['admin', 'manager', 'reader'].map(username => db.user.create({ data: { username, password: 'unused' } })));
  admin = new FieldManagement(db, actor(users[0].id, true)); manager = new FieldManagement(db, actor(users[1].id)); reader = new FieldManagement(db, actor(users[2].id));
  const workspace = await admin.createWorkspace({ name: '测试', organizationId: org.id }, randomUUID());
  await db.collabMember.createMany({ data: [ { workspaceId: workspace.id, principalId: users[1].id, role: 'MANAGER', rowScope: 'ALL' }, { workspaceId: workspace.id, principalId: users[2].id, role: 'READER', rowScope: 'ALL' } ] });
  baseId = (await admin.createBase(workspace.id, { name: '字段测试' }, randomUUID())).id;
  tableId = (await admin.createTable(baseId, { name: '通用表格' }, randomUUID())).id;
  titleId = (await admin.describe(tableId)).fields[0].id;
});
test.after(async () => { await clearTestApplicationData(db); await db.$disconnect(); });

test('table managers stop/restore fields, retaining values and keeping readers out of management', async () => {
  const f = await add(); const row = await record(f.id, '保留原值');
  await assert.rejects(reader.listFields(tableId), /COLLAB_FORBIDDEN/);
  await manager.changeField(tableId, f.id, { action: 'stop', version: await version() }, randomUUID());
  assert.equal((await admin.describe(tableId)).fields.some(field => field.id === f.id), false);
  assert.equal((await admin.listFields(tableId)).fields.find(field => field.id === f.id)?.stopped, true);
  assert.equal((await db.collabRecord.findUniqueOrThrow({ where: { id: row.id } })).values[f.id], '保留原值');
  await manager.changeField(tableId, f.id, { action: 'restore', version: await version() }, randomUUID());
  assert.ok((await admin.describe(tableId)).fields.some(field => field.id === f.id));
  assert.equal((await admin.record(tableId, row.id)).record.values[f.id], '保留原值');
});
test('restoration rejects active name collisions and stale schema versions', async () => {
  const f = await add(); await change(f.id, 'stop'); await add();
  await assert.rejects(change(f.id, 'restore'), /COLLAB_NAME_OR_ID_CONFLICT/);
  await assert.rejects(admin.changeField(tableId, f.id, { action: 'restore', version: 1 }, randomUUID()), /COLLAB_SCHEMA_CONFLICT/);
});
test('superadmin-only deletion removes current/recycled/history values but preserves other fields and records', async () => {
  const f = await add(); const a = await record(f.id, '当前'), b = await record(f.id, '回收站');
  await db.collabRecord.update({ where: { id: b.id }, data: { archived: true } });
  await change(f.id, 'stop');
  await assert.rejects(manager.previewRemoval(tableId, f.id), /COLLAB_FORBIDDEN/);
  const report = await admin.previewRemoval(tableId, f.id);
  assert.deepEqual(report.blockers, []); assert.equal(report.impact.activeRecords, 1); assert.equal(report.impact.recycledRecords, 1); assert.equal(report.impact.revisions, 2);
  await assert.rejects(manager.changeField(tableId, f.id, { action: 'delete', version: report.version, token: report.token, confirmName: f.id }, randomUUID()), /COLLAB_FORBIDDEN/);
  await assert.rejects(change(f.id, 'delete', { token: report.token, confirmName: '不匹配' }), /COLLAB_FIELD_DELETE_CHANGED/);
  const key = randomUUID(), input = { action: 'delete', version: report.version, token: report.token, confirmName: report.field.name };
  const result = await admin.changeField(tableId, f.id, input, key);
  assert.deepEqual(await admin.changeField(tableId, f.id, input, key), result);
  assert.equal(await db.collabField.count({ where: { id: f.id } }), 0);
  for (const id of [a.id, b.id]) { const row = await db.collabRecord.findUniqueOrThrow({ where: { id } }); assert.equal(Object.hasOwn(row.values as object, f.id), false); assert.ok(row.values[titleId]); }
  assert.ok((await db.collabRevision.findMany()).every(r => !Object.hasOwn(r.changes as object, f.id)));
  const operations = await db.collabRecordOperation.findMany({ where: { tableId } });
  assert.equal(operations.length, 2);
  for (const operation of operations) {
    assert.equal(JSON.stringify(operation.before).includes(f.id), false);
    assert.equal(JSON.stringify(operation.after).includes(f.id), false);
    assert.ok(JSON.stringify(operation.after).includes(titleId));
  }
  assert.equal(await db.operationLog.count({ where: { action: 'WORKSHEET_FIELD_DELETE', targetId: f.id } }), 1);
});
test('deletion preview expires if recycled data changes and rechecks dependencies at execution', async () => {
  const f = await add(); const row = await record(f.id, '原内容'); await change(f.id, 'stop');
  const report = await admin.previewRemoval(tableId, f.id);
  await db.collabRecord.update({ where: { id: row.id }, data: { version: { increment: 1 }, archived: true } });
  await assert.rejects(change(f.id, 'delete', { token: report.token, confirmName: report.field.name }), /COLLAB_FIELD_DELETE_CHANGED/);
  const fresh = await admin.previewRemoval(tableId, f.id);
  await db.collabRule.create({ data: { tableId, name: '新依赖', ownerId: admin.actor.userId, trigger: 'UPDATE', condition: { fieldId: f.id }, action: {} } });
  await assert.rejects(change(f.id, 'delete', { token: fresh.token, confirmName: fresh.field.name }), /COLLAB_FIELD_DEPENDENCIES/);
  assert.equal(await db.collabField.count({ where: { id: f.id } }), 1);
});
test('views, formula fields, dashboards, and grants block stop/delete and old archive API cannot bypass checks', async () => {
  const f = await add();
  const view = (await admin.describe(tableId)).views[0];
  await db.collabView.update({ where: { id: view.id }, data: { config: { groupBy: [f.id] } } });
  assert.match((await admin.previewRemoval(tableId, f.id, 'stop')).blockers.join(), /视图/);
  await assert.rejects(change(f.id, 'stop'), /COLLAB_FIELD_DEPENDENCIES/);
  await assert.rejects(admin.saveField(tableId, f.id, { archived: true, version: await version() }, randomUUID()), /COLLAB_REFERENCED_FIELD/);
  await db.collabView.update({ where: { id: view.id }, data: { config: {} } });
  await db.collabField.create({ data: { tableId, name: '计算', type: 'FORMULA', position: 5, options: { formula: '[' + f.id + '] * 2' } } });
  await db.analyticsDashboard.create({ data: { ownerId: admin.actor.userId, name: '图表', widgets: [{ fieldId: f.id }] } });
  await db.worksheetRolePolicy.upsert({ where: { tableId }, create: { tableId, rules: { example: { fields: { [f.id]: 'READ' } } } }, update: { rules: { example: { fields: { [f.id]: 'READ' } } } } });
  const blockers = (await admin.previewRemoval(tableId, f.id, 'stop')).blockers.join();
  assert.match(blockers, /公式或关联/); assert.match(blockers, /数据分析图表/); assert.match(blockers, /角色字段授权/);
});
test('system presentation edits preserve business identity and only optional fields may stop display', async () => {
  const f = await db.collabField.create({ data: { tableId, name: '地区', position: 10, options: { businessKey: 'intake.region', businessSource: 'CASES' } } });
  await assert.rejects(manager.changeField(tableId, f.id, { action: 'presentation', version: await version(), name: '地区名称' }, randomUUID()), /COLLAB_FORBIDDEN/);
  await change(f.id, 'presentation', { name: '地区名称', helpText: '填写地区' });
  const stored = await db.collabField.findUniqueOrThrow({ where: { id: f.id } });
  assert.equal(stored.name, '地区'); assert.equal(stored.options['businessKey'], 'intake.region');
  assert.equal((await admin.describe(tableId)).fields.find(field => field.id === f.id)?.name, '地区名称');
  await change(f.id, 'stop');
  assert.equal((await db.collabField.findUniqueOrThrow({ where: { id: f.id } })).archived, false);
  assert.ok((await admin.tableAccess(tableId)).fields.some(field => field.id === f.id));
  assert.equal((await admin.describe(tableId)).fields.some(field => field.id === f.id), false);
  await change(f.id, 'restore');
  await assert.rejects(change(f.id, 'delete'), /COLLAB_FIELD_DEPENDENCIES/);
  const core = await db.collabField.create({ data: { tableId, name: '主办律师', type: 'USER', position: 11, options: { businessKey: 'lawyerId' } } });
  await assert.rejects(change(core.id, 'stop'), /COLLAB_FIELD_PROTECTED/);
  await assert.rejects(change(titleId, 'stop'), /COLLAB_FIELD_PROTECTED/);
});
test('business extension deletion removes extension revisions without touching business records', async () => {
  const f = await add();
  await db.collabExtension.create({ data: { tableId, recordId: randomUUID(), updatedBy: admin.actor.userId, values: { [f.id]: '扩展值', keep: '保留' }, revisions: { create: { version: 1, actorId: admin.actor.userId, changes: { [f.id]: { before: null, after: '扩展值' } } } } } });
  await change(f.id, 'stop'); const report = await admin.previewRemoval(tableId, f.id);
  assert.equal(report.impact.extensionRecords, 1); assert.equal(report.impact.revisions, 1);
  await change(f.id, 'delete', { token: report.token, confirmName: report.field.name });
  assert.deepEqual((await db.collabExtension.findFirstOrThrow()).values, { keep: '保留' });
  assert.deepEqual((await db.collabExtensionRevision.findFirstOrThrow()).changes, {});
});
test('outbox failure rolls back destructive field changes atomically', async () => {
  const f = await add(); await record(f.id, '必须保留'); await change(f.id, 'stop');
  const report = await admin.previewRemoval(tableId, f.id);
  await withFailingCollaborationOutbox(db, async () => { await assert.rejects(change(f.id, 'delete', { token: report.token, confirmName: report.field.name })); });
  assert.equal(await db.collabField.count({ where: { id: f.id } }), 1);
  assert.equal((await db.collabRecord.findFirstOrThrow()).values[f.id], '必须保留');
});


test('case worksheets use only caseNo and retired serial cannot reappear through field management', async () => {
  admin.actor.permissionCodes.push('case.read');
  const cases = await admin.createTable(baseId, { name: '案件管理', source: 'CASES' }, randomUUID());
  const initial = await admin.describe(cases.id);
  assert.ok(initial.fields.some(f => f.options.businessKey === 'caseNo'));
  assert.equal(initial.fields.some(f => f.options.businessKey === 'contractDisplayId'), false);
  // Simulate a pre-migration table, including an unarchived historical projection.
  const serial = await db.collabField.create({ data: { tableId: cases.id, name: '历史序号', type: 'TEXT', options: { businessSource: 'CASES', businessKey: 'contractDisplayId' } } });
  assert.equal((await admin.describe(cases.id)).fields.some(f => f.id === serial.id), false);
  assert.equal((await admin.listFields(cases.id)).fields.some(f => f.id === serial.id), false);
  await assert.rejects(admin.changeField(cases.id, serial.id, { action: 'restore', version: initial.table.schemaVersion }, randomUUID()), /COLLAB_NOT_FOUND/);
  assert.ok(await db.collabField.findUnique({ where: { id: serial.id } }));
});

test('stopping receipt vouchers preserves payment files, undo history and case sync', async () => {
  for (const permission of ['payment.read', 'case.read'] as const) {
    admin.actor.permissionCodes.push(permission);
    admin.actor.grants.push({
      sourceType: 'SYSTEM_SUPER_ADMIN', sourceId: 'fixture', permissionCode: permission,
      resource: permission.split('.')[0], scopeIds: ['ALL'], validUntil: null,
    });
  }
  const payments = await admin.createTable(baseId, { name: '财务收款明细表', source: 'PAYMENTS' }, randomUUID());
  const cases = await admin.createTable(baseId, { name: '案件表', source: 'CASES' }, randomUUID());
  const voucher = (await admin.describe(payments.id)).fields.find(f => f.options.businessKey === 'voucherFiles')!;
  const receipt = (await admin.describe(cases.id)).fields.find(f => f.options.businessKey === 'receiptFiles')!;
  const userId = admin.actor.userId;
  const file = await db.collabAttachment.create({ data: {
    tableId: payments.id, ownerId: userId, name: '合成凭证.pdf', mimeType: 'application/pdf', size: 1, storageKey: randomUUID(),
  } });
  const customer = await db.customer.create({ data: {
    name: '合成客户', customerNo: 'FIELD-CU', phone: '0', phoneHash: 'fixture', status: 'INTENT', createdBy: userId,
  } });
  const contract = await db.contract.create({ data: {
    contractNo: 'FIELD-CT', title: '合成合同', contractType: 'FIRST_SIGN', sourceType: 'CUSTOMER',
    customerId: customer.id, status: 'SIGNED', amount: '100', createdBy: userId,
  } });
  const row = await db.case.create({ data: {
    caseNo: 'FIELD-CASE', title: '合成案件', caseType: '民事', contractId: contract.id, customerId: customer.id, createdBy: userId,
  } });
  const payment = await db.payment.create({ data: {
    paymentNo: 'FIELD-PAY', caseId: row.id, contractId: contract.id, customerId: customer.id,
    amount: '100', status: 'CONFIRMED', voucherFiles: [file.id], createdBy: userId,
  } });
  const versionBeforeStop = (await admin.listFields(payments.id)).version;
  const history = await db.collabRecordOperation.create({ data: {
    tableId: payments.id, recordId: payment.id, actorId: userId, kind: 'UPDATE',
    before: { [voucher.id]: [file.id] }, after: { values: { [voucher.id]: [] } },
    expectedVersion: payment.version, schemaVersion: versionBeforeStop,
  } });
  const stop = await admin.previewRemoval(payments.id, voucher.id, 'stop');
  assert.deepEqual(stop.blockers, []);
  await admin.changeField(payments.id, voucher.id, { action: 'stop', version: stop.version }, randomUUID());
  assert.equal((await admin.describe(payments.id)).fields.some(f => f.id === voucher.id), false);
  const stopped = await db.collabField.findUniqueOrThrow({ where: { id: voucher.id } });
  assert.equal(stopped.archived, false);
  assert.equal(stopped.options['presentationDisabled'], true);
  assert.deepEqual(await db.payment.findUniqueOrThrow({ where: { id: payment.id } }), payment);
  assert.deepEqual(await db.collabAttachment.findUniqueOrThrow({ where: { id: file.id } }), file);
  assert.deepEqual(await db.collabRecordOperation.findUniqueOrThrow({ where: { id: history.id } }), history);
  assert.deepEqual((await admin.record(cases.id, row.id)).record.values[receipt.id], [file.id]);
  assert.match((await admin.previewRemoval(payments.id, voucher.id)).blockers.join(), /系统业务字段/);
  const current = await admin.listFields(payments.id);
  await admin.changeField(payments.id, voucher.id, { action: 'restore', version: current.version }, randomUUID());
  assert.deepEqual((await admin.record(payments.id, payment.id)).record.values[voucher.id], [file.id]);
});

test('permanent file-field deletion checks only its own values and rechecks actual undo references', async () => {
  const file = await db.collabAttachment.create({ data: {
    tableId, ownerId: admin.actor.userId, name: '合成附件.pdf', mimeType: 'application/pdf', size: 1, storageKey: randomUUID(),
  } });
  const addFile = async (name: string) =>
    admin.saveField(tableId, undefined, { name, type: 'FILE', version: await version() }, randomUUID());
  const other = await addFile('保留附件');
  const target = await addFile('待删附件');
  const saved = await admin.saveRecord(tableId, undefined, {
    schemaVersion: await version(), values: { [titleId]: '合成记录', [other.id]: [file.id], [target.id]: [] },
  }, randomUUID());
  assert.deepEqual((await admin.previewRemoval(tableId, target.id, 'stop')).blockers, []);
  await change(target.id, 'stop');
  const clearReport = await admin.previewRemoval(tableId, target.id);
  assert.deepEqual(clearReport.blockers, []);

  const history = await db.collabRecordOperation.create({ data: {
    tableId, recordId: saved.id, actorId: admin.actor.userId, kind: 'UPDATE',
    before: { values: { [target.id]: [file.id] } }, after: { values: { [target.id]: [] } },
    expectedVersion: saved.version, schemaVersion: clearReport.version,
  } });
  assert.match((await admin.previewRemoval(tableId, target.id)).blockers.join(), /此字段.*引用附件/);
  await assert.rejects(change(target.id, 'delete', { token: clearReport.token, confirmName: clearReport.field.name }), /COLLAB_FIELD_DEPENDENCIES/);

  await db.collabRecordOperation.delete({ where: { id: history.id } });
  const original = await db.collabRecord.findUniqueOrThrow({ where: { id: saved.id } });
  const values = { [titleId]: '合成记录', [other.id]: [file.id], [target.id]: [file.id] };
  await db.collabRecord.update({ where: { id: saved.id }, data: { archived: true, values } });
  assert.match((await admin.previewRemoval(tableId, target.id)).blockers.join(), /此字段.*引用附件/);
  await db.collabRecord.update({ where: { id: saved.id }, data: { archived: false, values: { ...values, [target.id]: [] } } });
  assert.deepEqual((await db.collabRecord.findUniqueOrThrow({ where: { id: saved.id } })).values, original.values);
  const final = await admin.previewRemoval(tableId, target.id);
  assert.deepEqual(final.blockers, []);
  await change(target.id, 'delete', { token: final.token, confirmName: final.field.name });
  assert.deepEqual((await db.collabRecord.findUniqueOrThrow({ where: { id: saved.id } })).values[other.id], [file.id]);
  assert.deepEqual(await db.collabAttachment.findUniqueOrThrow({ where: { id: file.id } }), file);
});

test('place fields in the chosen view, keep the physical title and validate color/precision permissions', async()=>{
  const shared=(await admin.describe(tableId)).views.find(v=>v.isDefault)!;
  const insert=async(name:string,side:string,viewVersion:number)=>admin.saveField(tableId,undefined,{
    name,type:'DATETIME',options:{datePrecision:'date'},version:await version(),placement:{anchor:titleId,side,viewId:shared.id,viewVersion}
  },randomUUID());
  const left=await insert('左列','left',shared.version);
  await assert.rejects(insert('旧版','right',shared.version),/COLLAB_VIEW_CONFLICT/);
  const right=await insert('右列','right',shared.version+1);
  const current=(await admin.describe(tableId)).views.find(v=>v.id===shared.id)!;
  assert.deepEqual(current.config.visibleFields?.slice(0,3),[left.id,titleId,right.id]);
  assert.equal((await db.collabField.findUniqueOrThrow({where:{id:titleId}})).position,0);
  const config={...current.config,colors:{[left.id]:'amber'},datePrecision:{[right.id]:'second'}};
  await assert.rejects(reader.saveView(tableId,current.id,{version:current.version,config},randomUUID()),/COLLAB_FORBIDDEN/);
  await assert.rejects(admin.saveView(tableId,current.id,{version:current.version,config:{colors:{[left.id]:'url(x)'}}},randomUUID()),/COLLAB_INVALID_OPTION/);
  await admin.saveView(tableId,current.id,{version:current.version,config},randomUUID());
  assert.deepEqual((await admin.describe(tableId)).views.find(v=>v.id===shared.id)?.config.colors,config.colors);
});

test('field format defaults are super-admin only and personal date precision is isolated',async()=>{
  const date=await db.collabField.create({data:{tableId,name:'签约日期',type:'DATETIME',position:9,
    options:{businessKey:'intake.signedDate',businessSource:'CASES'}}});
  const body={action:'presentation',version:await version(),name:'合同签约日期',datePrecision:'second'};
  await assert.rejects(manager.changeField(tableId,date.id,body,randomUUID()),/COLLAB_FORBIDDEN/);
  await admin.changeField(tableId,date.id,body,randomUUID());
  const personal=await reader.saveView(tableId,undefined,{name:'个人核对',type:'GRID',shared:false,
    config:{colors:{[date.id]:'green'},datePrecision:{[date.id]:'date'}}},randomUUID());
  const result=await reader.describe(tableId);
  assert.equal(result.views.find(v=>v.id===personal.id)?.config.datePrecision?.[date.id],'date');
  assert.equal((result.fields.find(f=>f.id===date.id)?.options as {datePrecision:string}).datePrecision,'second');
  assert.ok(!(await admin.describe(tableId)).views.some(v=>v.id===personal.id));
  await assert.rejects(admin.saveField(tableId,undefined,{version:await version(),name:'禁止插入',type:'TEXT',
    placement:{viewId:personal.id,anchor:date.id,viewVersion:1,side:'left'}},randomUUID()),/COLLAB_FORBIDDEN/);
});
