import { domainSources } from '../../app/application/crm/workspace-domain-source';
import assert from 'node:assert/strict';
import test from 'node:test';
import { randomUUID as key } from 'node:crypto';
import { PrismaClient } from '@prisma/client';
import { CollaborationService } from '../../app/application/collaboration/collaboration-service';
import { AuthorizationContext } from '../../app/application/authorization/authorization-service';
import { clearTestApplicationData, createTestPrisma } from '../helpers/test-database';
import { withFailingCollaborationOutbox } from '../helpers/collaboration-outbox-failure';

let db: PrismaClient, owner: CollaborationService, editor: CollaborationService, reader: CollaborationService;
let table: string, record: string, org: string, workspace: string;
let fields: Record<string, string>;
const code = (expected: string) => (e: unknown) => (e as { code?: string }).code === expected;
function context(userId: string, admin = false): AuthorizationContext {
  const permissionCodes: AuthorizationContext['permissionCodes'] = [
    'case.read',
    'case.create',
    'case.update',
    'case.delete',
    'customer.read',
  ];
  return {
    userId,
    employeeId: null,
    isSystemSuperAdmin: admin,
    isSystemAdmin: false,
    permissionCodes,
    fieldRules: [],
    evaluatedAt: new Date(),
    grants: permissionCodes.map((permissionCode) => ({
      sourceType: 'ROLE',
      sourceId: 'fixture',
      permissionCode,
      resource: permissionCode.split('.')[0],
      scopeIds: ['ALL'],
      validUntil: null,
    })),
  };
}
test.before(() => {
  db = createTestPrisma();
});
test.beforeEach(async () => {
  await clearTestApplicationData(db);
  org = key();
  await db.organization.create({
    data: { id: org, code: org, name: '案件测试', type: 'FIRM', path: '/' + org },
  });
  const users = [];
  for (const name of ['owner', 'editor', 'reader'])
    users.push(await db.user.create({ data: { username: name, password: 'unused' } }));
  owner = new CollaborationService(db, context(users[0].id, true));
  editor = new CollaborationService(db, context(users[1].id));
  reader = new CollaborationService(db, context(users[2].id));
  workspace = (await owner.createWorkspace({ name: '案件', organizationId: org }, key())).id;
  await db.collabMember.createMany({
    data: [
      { workspaceId: workspace, principalId: editor.actor.userId, role: 'EDITOR', rowScope: 'ALL' },
      { workspaceId: workspace, principalId: reader.actor.userId, role: 'READER', rowScope: 'ALL' },
    ],
  });
  const base = await owner.createBase(workspace, { name: '案件' }, key());
  table = (await owner.createTable(base.id, { name: '案件工作表', source: 'CASES' }, key())).id;
  // Exercise legacy tables as well: existing deployments keep these until the explicit schema upgrade.
  const active = await db.collabField.findMany({ where: { tableId: table } });
  for (const [businessKey, name, type] of domainSources.CASES.columns) if (!active.some(f => (f.options as { businessKey?: string }).businessKey === businessKey))
    await db.collabField.create({ data: { tableId: table, name, type, options: { businessKey, businessSource: 'CASES' } } });
  const customer = await db.customer.create({
    data: {
      customerNo: key(),
      name: '客户',
      phone: '13800000000',
      phoneHash: key(),
      createdBy: owner.actor.userId,
    },
  });
  record = (
    await db.case.create({
      data: {
        caseNo: key(),
        title: '原名称',
        caseType: '合同纠纷',
        customerId: customer.id,
        branchId: org,
        createdBy: owner.actor.userId,
        intakeData: { region: '北京', contractNumber: '保留编号' },
      },
    })
  ).id;
  await db.collabField.create({ data: { tableId: table, name: '扩展备注', type: 'TEXT' } });
  fields = Object.fromEntries(
    (await db.collabField.findMany({ where: { tableId: table } })).map((f) => [
      String((f.options as { businessKey?: string } | null)?.businessKey ?? 'extra'),
      f.id,
    ]),
  );
});
test.after(async () => {
  await clearTestApplicationData(db);
  await db.$disconnect();
});

test('case department is projected from the organization when a legacy department is absent', async () => {
  const fieldId = fields['intake.businessDepartment'];
  const detail = await editor.describe(table);
  const department = detail.fields.find(field => field.id === fieldId)!;
  assert.equal(department.name, '所属业务部门');
  assert.equal(department.writable, false);
  assert.ok((department.options as { choices: { id: string }[] }).choices.some(choice => choice.id === '案件测试'));
  const result = await editor.query(table, {
    config: { filter: { fieldId, operator: 'eq', value: '案件测试' } },
  });
  assert.equal(result.records[0]?.values[fieldId], '案件测试');
  await db.case.update({ where: { id: record }, data: { intakeData: { businessDepartment: '律所' } } });
  assert.equal((await editor.record(table, record)).record.values[fieldId], '律所');
  await assert.rejects(editor.saveRecord(table, record, {
    schemaVersion: detail.table.schemaVersion, version: 1, values: { [fieldId]: '律师部' },
  }, key()), code('COLLAB_USE_BUSINESS_ACTION'));
});

test('intake options and submission use the same enabled and authorized subtree', async () => {
  const eligible = key(), other = key(), disabled = key(), outside = key();
  await db.organization.createMany({ data: [
    { id: eligible, code: eligible, path: '/' + org + '/' + eligible, parentId: org, level: 1, type: 'DEPARTMENT', name: '律师部' },
    { id: other, code: other, path: '/' + org + '/' + other, parentId: org, level: 1, type: 'DEPARTMENT', name: '业务部' },
    { id: disabled, code: disabled, path: '/' + org + '/' + disabled, parentId: org, level: 1, type: 'DEPARTMENT', name: '停用部门', status: 'DISABLED' },
    { id: outside, code: outside, path: '/' + outside, type: 'FIRM', name: '另一律所' },
  ] });
  const scope = await db.dataScope.create({
    data: { name: '单一部门', scopeType: 'ORG', organizationId: eligible, includeDescendants: false },
  });
  const limited = new CollaborationService(db, {
    ...editor.actor, grants: editor.actor.grants.map(grant => ({ ...grant, scopeIds: [scope.id] })),
  });
  const options = await limited.options(workspace, table, true);
  assert.deepEqual('caseOrganizations' in options && options.caseOrganizations, [
    { id: eligible, name: '律师部', ancestors: [{ id: org, name: '案件测试' }] },
  ]);
  await limited.assertCaseIntakeOrganization(eligible, workspace, table, db);
  for (const id of [other, disabled, outside])
    await assert.rejects(limited.assertCaseIntakeOrganization(id, workspace, table, db), code('CASE_INTAKE_ORGANIZATION_UNAVAILABLE'));
  await assert.rejects(reader.options(workspace, table, true), code('COLLAB_FORBIDDEN'));
  await assert.rejects(editor.assertCaseIntakeOrganization(outside, workspace, undefined, db), code('CASE_INTAKE_ORGANIZATION_UNAVAILABLE'));
});

test('case grid edits core and extension values atomically, clears optional intake values, queries and deletes', async () => {
  const description = await editor.describe(table);
  const schemaVersion = description.table.schemaVersion;
  assert.equal(description.fields.find((f) => f.id === fields.title)?.writable, true);
  assert.equal(description.fields.find((f) => f.id === fields.caseNo)?.writable, false);
  assert.equal(description.fields.find((f) => f.id === fields.priority)?.type, 'SINGLE_SELECT');
  assert.equal(description.canDeleteRecords, true);
  const body = {
    schemaVersion,
    version: 1,
    values: {
      [fields.title]: '新名称',
      [fields['intake.region']]: '',
      [fields.extra]: '表格备注',
      [fields.fee]: '125.50',
    },
  };
  const receipt = key();
  const updated = await editor.saveRecord(table, record, body, receipt);
  assert.deepEqual(await editor.saveRecord(table, record, body, receipt), updated);
  const row = await db.case.findUniqueOrThrow({ where: { id: record } });
  assert.equal(row.title, '新名称');
  assert.equal(row.fee.toFixed(2), '125.50');
  assert.deepEqual(row.intakeData, { contractNumber: '保留编号' });
  assert.equal(
    (
      await editor.query(table, {
        config: { filter: { fieldId: fields.title, operator: 'contains', value: '新名称' } },
      })
    ).total,
    1,
  );
  await assert.rejects(
    editor.saveRecord(table, record, { ...body, values: { [fields.title]: '过期' } }, key()),
    code('COLLAB_RECORD_CONFLICT'),
  );
  const removal = { schemaVersion, version: updated.version, archived: true };
  const removalKey = key();
  const removed = await editor.saveRecord(table, record, removal, removalKey);
  await editor.saveRecord(table, record, removal, removalKey);
  assert.equal(await db.case.count({ where: { id: record, deletedAt: null } }), 0);
  assert.ok((await db.case.findUniqueOrThrow({ where: { id: record } })).deletedAt);
  await editor.reverseRecordOperation(table, removed.operationId, { direction: 'undo' }, key());
  assert.equal((await editor.query(table, {})).total, 1);
  assert.equal(await db.operationLog.count({ where: { targetId: record, action: 'CASE_DELETE' } }), 1);
});

test('reader, readonly fields, protected keys and self-only rows cannot be modified', async () => {
  const schemaVersion = (await editor.describe(table)).table.schemaVersion;
  const input = { schemaVersion, version: 1, values: { [fields.title]: '非法修改' } };
  await assert.rejects(reader.saveRecord(table, record, input, key()), code('COLLAB_FORBIDDEN'));
  await assert.rejects(
    editor.saveRecord(table, record, { ...input, values: { [fields.status]: 'CLOSED' } }, key()),
    code('COLLAB_USE_BUSINESS_ACTION'),
  );
  await db.collabMember.updateMany({
    where: { workspaceId: workspace, principalId: editor.actor.userId },
    data: { readonlyFields: [fields.title] },
  });
  await assert.rejects(editor.saveRecord(table, record, input, key()), code('COLLAB_FIELD_UNAVAILABLE'));
  await db.collabMember.updateMany({
    where: { workspaceId: workspace, principalId: editor.actor.userId },
    data: { readonlyFields: [], rowScope: 'SELF' },
  });
  await assert.rejects(editor.saveRecord(table, record, input, key()), code('COLLAB_NOT_FOUND'));
});

test('closed cases and invalid values are rejected; failed events roll back core edits and deletion', async () => {
  const schemaVersion = (await editor.describe(table)).table.schemaVersion;
  const input = { schemaVersion, version: 1, values: { [fields.title]: '新名称' } };
  await assert.rejects(
    editor.saveRecord(table, record, { ...input, values: { [fields.priority]: 'INVALID' } }, key()),
  );
  await withFailingCollaborationOutbox(db, async () => {
    await assert.rejects(editor.saveRecord(table, record, input, key()));
    await assert.rejects(
      editor.saveRecord(table, record, { schemaVersion, version: 1, archived: true }, key()),
    );
  });
  assert.equal((await db.case.findUniqueOrThrow({ where: { id: record } })).title, '原名称');
  assert.equal(await db.operationLog.count({ where: { targetId: record } }), 0);
  await db.case.update({ where: { id: record }, data: { status: 'CLOSED' } });
  await assert.rejects(editor.saveRecord(table, record, input, key()), code('CASE_STATE_INVALID'));
});

test('pasting case fields uses the same validation and rolls back the entire batch on conflict', async () => {
  const schemaVersion = (await editor.describe(table)).table.schemaVersion;
  const first = await db.case.findUniqueOrThrow({ where: { id: record } });
  const second = await db.case.create({
    data: {
      caseNo: key(),
      title: '第二案件',
      caseType: first.caseType,
      customerId: first.customerId,
      branchId: org,
      createdBy: owner.actor.userId,
    },
  });
  const records = [
    { id: record, version: 1, values: { [fields.title]: '批量一' } },
    { id: second.id, version: 99, values: { [fields.priority]: 'HIGH' } },
  ];
  await assert.rejects(
    editor.saveRecords(table, { schemaVersion, records }, key()),
    code('COLLAB_RECORD_CONFLICT'),
  );
  assert.equal((await db.case.findUniqueOrThrow({ where: { id: record } })).title, '原名称');
  records[1].version = 1;
  await editor.saveRecords(table, { schemaVersion, records }, key());
  assert.equal((await db.case.findUniqueOrThrow({ where: { id: record } })).title, '批量一');
  assert.equal((await db.case.findUniqueOrThrow({ where: { id: second.id } })).priority, 'HIGH');
});

test('case phone follows the authorized customer and cannot leak through editing or queries', async () => {
  const customerId = (await db.case.findUniqueOrThrow({ where: { id: record } })).customerId;
  const contract = await db.contract.create({ data: { contractNo: key(), contractType: 'FIRST_SIGN', title: '已关联', status: 'EFFECTIVE', customerId, createdBy: owner.actor.userId } });
  await db.case.update({ where: { id: record }, data: { contractId: contract.id, intakeData: { customerPhone: 'old copy' } } });
  const phone = fields['intake.customerPhone'];
  const value = async (service: CollaborationService) =>
    (await service.query(table, {})).records[0].values[phone];
  assert.equal(await value(owner), '13800000000');
  assert.equal(await value(editor), '13800000000');
  await db.customer.update({ where: { id: customerId }, data: { phone: '13912345678' } });
  assert.equal(await value(owner), '13912345678');
  assert.equal(await value(editor), '13912345678');
  const description = await owner.describe(table);
  assert.equal(description.fields.find(f => f.id === phone)?.writable, true);
  assert.ok((await owner.record(table, record)).record.readonlyFields?.includes(phone));
  await assert.rejects(owner.saveRecord(table, record, { schemaVersion: description.table.schemaVersion, version: 1, values: { [phone]: 'override' } }, key()), code('COLLAB_READONLY_FIELD'));
  await assert.rejects(editor.query(table, { config: { sorts: [{ fieldId: phone, direction: 'asc' }] } }), code('COLLAB_SENSITIVE_QUERY_UNSUPPORTED'));
  editor.actor.permissionCodes = editor.actor.permissionCodes.filter(p => p !== 'customer.read');
  assert.equal((await editor.describe(table)).fields.some(f => f.id === phone), false);
  assert.equal(await value(editor), undefined);
});

test('standard case fields round-trip through role-authorized grid and display IDs remain protected', async () => {
  const description = await editor.describe(table);
  assert.equal(description.fields.find(f=>f.id===fields['intake.agencyProcedure'])?.type,'MULTI_SELECT');
  await editor.saveRecord(table,record,{schemaVersion:description.table.schemaVersion,version:1,values:{[fields['intake.agencyProcedure']]:['一审','二审'],[fields['intake.installment']]:false,[fields['intake.signedDate']]:'2026-10-19T02:30:00.000Z',[fields['intake.managementFeeRatio']]:'15'}},key());
  const row=(await editor.query(table,{})).records.find(r=>r.id===record)!;
  assert.deepEqual((row.values as Record<string, unknown>)[fields['intake.agencyProcedure']],['一审','二审']);
  assert.equal((row.values as Record<string, unknown>)[fields['intake.installment']],false);
  assert.equal((row.values as Record<string, unknown>)[fields.contractDisplayId], undefined);
  assert.equal(description.fields.some(f=>f.id===fields.contractDisplayId),false);
  assert.equal(description.fields.find(f=>f.id===fields.caseNo)?.writable,false);
  await assert.rejects(editor.saveRecord(table,record,{schemaVersion:description.table.schemaVersion,version:2,values:{[fields.caseNo]:'001'}},key()),code('COLLAB_USE_BUSINESS_ACTION'));
});

test('case attachment columns enforce separate file-read scope and formula fields cannot be overwritten', async () => {
  const file = await db.caseFile.create({data:{caseId:record, category:'案情报告',fileName:'报告.pdf',fileType:'application/pdf',filePath:'test-only',fileSize:1,uploadedBy:owner.actor.userId}});
  let row=(await editor.query(table,{})).records.find(r=>r.id===record)!;
  assert.equal((row.values as Record<string, unknown>)[fields['files.案情报告']],null);
  editor.actor.permissionCodes.push('case.file.read');
  editor.actor.grants.push({sourceType:'ROLE',sourceId:'fixture',permissionCode:'case.file.read',resource:'case',scopeIds:['ALL'],validUntil:null});
  row=(await editor.query(table,{})).records.find(r=>r.id===record)!;
  const values=(row.values as Record<string, unknown>)[fields['files.案情报告']] as string[];
  assert.equal(JSON.parse(values[0].slice(10)).id,file.id);
  const description=await editor.describe(table);
  assert.equal(description.fields.find(f=>f.id===fields['intake.lawyerCommissionAmount'])?.writable,false);
  await assert.rejects(editor.saveRecord(table,record,{schemaVersion:description.table.schemaVersion,version:1,values:{[fields['intake.lawyerCommissionAmount']]:'100'}},key()),code('COLLAB_USE_BUSINESS_ACTION'));
});

async function sibling(intakeData: Record<string,string>) {
  const original = await db.case.findUniqueOrThrow({where:{id:record}});
  return db.case.create({data:{caseNo:key(),title:'虚拟案件',caseType:original.caseType,customerId:original.customerId,
    branchId:org,createdBy:owner.actor.userId,intakeData}});
}
test('Beijing calendar filter covers midnight through the last millisecond, including pure calendar days', async () => {
  const fieldId=fields['intake.signedDate'];
  const dates=['2026-12-31T15:59:59.999Z','2026-12-31T16:00:00.000Z','2027-01-01','2027-01-01T15:59:59.999Z','2027-01-01T16:00:00Z'];
  const rows=await Promise.all(dates.map(signedDate=>sibling({signedDate})));
  const result=await editor.query(table,{config:{filter:{fieldId,operator:'eq',value:'2027-01-01'}}});
  assert.deepEqual(result.records.map(r=>r.id).sort(),rows.slice(1,4).map(r=>r.id).sort());
  for (const r of result.records) assert.equal(new Date(String(r.values[fieldId])).toISOString(),r.id===rows[3].id?dates[3]:dates[1]);
});
test('batch duplicate warning rolls back, requires an audited reason, and cannot override retained numbers', async()=>{
  const other=await sibling({});
  const schemaVersion=(await editor.describe(table)).table.schemaVersion;
  const field=fields['intake.contractNumber'];
  const records=[{id:record,version:1,values:{[field]:'ＭＳ 001'}},{id:other.id,version:1,values:{[field]:'ms001'}}];
  let token='';
  await assert.rejects(editor.saveRecords(table,{schemaVersion,records},key()),e=>{
    const detail=(e as {errors:{caseField:{token:string;row:number;cases:{id:string}[]}}}).errors.caseField;
    assert.equal(detail.row,2);assert.equal(detail.cases[0].id,record);token=detail.token;
    return code('CASE_CONTRACT_NUMBER_DUPLICATE')(e);
  });
  assert.equal((await db.case.findUniqueOrThrow({where:{id:record}})).version,1);
  await editor.saveRecords(table,{schemaVersion,records:[records[0],{...records[1],duplicateReview:{token,reason:'核对同一份历史协议'}}]},key());
  assert.equal(await db.operationLog.count({where:{action:'CASE_NUMBER_DUPLICATE_REVIEW'}}),1);
  await db.caseContractNumber.create({data:{caseId:record,number:'MS002'}});
  await assert.rejects(editor.saveRecord(table,other.id,{schemaVersion,version:2,values:{[field]:'ｍｓ 002'},
    duplicateReview:{token,reason:'旧凭证'}},key()),code('CASE_CONTRACT_NUMBER_RESERVED'));
});
test('concurrent manual numbers cannot both save silently, placeholders remain usable',async()=>{
  const other=await sibling({});
  const schemaVersion=(await editor.describe(table)).table.schemaVersion;
  const save=(id:string,value:string)=>editor.saveRecord(table,id,{version:1,schemaVersion,values:{[fields['intake.contractNumber']]:value}},key());
  const results=await Promise.allSettled([save(record,'ABC-0001'),save(other.id,'abc-0001')]);
  assert.equal(results.filter(r=>r.status==='fulfilled').length,1);
  assert.ok(results.some(r=>r.status==='rejected'&&code('CASE_CONTRACT_NUMBER_DUPLICATE')(r.reason)));
  for(const value of ['咨询费','咨询费','—','—','ABC-001','2027ABC-0001']) await save((await sibling({})).id,value);
});

test('a duplicate warning never returns data outside case.read scope, or allows an official number override',async()=>{
  const {CaseService}=await import('../../app/application/case/case-service');
  const actor={...editor.actor,grants:editor.actor.grants.map(g=>g.permissionCode==='case.read'?{...g,scopeIds:[]}:g)};
  const service=new CaseService(db,{actorUserId:actor.userId},actor);
  const other=await sibling({contractNumber:'TEST-0101'});
  await assert.rejects(service.updateCase(record,{version:1,intakeData:{contractNumber:'test-0101'}}),err=>{
    const field=(err as {errors:{caseField:{cases:unknown[]}}}).errors.caseField;
    assert.deepEqual(field.cases,[]);assert.ok(!JSON.stringify(field).includes(other.id));return true;
  });
  const customerId=other.customerId;
  await db.contract.create({data:{contractNo:'TEST-0102',contractType:'FIRST_SIGN',title:'正式',status:'EFFECTIVE',customerId,createdBy:owner.actor.userId}});
  await assert.rejects(service.updateCase(record,{version:1,intakeData:{contractNumber:'Ｔｅｓｔ-0102'}}),code('CASE_CONTRACT_NUMBER_RESERVED'));
});
test('linked legacy contract timestamps keep their UTC instant in the grid and user view filters',async()=>{
  const actor=context(owner.actor.userId,true);
  actor.permissionCodes.push('contract.read');
  actor.grants.push({sourceType:'ROLE',sourceId:'fixture',permissionCode:'contract.read',resource:'contract',scopeIds:['ALL'],validUntil:null});
  const service=new CollaborationService(db,actor);
  const customerId=(await db.case.findUniqueOrThrow({where:{id:record}})).customerId;
  const signDate=new Date('2026-11-30T16:00:03.000Z');
  const contract=await db.contract.create({data:{contractNo:key(),contractType:'FIRST_SIGN',title:'合同',status:'EFFECTIVE',customerId,createdBy:owner.actor.userId,signDate}});
  await db.case.update({where:{id:record},data:{contractId:contract.id}});
  const fieldId=fields['intake.signedDate'];
  const result=await service.query(table,{config:{filter:{fieldId,operator:'eq',value:'2026-12-01'}}});
  assert.equal(new Date(String(result.records[0].values[fieldId])).toISOString(),signDate.toISOString());
});
