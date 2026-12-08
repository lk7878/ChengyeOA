import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID as key } from 'node:crypto';
import { PrismaClient } from '@prisma/client';
import { DriveService } from '../../app/application/collaboration/drive-service';
import { EmployeeService } from '../../app/application/master-data/employee-service';
import { EmployeeAssignmentService } from '../../app/application/master-data/employee-assignment-service';
import { HrPersonnelService } from '../../app/application/collaboration/hr-personnel-service';
import { HrAppointmentService, applyDueAppointments } from '../../app/application/master-data/hr-appointment-service';
import { AuthorizationContext } from '../../app/application/authorization/authorization-service';
import { PERMISSION_CATALOG } from '../../app/domain/authorization/permission-catalog';
import { clearTestApplicationData, createTestPrisma } from '../helpers/test-database';

let db:PrismaClient, admin:DriveService, actor:AuthorizationContext, org:string, branch:string, pos:string, branchPos:string, base:string;
const context=(userId:string,superAdmin=true,codes=PERMISSION_CATALOG.map(p=>p.code)):AuthorizationContext=>({userId,employeeId:null,isSystemSuperAdmin:superAdmin,isSystemAdmin:false,permissionCodes:codes,evaluatedAt:new Date(),fieldRules:[],grants:PERMISSION_CATALOG.filter(p=>codes.includes(p.code)).map(p=>({sourceType:'ROLE',sourceId:'fixture',permissionCode:p.code,resource:p.resource,scopeIds:['ALL'],validUntil:null}))});
test.before(()=>{db=createTestPrisma();});
test.beforeEach(async()=>{
  await clearTestApplicationData(db);org=key();branch=key();
  await db.organization.create({data:{id:org,code:key(),name:'测试总所',type:'FIRM',path:'/'+org}});
  await db.organization.create({data:{id:branch,code:key(),name:'测试分所',type:'BRANCH',path:`/${org}/${branch}`,parentId:org,level:2}});
  pos=(await db.position.create({data:{categoryCode:"LAWYER",code:key(),name:'律师',organizationId:org}})).id;
  branchPos=(await db.position.create({data:{categoryCode:"LAWYER",code:key(),name:'分所律师',organizationId:branch}})).id;
  actor=context((await db.user.create({data:{username:'personnel-owner',password:'unused'}})).id);admin=new DriveService(db,actor);
  const role=await db.role.create({data:{code:'SYSTEM_SUPER_ADMIN',name:'测试超级管理员',type:'SYSTEM'}});
  await db.userRole.create({data:{userId:actor.userId,roleId:role.id}});
  const root=(await admin.createWorkspace({name:'测试',organizationId:org},key())).id;
  const workspace=(await admin.provisionModuleWorkspace(root,{source:'INVENTORY_STOCKTAKES'},key())).id;
  base=(await admin.createDriveBase(workspace,{name:'人力资源',moduleSource:'INVENTORY_STOCKTAKES',connectBusiness:true},key())).id;
});

test('recruitment conversion commits once under concurrency, rolls back invalid creation and does not provision accounts',async()=>{
  const t=await sheet('HR_RECRUITMENT');const f=(name:string)=>t.detail.fields.find(v=>v.name===name)!;
  const candidate=await admin.saveRecord(t.id,undefined,{schemaVersion:t.detail.table.schemaVersion,values:{[f('招聘岗位').id]:'律师',[f('候选人姓名').id]:'招聘测试',[f('面试状态').id]:'已通过',[f('招聘负责人').id]:'测试人事'}},key());
  const data={employeeNo:'HR-NEW',name:'招聘测试',phone:'13900005678',employeeType:'LAWYER',entryDate:new Date().toISOString().slice(0,10),primaryOrganizationId:org,primaryPositionId:pos};
  const service=new HrPersonnelService(db,actor);
  await assert.rejects(service.convert(t.id,candidate.id,{version:1,employee:{...data,primaryPositionId:branchPos}}));
  assert.equal(await db.employee.count(),0);assert.equal(await db.hrRecruitmentConversion.count(),0);
  const result=await Promise.all([service.convert(t.id,candidate.id,{version:1,employee:data}),service.convert(t.id,candidate.id,{version:1,employee:data})]);
  assert.equal(result[0].employeeId,result[1].employeeId);assert.equal(await db.employee.count(),1);assert.equal(await db.user.count(),1);
  assert.equal((await admin.record(t.id,candidate.id)).record.values[f('面试状态').id],'已入职');
  const newHires=await sheet('HR_NEW_HIRES');const row=(await admin.query(newHires.id,{})).records[0];assert.equal(row.hrEmployeeId,result[0].employeeId);
  const checklist=newHires.detail.fields.find(v=>v.name==='劳动合同核对')!;
  await admin.saveRecord(newHires.id,row.id,{version:row.version,schemaVersion:newHires.detail.table.schemaVersion,values:{[checklist.id]:'已核对'}},key());
  assert.equal((await admin.record(newHires.id,row.id)).record.values[checklist.id],'已核对');
  assert.ok((await service.history(newHires.id,row.id)).logs.some(l=>l.action==='HR_RECRUITMENT_CONVERT'));
  await assert.rejects(admin.saveRecord(t.id,candidate.id,{schemaVersion:t.detail.table.schemaVersion,version:2,values:{[f('面试状态').id]:'已淘汰'}},key()),/HR_RECRUITMENT_ALREADY_CONVERTED/);
  const readOnly=new HrPersonnelService(db,context(actor.userId,false,['hr.worksheet.read']));
  await assert.rejects(readOnly.convert(t.id,candidate.id,{version:2,employee:data}),/COLLAB_FORBIDDEN/);
});

test('legacy records need explicit association and conflicts never overwrite existing supplemental values',async()=>{
  const e=await employee(),t=await sheet('HR_ROSTER');const note=t.detail.fields.find(f=>f.name==='社保情况')!;
  const original=await db.collabRecord.create({data:{tableId:t.id,createdBy:actor.userId,updatedBy:actor.userId,ownerId:actor.userId,values:{[note.id]:'历史已核对'}}});
  const service=new HrPersonnelService(db,actor);
  const result=await service.linkLegacy(t.id,original.id,{employeeId:e.id,version:original.version});
  assert.equal((await admin.record(t.id,result.recordId)).record.values[note.id],'历史已核对');
  assert.equal((await db.collabRecord.findUniqueOrThrow({where:{id:original.id}})).archived,true);
  const conflict=await db.collabRecord.create({data:{tableId:t.id,createdBy:actor.userId,updatedBy:actor.userId,ownerId:actor.userId,values:{[note.id]:'冲突内容'}}});
  await assert.rejects(service.linkLegacy(t.id,conflict.id,{employeeId:e.id,version:1}),/HR_LEGACY_VALUE_CONFLICT/);
  assert.equal((await db.collabRecord.findUniqueOrThrow({where:{id:conflict.id}})).archived,false);
  assert.equal((await admin.query(t.id,{})).records.filter(r=>r.hrEmployeeId===e.id).length,1);
});

test('scheduled transfers leave current assignments untouched, execute once and stop after permission or version changes',async()=>{
  const e=await employee(),service=new HrAppointmentService(db,actor);
  const future=new Date(Date.now()+86400000).toISOString();
  const plan=await service.plan(e.id,{employeeVersion:e.version,organizationId:branch,positionId:branchPos,kind:'TRANSFER',effectiveAt:future});
  assert.equal(plan.status,'PENDING');assert.equal((await db.employeeAssignment.findFirstOrThrow({where:{employeeId:e.id,endedAt:null}})).organizationId,org);
  await assert.rejects(service.plan(e.id,{employeeVersion:e.version,organizationId:branch,positionId:branchPos,kind:'TRANSFER',effectiveAt:future}),/HR_APPOINTMENT_PENDING/);
  await db.hrAppointmentPlan.update({where:{id:plan.id},data:{effectiveAt:new Date(Date.now()-1000)}});
  await Promise.all([applyDueAppointments(db),applyDueAppointments(db)]);
  assert.equal((await db.hrAppointmentPlan.findUniqueOrThrow({where:{id:plan.id}})).status,'APPLIED');
  assert.equal(await db.employeeAssignment.count({where:{employeeId:e.id,assignmentType:'PRIMARY',endedAt:null}}),1);
  assert.equal((await db.employeeAssignment.findFirstOrThrow({where:{employeeId:e.id,endedAt:null}})).organizationId,branch);
  const current=await db.employee.findUniqueOrThrow({where:{id:e.id}});
  const cancelled=await service.plan(e.id,{employeeVersion:current.version,organizationId:org,positionId:pos,kind:'TRANSFER',effectiveAt:future});
  await service.cancel(e.id,cancelled.id);assert.equal((await db.hrAppointmentPlan.findUniqueOrThrow({where:{id:cancelled.id}})).status,'CANCELLED');
  const failed=await service.plan(e.id,{employeeVersion:current.version,organizationId:org,positionId:pos,kind:'TRANSFER',effectiveAt:future});
  await employees().update(e.id,{version:current.version,name:'状态已改变'});
  await db.hrAppointmentPlan.update({where:{id:failed.id},data:{effectiveAt:new Date(Date.now()-1000)}});await applyDueAppointments(db);
  assert.equal((await db.hrAppointmentPlan.findUniqueOrThrow({where:{id:failed.id}})).status,'FAILED');
  const updated=await db.employee.findUniqueOrThrow({where:{id:e.id}});
  const revoked=await service.plan(e.id,{employeeVersion:updated.version,organizationId:org,positionId:pos,kind:'TRANSFER',effectiveAt:future});
  await db.userRole.deleteMany({where:{userId:actor.userId}});
  await db.hrAppointmentPlan.update({where:{id:revoked.id},data:{effectiveAt:new Date(Date.now()-1000)}});await applyDueAppointments(db);
  assert.equal((await db.hrAppointmentPlan.findUniqueOrThrow({where:{id:revoked.id}})).status,'FAILED');
  assert.equal((await db.employeeAssignment.findFirstOrThrow({where:{employeeId:e.id,endedAt:null}})).organizationId,branch);
});
test.after(async()=>{await clearTestApplicationData(db);await db.$disconnect();});
const employees=()=>new EmployeeService(db,{actorUserId:actor.userId},actor);
const employee=(type='LAWYER')=>employees().create({employeeNo:key().slice(0,12),name:'同名测试员工',phone:'13900001234',idCard:key(),employeeType:type,entryDate:new Date().toISOString().slice(0,10),primaryOrganizationId:org,primaryPositionId:pos});
async function sheet(kind:string){const t=await admin.createTable(base,{name:kind,template:kind},key());return {...t,detail:await admin.describe(t.id)};}

test('employee IDs deduplicate concurrent refreshes; live fields follow master, supplements survive and cannot overwrite master',async()=>{
  const [a,b]=await Promise.all([employee(),employee()]); const t=await sheet('HR_ROSTER');
  const reads=await Promise.all([admin.query(t.id,{}),admin.query(t.id,{})]);assert.equal(reads[0].total,2);
  const row=reads[0].records.find(r=>r.hrEmployeeId===a.id)!;const field=(name:string)=>t.detail.fields.find(f=>f.name===name)!;
  const note=field('社保情况');
  const supplement=await admin.saveRecord(t.id,row.id,{schemaVersion:t.detail.table.schemaVersion,version:row.version,values:{[note.id]:'已核对'}},key());
  await admin.reverseRecordOperation(t.id,supplement.operationId,{direction:'undo'},key());
  await admin.reverseRecordOperation(t.id,supplement.operationId,{direction:'redo'},key());
  await employees().update(a.id,{name:'更名员工',version:a.version});
  const next=(await admin.query(t.id,{})).records.find(r=>r.id===row.id)!;
  assert.equal(next.values[field('姓 名').id],'更名员工');assert.equal(next.values[note.id],'已核对');
  assert.ok((await admin.query(t.id,{})).records.some(r=>r.hrEmployeeId===b.id));
  await assert.rejects(admin.saveRecord(t.id,row.id,{schemaVersion:t.detail.table.schemaVersion,version:next.version,values:{[field('姓 名').id]:'伪造姓名'}},key()),/COLLAB_READONLY_FIELD/);
  await assert.rejects(admin.saveRecord(t.id,undefined,{schemaVersion:t.detail.table.schemaVersion,values:{}},key()),/COLLAB_USE_BUSINESS_ACTION|COLLAB_FORBIDDEN/);
  await assert.rejects(admin.deleteRecords(t.id,{schemaVersion:t.detail.table.schemaVersion,records:[{id:next.id,version:next.version}]},key()),/COLLAB_USE_BUSINESS_ACTION|COLLAB_FORBIDDEN/);
  assert.equal(await db.employee.count(),2);
});
test('interns are explicit; transfers update headquarters and branch lists; offboarding moves the employee to leavers',async()=>{
  const a=await employee(),intern=await employee('INTERN_LAWYER');
  const hq=await sheet('HR_HQ_LAWYERS'),branches=await sheet('HR_BRANCH_LAWYERS'),interns=await sheet('HR_INTERNS'),leavers=await sheet('HR_LEAVERS');
  assert.deepEqual((await admin.query(interns.id,{})).records.map(r=>r.hrEmployeeId),[intern.id]);
  assert.equal((await admin.query(hq.id,{})).total,1);assert.equal((await admin.query(branches.id,{})).total,0);
  const moved=await new EmployeeAssignmentService(db,{actorUserId:actor.userId},actor).transferPrimary(a.id,{organizationId:branch,positionId:branchPos,employeeVersion:a.version});
  assert.equal((await admin.query(hq.id,{})).total,0);assert.equal((await admin.query(branches.id,{})).total,1);
  const historical=(await admin.query(hq.id,{includePersonnelHistory:true})).records[0];assert.equal(historical.hrEmployeeId,a.id);assert.equal(historical.writable,false);
  assert.equal((await admin.record(hq.id,historical.id)).record.writable,false);
  await employees().leave(a.id,{version:moved.version,leaveDate:new Date().toISOString().slice(0,10),handoverConfirmed:true});
  assert.equal((await admin.query(branches.id,{})).total,0);assert.equal((await admin.query(leavers.id,{})).total,1);
  assert.equal((await db.employee.findUniqueOrThrow({where:{id:intern.id}})).status,'PROBATION');
});
test('work contacts do not publish private phones; backend conceals private cells and scopes records to organization',async()=>{
  const a=await employee();const contacts=await sheet('HR_CONTACTS');const roster=await sheet('HR_ROSTER');
  const reader=new DriveService(db,context(actor.userId,false,['hr.worksheet.read']));
  const data=JSON.stringify(await reader.query(roster.id,{}));assert.ok(!data.includes('13900001234'));assert.ok(!data.includes('hr:v1:'));
  const c=(await admin.query(contacts.id,{})).records[0];const work=contacts.detail.fields.find(f=>f.name==='工作电话')!;
  assert.equal(c.values[work.id],null);
  const raw=await db.collabRecord.findUniqueOrThrow({where:{id:c.id}});assert.ok(!JSON.stringify(raw).includes('13900001234'));
  const other=key();await db.organization.create({data:{id:other,code:key(),name:'外部组织',type:'FIRM',path:'/'+other}});
  const otherPos=await db.position.create({data:{categoryCode:"LAWYER",code:key(),name:'外部岗位',organizationId:other}});
  await employees().create({employeeNo:'OUTSIDE',name:'不可见员工',phone:'13999999999',employeeType:'LAWYER',entryDate:'2026-01-01',primaryOrganizationId:other,primaryPositionId:otherPos.id});
  assert.deepEqual((await admin.query(roster.id,{})).records.map(r=>r.hrEmployeeId),[a.id]);
});

test('self-only grants remain bounded after sync; private exports and historical attachments require the same permissions',async()=>{
  const e=await employee();await employee();const t=await sheet('HR_ROSTER');
  const member=await db.user.create({data:{username:'self-reader',password:'unused',employeeId:e.id}});
  const role=await db.role.create({data:{name:'本人资料',code:key(),type:'BUSINESS'}});await db.userRole.create({data:{userId:member.id,roleId:role.id}});
  const baseRow=await db.collabBase.findUniqueOrThrow({where:{id:base}});
  await admin.saveMember(baseRow.workspaceId,{principalType:'ROLE',principalId:role.id,role:'READER',rowScope:'SELF',canCreate:false,baseId:base},key());
  const reader=new DriveService(db,{...context(member.id,false,['hr.worksheet.read','data.bulk_export']),employeeId:e.id});
  const rows=await reader.query(t.id,{});assert.deepEqual(rows.records.map(r=>r.hrEmployeeId),[e.id]);
  const exported=JSON.stringify(await reader.exportRecords(t.id,{}));assert.ok(!exported.includes(e.phone!));
  const file=await db.collabAttachment.create({data:{tableId:t.id,ownerId:actor.userId,name:'合成合同.pdf',mimeType:'application/pdf',size:1,storageKey:key()}});
  const fileField=t.detail.fields.find(f=>f.type==='FILE')!;
  const row=rows.records[0];await admin.saveRecord(t.id,row.id,{schemaVersion:t.detail.table.schemaVersion,version:row.version,values:{[fileField.id]:[file.id]}},key());
  await assert.rejects(reader.attachment(t.id,file.id),/COLLAB_FORBIDDEN/);
  await employees().leave(e.id,{version:e.version,leaveDate:new Date().toISOString().slice(0,10),handoverConfirmed:true});
  const historic=(await admin.query(t.id,{includePersonnelHistory:true})).records.find(r=>r.id===row.id)!;
  assert.equal(historic.writable,false);assert.deepEqual(historic.values[fileField.id],[file.id]);
  assert.equal((await admin.attachment(t.id,file.id)).id,file.id);
  await assert.rejects(reader.query(t.id,{includePersonnelHistory:true}),/COLLAB_FORBIDDEN/);
  assert.equal((await db.user.findUniqueOrThrow({where:{id:member.id}})).status,'DISABLED');
});

test('explicit headquarters under a BRANCH node fixes real-world office classification without changing staff or losing history',async()=>{
  const {OrganizationService}=await import('../../app/application/master-data/organization-service');
  const service=new OrganizationService(db,{actorUserId:actor.userId},actor);
  const h=await service.create({code:'OFFICE_HQ',name:'机构甲（名称不决定分类）',type:'BRANCH',parentId:org});
  const dept=await service.create({code:'OFFICE_DEPT',name:'律师部',type:'DEPARTMENT',parentId:h.id});
  const hp=await db.position.create({data:{code:key(),name:'律师',categoryCode:'LAWYER',organizationId:dept.id}});
  const e=await employees().create({employeeNo:'OFFICE-HQ',name:'总所虚拟律师',phone:'00000000001',employeeType:'LAWYER',entryDate:'2026-01-01',primaryOrganizationId:dept.id,primaryPositionId:hp.id});
  const b=await employees().create({employeeNo:'OFFICE-BRANCH',name:'分所虚拟律师',phone:'00000000002',employeeType:'LAWYER',entryDate:'2026-01-01',primaryOrganizationId:branch,primaryPositionId:branchPos});
  const hq=await sheet('HR_HQ_LAWYERS'),bs=await sheet('HR_BRANCH_LAWYERS');
  const erroneous=(await admin.query(bs.id,{})).records.find(r=>r.hrEmployeeId===e.id)!;assert.ok(erroneous);
  const before=await db.employee.findMany({orderBy:{id:'asc'}});const assignments=await db.employeeAssignment.findMany({orderBy:{id:'asc'}});
  const changed=await service.update(h.id,{version:h.version,isHeadquarters:true});assert.equal(changed.isHeadquarters,true);
  assert.deepEqual((await admin.query(hq.id,{})).records.map(r=>r.hrEmployeeId),[e.id]);
  assert.deepEqual((await admin.query(bs.id,{})).records.map(r=>r.hrEmployeeId),[b.id]);
  const archived=(await admin.query(bs.id,{includePersonnelHistory:true})).records.find(r=>r.id===erroneous.id)!;assert.equal(archived.archived,true);assert.equal(archived.writable,false);
  await service.update(h.id,{version:changed.version,name:'重命名后依旧是总所'});
  assert.deepEqual((await admin.query(hq.id,{})).records.map(r=>r.hrEmployeeId),[e.id]);
  assert.deepEqual(await db.employee.findMany({orderBy:{id:'asc'}}),before);assert.deepEqual(await db.employeeAssignment.findMany({orderBy:{id:'asc'}}),assignments);
  await assert.rejects(service.update(dept.id,{version:dept.version,isHeadquarters:true}),/VALIDATION_FAILED/);
  const denied=new OrganizationService(db,{actorUserId:actor.userId},context(actor.userId,false,['organization.update']));
  await assert.rejects(denied.update(h.id,{version:changed.version+1,isHeadquarters:false}));
});
