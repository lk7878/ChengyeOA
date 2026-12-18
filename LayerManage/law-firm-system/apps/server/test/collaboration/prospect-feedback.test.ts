import { signingOptions } from '../../app/application/collaboration/prospect-customers';
import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID as key } from 'node:crypto';
import { Prisma, PrismaClient } from '@prisma/client';
import { clearTestApplicationData,createTestPrisma } from '../helpers/test-database';
import { CollaborationService } from '../../app/application/collaboration/collaboration-service';
import { medicalOptions,medicalCustomer } from '../../app/application/collaboration/medical-assessment';
import { AuthorizationContext } from '../../app/application/authorization/authorization-service';
import { PERMISSION_CATALOG } from '../../app/domain/authorization/permission-catalog';
let db:PrismaClient,svc:CollaborationService,owner:AuthorizationContext,staff:AuthorizationContext,other:AuthorizationContext,org:string,workspace:string,base:string;
const context=(userId:string,root=false):AuthorizationContext=>({userId,employeeId:null,isSystemSuperAdmin:root,isSystemAdmin:false,evaluatedAt:new Date(),permissionCodes:PERMISSION_CATALOG.map(p=>p.code),fieldRules:[],grants:PERMISSION_CATALOG.map(p=>({sourceType:'ROLE',sourceId:'fixture',permissionCode:p.code,resource:p.resource,scopeIds:['ALL'],validUntil:null}))});
const code=(c:string)=>(e:unknown)=>(e as {code:string}).code===c;
test.before(()=>{db=createTestPrisma();});
test.beforeEach(async()=>{
  await clearTestApplicationData(db);org=key();await db.organization.create({data:{id:org,code:org,name:'总所',type:'FIRM',path:'/'+org}});
  const users=await Promise.all(['root','staff','other'].map(username=>db.user.create({data:{username,password:'unused'}})));
  [owner,staff,other]=users.map((u,i)=>context(u.id,i===0));svc=new CollaborationService(db,owner);
  workspace=(await svc.createWorkspace({name:'原工作区',organizationId:org},key())).id;
  base=(await svc.createBase(workspace,{name:'原目录'},key())).id;
  await db.collabBase.update({where:{id:base},data:{moduleSource:'FOLLOWS'}});
});
test.after(async()=>{await clearTestApplicationData(db);await db.$disconnect();});

async function create(name:string, template='LAWYER_PROSPECTS',baseId=base) {
  const {id}=await svc.createTable(baseId,{name,template},key());
  const {fields}=await svc.describe(id);
  const col=(name:string)=>fields.find(f=>f.name===name)!.id;
  const add=(data:Record<string,unknown>)=>svc.saveRecord(id,undefined,{schemaVersion:1,
    values:Object.fromEntries(Object.entries(data).map(([name,v])=>[col(name),v]))},key());
  return {id,col,add};
}
const info={客户姓名:'同名客户',联系方式:'13800001234',地区:'渝北'};
test('网销客资转公海，状态重选、跨表重复和领取后再编辑均不重复建线索',async()=>{
  const t=await create('美团客资表');
  const row=await t.add({...info,客户状态:'待邀约'});
  const change=(version:number,status:string)=>svc.saveRecord(t.id,row.id,{schemaVersion:1,version,values:{[t.col('客户状态')]:status}},key());
  assert.equal(await db.lead.count(),0);
  await change(1,'放弃');
  const lead=await db.lead.findFirstOrThrow();
  assert.equal(lead.poolStatus,'PUBLIC');assert.equal(lead.branchId,org);assert.equal(lead.assignedTo,null);
  assert.equal(lead.name,info.客户姓名);assert.equal(lead.phone,info.联系方式);
  await change(2,'纯咨询');
  const b=await create('高德客资表');
  await b.add({...info,客户状态:'纯咨询'});
  await b.add({...info,联系方式:'13800001235',客户状态:'纯咨询'});
  assert.equal(await db.lead.count(),2);
  await db.lead.update({where:{id:lead.id},data:{poolStatus:'PRIVATE'}});
  await change(3,'未跟进');await change(4,'放弃');
  assert.equal(await db.lead.count(),2);
  assert.equal((await db.lead.findUniqueOrThrow({where:{id:lead.id}})).poolStatus,'PRIVATE');
  await assert.rejects(b.add({...info,客户状态:'放弃'}),code('PROSPECT_POOL_CONFLICT'));
});
test('缺少电话、权限不足与失败批次回滚，其他模块同名列不触发',async()=>{
  const t=await create('自上门客资表');
  await assert.rejects(t.add({客户姓名:'未填写电话',客户状态:'纯咨询'}),code('PROSPECT_PHONE_REQUIRED'));
  const row=await t.add(info);
  const restricted=new CollaborationService(db,{...owner,permissionCodes:owner.permissionCodes.filter(c=>c!=='lead.create')});
  await assert.rejects(restricted.saveRecord(t.id,row.id,{schemaVersion:1,version:1,values:{[t.col('客户状态')]:'放弃'}},key()),code('PROSPECT_POOL_FORBIDDEN'));
  await assert.rejects(svc.importRecords(t.id,{schemaVersion:1,records:['13800001111','无'].map(phone=>({
    [t.col('客户姓名')]:'测试',[t.col('客户状态')]:'纯咨询',[t.col('联系方式')]:phone,
  }))},key()));
  const otherBase=await svc.createBase(workspace,{name:'其他目录'},key());
  const unlinked=await create('其他客资表','LAWYER_PROSPECTS',otherBase.id);
  await unlinked.add({...info,客户状态:'放弃'});
  assert.equal(await db.lead.count(),0);
  assert.equal(await db.collabRecord.count({where:{tableId:t.id}}),1);
});
test('病例只选刘佳律师的客资，签约按姓名跨表选取，保存、撤销和重做保留正确关联',async()=>{
  const a=await create('刘佳律师客资表'),b=await create('美团客资表');
  const first=await a.add(info),second=await b.add({...info,联系方式:'13900001234'});
  const m=await create('病例评估表','MEDICAL_ASSESSMENT'),s=await create('签约转化表','SIGNING_CONVERSION');
  await db.collabTable.update({where:{id:s.id},data:{followSupportKind:null}});
  assert.equal(((await svc.describe(s.id)).fields.find(f=>f.name==='客户姓名')!.options as Prisma.JsonObject).signingCustomer,true);
  const refA=a.id+':'+first.id,refB=b.id+':'+second.id;
  assert.deepEqual((await medicalOptions(db,owner,m.id,'同名')).map(o=>o.value),[refA]);
  await assert.rejects(m.add({ID:'无效',关联客户:refB}),code('COLLAB_INVALID_SOURCE'));
  const mr=await m.add({ID:'1',关联客户:refA});
  const values=(await svc.record(m.id,mr.id)).record.values;
  assert.equal(values[m.col('患者姓名')],info.客户姓名);assert.equal(values[m.col('联系电话')],info.联系方式);
  assert.equal(values[m.col('地区')],info.地区);
  assert.equal((await signingOptions(db,owner,s.id,'同名')).length,2);
  assert.deepEqual(await signingOptions(db,owner,s.id,'不匹配'),[]);
  const row=await s.add({签约ID:'1',客户姓名:{prospectRef:refB,label:'伪造'}});
  const linked=()=>db.collabRelation.findFirstOrThrow({where:{sourceRecordId:row.id}}).then(r=>r.targetRecordId);
  assert.equal(await linked(),second.id);
  const name=s.col('客户姓名');
  assert.equal((await svc.record(s.id,row.id)).record.values[name],info.客户姓名);
  const edit=await svc.saveRecord(s.id,row.id,{version:1,schemaVersion:1,values:{[name]:{prospectRef:refA}}},key());
  assert.equal(await linked(),first.id);
  await svc.reverseRecordOperation(s.id,edit.operationId,{direction:'undo'},key());assert.equal(await linked(),second.id);
  await svc.reverseRecordOperation(s.id,edit.operationId,{direction:'redo'},key());assert.equal(await linked(),first.id);
  await assert.rejects(medicalCustomer(db,other,refA,base),code('COLLAB_FORBIDDEN'));
  await db.collabMember.create({data:{workspaceId:workspace,principalId:staff.userId,role:'EDITOR',rowScope:'ALL'}});
  assert.deepEqual(await signingOptions(db,staff,s.id,''),[]);
  await assert.rejects(medicalCustomer(db,staff,refA,base),code('COLLAB_NOT_FOUND'));
  await db.collabRecord.update({where:{id:first.id},data:{archived:true}});
  await assert.rejects(s.add({签约ID:'2',客户姓名:{prospectRef:refA}}),code('COLLAB_NOT_FOUND'));
});
