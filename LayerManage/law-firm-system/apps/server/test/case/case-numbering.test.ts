import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { clearTestApplicationData, createTestPrisma } from '../helpers/test-database';
import { allocateCaseNumber, CaseNumberingService, validateNumberRule } from '../../app/application/case/case-numbering';
import { AuthorizationContextLoader } from '../../app/application/authorization/authorization-context-loader';
import { CaseService } from '../../app/application/case/case-service';
import { FieldManagement } from '../../app/application/collaboration/field-management';
import { administrativeFields } from '../../app/application/collaboration/administrative-registers';
const db = createTestPrisma();
const key = randomUUID;
let hq: string, gy: string, dept: string;
const now = new Date('2026-11-30T12:00:00Z');
test.beforeEach(async () => {
  await clearTestApplicationData(db);
  hq = key(); gy = key(); dept = key();
  await db.organization.createMany({ data: [
    { id: hq, code: 'HQ', name: '合成总所', type: 'FIRM', path: '/' + hq },
    { id: gy, code: 'GY', name: '合成贵阳所', type: 'FIRM', path: '/' + gy },
    { id: dept, code: 'LAW', name: '律师部', type: 'DEPARTMENT', level: 1, parentId: hq, path: '/' + hq + '/' + dept },
  ] });
  await db.caseNumberRule.create({ data: { version: 1, prefix: 'CY', digits: 6, effectiveAt: new Date('2020-01-01'), branches: [{ organizationId: hq, code: 'CQHQ' }, { organizationId: gy, code: 'GY' }] } });
});
test.after(async () => { await clearTestApplicationData(db); await db.$disconnect(); });
const alloc = (id: string, org = dept, at = now) => db.$transaction(tx => allocateCaseNumber(tx, id, org, at), { timeout: 15000 });
async function admin() {
  const user = await db.user.create({ data: { username: key(), password: 'unused' } });
  const role = await db.role.create({ data: { code: 'SYSTEM_SUPER_ADMIN', name: '测试超管', type: 'SYSTEM' } });
  await db.userRole.create({ data: { userId: user.id, roleId: role.id, validFrom: new Date('2020-01-01') } });
  const actor = await new AuthorizationContextLoader(db).load(user.id);
  return { actor, service: new CaseNumberingService(db, actor) };
}
test('atomic allocation: department ancestry, independent branches, concurrency, replay, rollback and Shanghai new year', async () => {
  assert.equal(await alloc('a'), 'CY-CQHQ-2026-000001');
  assert.equal(await alloc('a', gy), 'CY-CQHQ-2026-000001');
  assert.equal(await alloc('g', gy), 'CY-GY-2026-000001');
  await assert.rejects(db.$transaction(async tx => { await allocateCaseNumber(tx, 'rolled-back', dept, now); throw Error('rollback'); }), /rollback/);
  const nums = await Promise.all(Array.from({ length: 8 }, (_, i) => alloc('p' + i)));
  assert.deepEqual(nums.sort(), Array.from({ length: 8 }, (_, i) => 'CY-CQHQ-2026-' + String(i + 2).padStart(6, '0')));
  assert.equal(await alloc('new-year', dept, new Date('2026-12-31T16:00:00Z')), 'CY-CQHQ-2027-000001');
  assert.equal(await db.caseNumberReservation.count({ where: { caseId: 'rolled-back' } }), 0);
  assert.equal((await db.caseNumberReservation.findUniqueOrThrow({ where: { caseId: 'a' } })).organizationId, hq);
});
test('rule versions keep issued numbers, counters and scheduled rules; stale/admin/revocation checks', async () => {
  const { service, actor } = await admin();
  const issued = await alloc('old');
  const rule = { version: 1, prefix: 'CY', digits: 6, effectiveAt: '2027-01-01T00:00:00+08:00', branches: [{ organizationId: hq, code: 'CQHQ' }, { organizationId: gy, code: 'GY' }] };
  await service.save(rule);
  assert.equal(await alloc('before'), 'CY-CQHQ-2026-000002');
  await assert.rejects(service.save(rule), /规则已更新/);
  await assert.rejects(service.save({ ...rule, version: 2, effectiveAt: '2026-01-01' }), /已有较晚生效/);
  await db.caseNumberRule.create({ data: { version: 3, prefix: 'NEW', digits: 7, effectiveAt: new Date('2027-06-01'), branches: rule.branches } });
  assert.equal(await alloc('mid', dept, new Date('2027-06-01')), 'NEW-CQHQ-2027-0000001');
  await db.caseNumberRule.create({ data: { version: 4, prefix: 'NEWER', digits: 7, effectiveAt: new Date('2027-06-02'), branches: rule.branches } });
  assert.equal(await alloc('same-year-new-rule', dept, new Date('2027-06-02')), 'NEWER-CQHQ-2027-0000002');
  assert.equal(await alloc('old', gy, new Date('2028-01-01')), issued);
  await db.userRole.updateMany({ where: { userId: actor.userId }, data: { revokedAt: new Date(), revokedByUserId: actor.userId, revokeReason: '合成测试撤销超级管理员角色' } });
  await assert.rejects(service.list(), /仅超级管理员/);
  await assert.rejects(service.save({ ...rule, version: 3 }), /仅超级管理员/);
});
test('invalid/duplicate codes, unconfigured or disabled organizations, and exhausted serial reject without consuming', async () => {
  const rule = { version: 1, prefix: 'CY', digits: 6, effectiveAt: now.toISOString(), branches: [{ organizationId: hq, code: 'CQHQ' }] };
  assert.throws(() => validateNumberRule({ ...rule, branches: [...rule.branches, { organizationId: gy, code: 'CQHQ' }] }), /不能重复/);
  assert.throws(() => validateNumberRule({ ...rule, digits: 3 }));
  await assert.rejects(alloc('missing', key()), /所属业务部门不可用/);
  await db.organization.update({ where: { id: dept }, data: { status: 'DISABLED' } });
  await assert.rejects(alloc('disabled'), /所属业务部门不可用/);
  await db.caseNumberCounter.create({ data: { organizationId: hq, year: 2026, lastSerial: 999999 } });
  await assert.rejects(alloc('full', hq), /流水已用完/);
  assert.equal((await db.caseNumberCounter.findUniqueOrThrow({ where: { organizationId_year: { organizationId: hq, year: 2026 } } })).lastSerial, 999999);
});
test('successful case save is idempotent, retains UUID and reservation after deletion, legacy serial remains searchable', async () => {
  const { actor } = await admin();
  const employee = await db.employee.create({ data: { employeeNo: 'LAWYER', name: '合成律师', phone: '0', type: 'LAWYER', status: 'FORMAL', entryDate: now } });
  const customer = await db.customer.create({ data: { customerNo: 'SYNTHETIC', name: '合成客户', phone: '0', phoneHash: '0', createdBy: actor.userId } });
  const service = new CaseService(db, { actorUserId: actor.userId }, actor);
  const input = { customerId: customer.id, lawyerId: employee.id, caseType: '民事', branchId: dept, intakeData: { contractSigning: '需要签署' }, idempotencyKey: key() };
  const [a, b] = await Promise.all([service.createCase(input), service.createCase(input)]);
  assert.equal(a.id, b.id); assert.match(a.caseNo, /^CY-CQHQ-\d{4}-000001$/);
  assert.equal(await db.case.count(), 1); assert.equal(await db.caseNumberReservation.count(), 1);
  await assert.rejects(service.createCase({ ...input, title: '修改内容重放' }), { code: 'IDEMPOTENCY_CONFLICT' });
  const row = await db.case.findUniqueOrThrow({ where: { id: a.id } });
  assert.equal((await service.listCases({ keyword: String(row.contractDisplayId).padStart(3, '0') })).list[0].id, a.id);
  await service.deleteCase(a.id, { version: a.version });
  assert.equal((await db.caseNumberReservation.findUniqueOrThrow({ where: { caseId: a.id } })).number, a.caseNo);
  assert.equal(await alloc('after-delete', hq, new Date()), a.caseNo.replace(/000001$/, '000002'));
});
test('administrative case relations persist UUIDs, search legacy serials, and reject inaccessible targets', async () => {
  const { actor } = await admin();
  const fields = administrativeFields('ADMIN_SEAL');
  assert.ok(fields.some(f => f.name === '关联案件' && f.type === 'RELATION'));
  const svc = new FieldManagement(db, actor);
  const ws = await svc.createWorkspace({ name: '合成用印空间', organizationId: hq }, key());
  const base = await svc.createBase(ws.id, { name: '合成用印' }, key());
  const table = await svc.createTable(base.id, { name: '用印测试' }, key());
  const version = async () => (await db.collabTable.findUniqueOrThrow({ where: { id: table.id } })).schemaVersion;
  const field = await svc.saveField(table.id, undefined, { name: '关联案件', type: 'RELATION', options: { targetSource: 'CASES' }, version: await version() }, key());
  const customer = await db.customer.create({ data: { customerNo: 'ADMIN-TEST', name: '合成客户', phone: '0', phoneHash: '0', createdBy: actor.userId } });
  const row = await db.case.create({ data: { caseNo: 'LEGACY-NUMBER', title: '合成案件', customerId: customer.id, caseType: '民事', branchId: dept } });
  const choices = await svc.businessRelationOptions(table.id, field.id, { keyword: String(row.contractDisplayId).padStart(3, '0') });
  assert.equal(choices.options[0].id, row.id);
  const title = (await svc.describe(table.id)).fields.find(f => f.name === '标题')!;
  const saved = await svc.saveRecord(table.id, undefined, { schemaVersion: await version(), values: { [title.id]: '用印记录', [field.id]: [row.id] } }, key());
  assert.deepEqual((await db.collabRecord.findUniqueOrThrow({ where: { id: saved.id } })).values[field.id], [row.id]);
  await assert.rejects(new CaseService(db, { actorUserId: actor.userId }, actor).deleteCase(row.id, { version: row.version }), /业务记录关联/);
  const noCase = new FieldManagement(db, { ...actor, permissionCodes: actor.permissionCodes.filter(p => p !== 'case.read') });
  assert.equal((await noCase.businessRelationOptions(table.id, field.id, { selectedIds: [row.id] })).options.length, 0);
  await assert.rejects(noCase.saveRecord(table.id, undefined, { schemaVersion: await version(), values: { [title.id]: '越权', [field.id]: [row.id] } }, key()), /COLLAB_RELATION_UNAVAILABLE/);
});

test('new case manual number confirmation is bound to its conflicts, audited and replayable', async()=>{
  const {actor}=await admin();
  const customer=await db.customer.create({data:{customerNo:key(),name:'测试客户',phone:'0',phoneHash:key(),createdBy:actor.userId}});
  const service=new CaseService(db,{actorUserId:actor.userId},actor);
  const employee=await db.employee.create({data:{employeeNo:key(),name:'虚拟律师',phone:'0',type:'LAWYER',status:'FORMAL',entryDate:now}});
  const input={branchId:dept,lawyerId:employee.id,caseType:'民事',customerId:customer.id,intakeData:{contractSigning:'需要签署',contractNumber:'ＸＹ 001'}};
  const first=await service.createCase(input);
  const next={...input,idempotencyKey:key(),intakeData:{...input.intakeData,contractNumber:'xy001'}};
  let token='';
  await assert.rejects(service.createCase(next),err=>{
    const field=(err as {errors:{caseField:{token:string;cases:{id:string}[]}}}).errors.caseField;
    token=field.token;assert.equal(field.cases[0].id,first.id);return !!token;
  });
  assert.equal(await db.case.count(),1);
  await assert.rejects(service.createCase({...next,duplicateReview:{token,reason:'  '}}),{code:'CASE_CONTRACT_NUMBER_DUPLICATE'});
  const confirmed={...next,duplicateReview:{token,reason:'历史协议共用'}};
  const second=await service.createCase(confirmed);
  assert.equal((await service.createCase(confirmed)).id,second.id);
  assert.equal(await db.case.count(),2);
  assert.equal(await db.operationLog.count({where:{action:'CASE_NUMBER_DUPLICATE_REVIEW',targetId:second.id}}),1);
});
