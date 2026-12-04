import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID as key } from 'node:crypto';
import { PrismaClient } from '@prisma/client';
import { clearTestApplicationData, createTestPrisma } from '../helpers/test-database';
import { WorkflowService } from '../../app/application/workflow/workflow-service';
import { OfficeService } from '../../app/application/office/office-service';
import { AuthorizationContextLoader } from '../../app/application/authorization/authorization-context-loader';
import { DriveService } from '../../app/application/collaboration/drive-service';
import { PERMISSION_CATALOG } from '../../app/domain/authorization/permission-catalog';
import { officeItems } from '../../app/application/collaboration/inventory-worksheets';
let db: PrismaClient, admin: WorkflowService, applicant: WorkflowService, reviewer: WorkflowService, director: WorkflowService, partner: WorkflowService, outsider: WorkflowService, drive: DriveService;
let org: string, stockBase: string, expense: string, inbound: string, outbound: string, register: string;
const office = (s: WorkflowService) => new OfficeService(db,s.actor);
const perms = ['approval.read','approval.apply','approval.process'];
async function person(name: string, root = false) {
 const employee = await db.employee.create({data:{employeeNo:name,name,phone:'000',type:'ADMIN',status:'FORMAL',entryDate:new Date('2020-01-01')}});
 const u = await db.user.create({data:{username:name,password:'unused',employeeId:employee.id}});
 const r = await db.role.create({data:{code:root?'SYSTEM_SUPER_ADMIN':name,name,type:root?'SYSTEM':'BUSINESS',permissions:{create:PERMISSION_CATALOG.filter(p=>root||perms.includes(p.code)).map(p=>({permissionId:p.id}))}}});
 await db.userRole.create({data:{userId:u.id,roleId:r.id,validFrom:new Date('2020-01-01')}});
 const p = await db.position.create({data:{organizationId:org,code:key(),name:'员工',categoryCode:'ADMIN'}});
 await db.employeeAssignment.create({data:{employeeId:employee.id,organizationId:org,positionId:p.id,assignmentType:'PRIMARY',startedAt:new Date('2020-01-01')}});
 return new WorkflowService(db,await new AuthorizationContextLoader(db).load(u.id));
}
async function act(s:WorkflowService,id:string,action:string,extra:Record<string,unknown>={}) {
 const i=await db.workflowInstance.findUniqueOrThrow({where:{id}});
 return s.act(id,{action,version:i.version,...extra} as Parameters<WorkflowService['act']>[1],key());
}
const request = (id:string) => db.officeRequest.findUniqueOrThrow({where:{workflowId:id}});
async function reimb() {
 const f=await applicant.upload('凭证.pdf',Buffer.from('%PDF-1.4 synthetic voucher'));
 return applicant.startOffice({kind:'REIMBURSEMENT',organizationId:org,content:{reason:'回归报销',date:new Date().toISOString().slice(0,10),category:'交通费',amount:100,payee:'申请人',bank:'测试银行',account:'test-only',vouchers:[f.id]}},key());
}
async function stock(n:number, spec='常规', unit='个') {
 const detail=await drive.describe(inbound), f=Object.fromEntries(detail.fields.map(f=>[f.name,f.id]));
 return drive.saveRecord(inbound,undefined,{schemaVersion:detail.table.schemaVersion,values:{[f['日期']]:new Date().toISOString(),[f['产品名称']]:officeItems[0],[f['产品规格']]:spec,[f['单位']]:unit,[f['入库数量']]:n,[f['入库人']]:'测试管理员'}},key());
}
test.before(()=>{db=createTestPrisma();});
test.beforeEach(async()=>{
 await clearTestApplicationData(db); org=key();
 await db.organization.create({data:{id:org,code:key(),name:'测试总所',type:'FIRM',path:'/'+org}});
 admin=await person('admin',true); applicant=await person('applicant');reviewer=await person('reviewer');director=await person('director');partner=await person('partner');outsider=await person('outsider');
 drive=new DriveService(db,admin.actor);
 const root=(await drive.createWorkspace({name:'测试空间',organizationId:org},key())).id;
 const sw=(await drive.provisionModuleWorkspace(root,{source:'INVENTORY_ITEMS'},key())).id;
 stockBase=(await drive.createDriveBase(sw,{name:'办公用品',moduleSource:'INVENTORY_ITEMS'},key())).id;
 for(const [kind,name] of [['OFFICE_INBOUND','入库'],['OFFICE_OUTBOUND','出库'],['OFFICE_REGISTER','领用']]) {
  const t=await drive.createTable(stockBase,{name,template:kind},key());
  if(kind==='OFFICE_INBOUND') inbound=t.id; else if(kind==='OFFICE_OUTBOUND') outbound=t.id; else register=t.id;
 }
 const ew=(await drive.provisionModuleWorkspace(root,{source:'INVENTORY_MOVEMENTS'},key())).id;
 const eb=(await drive.createDriveBase(ew,{name:'行政费用',moduleSource:'INVENTORY_MOVEMENTS',connectBusiness:true},key())).id;
 expense=(await db.collabTable.findFirstOrThrow({where:{baseId:eb}})).id;
 await office(admin).savePolicy({organizationId:org,reviewerId:reviewer.actor.userId,suppliesBaseId:stockBase,expenseTableId:expense});
});
test.after(async()=>{await clearTestApplicationData(db);await db.$disconnect();});

test('all-sign, return/resubmit, immutable approved cost, partial payments and scoped visibility',async()=>{
 const i=await reimb();
 assert.equal(await db.costEntry.count(),0);
 await act(reviewer,i.id,'APPROVE',{values:{approvedAmount:80},nextApproverIds:[director.actor.userId,partner.actor.userId]});
 await act(director,i.id,'APPROVE');
 assert.equal((await request(i.id)).status,'PENDING');assert.equal(await db.costEntry.count(),0);
 await act(partner,i.id,'RETURN',{returnNode:'start',remark:'补充说明'});
 assert.equal((await db.workflowInstance.findUniqueOrThrow({where:{id:i.id}})).currentNode,'start');
 await act(applicant,i.id,'RESUBMIT',{values:{reason:'补充后的报销'}});
 await act(reviewer,i.id,'APPROVE',{values:{approvedAmount:90},nextApproverIds:[director.actor.userId,partner.actor.userId]});
 await act(partner,i.id,'APPROVE');assert.equal(await db.costEntry.count(),0);
 await act(director,i.id,'APPROVE');
 const r=await request(i.id);assert.equal(r.status,'APPROVED');assert.equal(String(r.approvedAmount),'90');assert.equal(String(r.paidAmount),'0');
 const cost=await db.costEntry.findUniqueOrThrow({where:{sourceWorkflowId:i.id}});
 assert.equal(String(cost.amount),'90');assert.equal(cost.organizationId,org);assert.equal(cost.occurredAt.toISOString(),r.approvedAt!.toISOString());
 assert.equal(await db.collabRecord.count({where:{officeRequestId:r.id}}),1);
 const ledger=await drive.record(expense,r.ledgerRecordId!);const fields=(await drive.describe(expense)).fields;
 assert.equal(ledger.record.values[fields.find(f=>f.name==='费用金额')!.id],'90.00');
 assert.equal((await office(outsider).list()).total,0);await assert.rejects(outsider.detail(i.id));
 const proof=await admin.upload('付款.pdf',Buffer.from('%PDF-1.4 synthetic paid proof'));
 const pay={version:r.version,occurredAt:new Date().toISOString(),amount:40,method:'银行转账',account:'测试账户',proofIds:[proof.id]};
 await assert.rejects(office(applicant).execute(r.id,pay,key()));
 const k=key();const event=await office(admin).execute(r.id,pay,k);assert.equal((await office(admin).execute(r.id,pay,k)).id,event.id);
 assert.equal(String((await request(i.id)).paidAmount),'40');assert.equal(await db.officeExecution.count(),1);
 const next=await request(i.id);
 await assert.rejects(office(admin).execute(r.id,{...pay,version:next.version,amount:51},key()),/超过/);
 const results=await Promise.allSettled([1,2].map(()=>office(admin).execute(r.id,{...pay,version:next.version,amount:50},key())));
 assert.equal(results.filter(r=>r.status==='fulfilled').length,1);assert.equal((await request(i.id)).status,'COMPLETED');
 assert.equal(await db.costEntry.count(),1);assert.equal(await db.officeExecution.count(),2);
 // A request from an earlier month is recognized at final approval, payments by actual date.
 await db.officeRequest.update({where:{id:r.id},data:{createdAt:new Date('2020-01-01')}});
 const today=new Date().toLocaleDateString('en-CA',{timeZone:'Asia/Shanghai'});
 const stats=await office(admin).list({kind:'REIMBURSEMENT',from:today,to:today});
 assert.equal(stats.total,0);assert.equal(String(stats.totals.requested),'0');
 assert.equal(String(stats.totals.approved),'90');assert.equal(String(stats.totals.paid),'90');assert.equal(String(stats.totals.unpaid),'0');
 assert.deepEqual(await office(outsider).cases(),[]);

 assert.equal(String((await office(applicant).list()).totals.unpaid),'0');
 assert.deepEqual((await applicant.download(proof.id,i.id)).bytes,Buffer.from('%PDF-1.4 synthetic paid proof'));await assert.rejects(outsider.download(proof.id,i.id));
 await assert.rejects(drive.deleteRecords(expense,{schemaVersion:1,records:[{id:r.ledgerRecordId!,version:1}]},key()),/COLLAB_USE_BUSINESS_ACTION/);
});

test('supplies approval never consumes stock; partial issue is atomic, serialized, idempotent and read scoped',async()=>{
 await stock(5);
 await stock(100,'大号');
 await stock(100,'常规','箱');
 const input={kind:'OFFICE_SUPPLIES' as const,organizationId:org,content:{reason:'办公',lines:[{item:officeItems[0],spec:'常规',unit:'个',quantity:8}]}};
 const k=key(),i=await applicant.startOffice(input,k);assert.equal((await applicant.startOffice(input,k)).id,i.id);
 await act(reviewer,i.id,'APPROVE');assert.equal(await db.collabRecord.count({where:{tableId:outbound}}),0);
 let r=await request(i.id);const payload={version:r.version,occurredAt:new Date().toISOString(),quantities:{'0':3}};
 await assert.rejects(office(outsider).execute(r.id,payload,key()));
 const issueKey=key();await office(reviewer).execute(r.id,payload,issueKey);await office(reviewer).execute(r.id,payload,issueKey);
 assert.equal(await db.collabRecord.count({where:{tableId:outbound}}),1);assert.equal(await db.collabRecord.count({where:{tableId:register}}),1);
 r=await request(i.id);assert.equal(r.status,'PARTIAL');
 await assert.rejects(office(reviewer).execute(r.id,{...payload,version:r.version,quantities:{'0':5}},key()),/库存不足/);
 assert.equal(await db.officeExecution.count(),1);assert.deepEqual((await request(i.id)).fulfilled,{'0':'3'});
 await stock(3);r=await request(i.id);
 const res=await Promise.allSettled([1,2].map(()=>office(reviewer).execute(r.id,{...payload,version:r.version,quantities:{'0':5}},key())));
 assert.equal(res.filter(r=>r.status==='fulfilled').length,1);assert.equal((await request(i.id)).status,'COMPLETED');
 assert.equal(await db.collabRecord.count({where:{officeRequestId:r.id}}),4);assert.equal(await db.costEntry.count(),0);
 await assert.rejects(new DriveService(db,applicant.actor).query(outbound,{}));
 assert.equal((await office(reviewer).list()).total,1);assert.equal((await office(outsider).list()).total,0);
});

test('self review, tampered values, withdrawn requests and ledger sync failure stay safe',async()=>{
 const i=await reimb();await assert.rejects(act(reviewer,i.id,'APPROVE',{values:{amount:999,approvedAmount:90}}),/只读/);
 await assert.rejects(act(reviewer,i.id,'APPROVE',{values:{approvedAmount:101}}),/核准/);
 await assert.rejects(act(reviewer,i.id,'APPROVE',{values:{approvedAmount:90},nextApproverIds:[applicant.actor.userId]}),/申请人/);
 await db.collabTable.update({where:{id:expense},data:{archived:true}});
 await assert.rejects(act(reviewer,i.id,'APPROVE',{values:{approvedAmount:90}}),/台账已停用/);
 assert.equal((await request(i.id)).status,'PENDING');assert.equal(await db.costEntry.count(),0);
 assert.equal(await db.workflowTask.count({where:{instanceId:i.id,status:'PENDING',assigneeId:reviewer.actor.userId}}),1);
 await act(applicant,i.id,'WITHDRAW');assert.equal((await request(i.id)).status,'WITHDRAWN');
 await assert.rejects(office(admin).execute((await request(i.id)).id,{version:(await request(i.id)).version,occurredAt:new Date().toISOString(),amount:1},key()));
 assert.equal(await db.approvalInstance.count(),0);
});

test('existing scoped finance grants receive payable notices; other organizations and revoked grants remain excluded', async()=>{
 const role=await db.role.findUniqueOrThrow({where:{code:'outsider'}});
 await db.rolePermission.createMany({data:PERMISSION_CATALOG.filter(p=>['payment.read','payment.create'].includes(p.code)).map(p=>({roleId:role.id,permissionId:p.id}))});
 const scope=await db.dataScope.create({data:{name:'本组织财务',scopeType:'ORG',organizationId:org,includeDescendants:true}});
 await db.roleDataScope.create({data:{roleId:role.id,resource:'payment',dataScopeId:scope.id}});
 const finance=()=>new AuthorizationContextLoader(db).load(outsider.actor.userId).then(actor=>new OfficeService(db,actor));
 const i=await reimb(); await act(reviewer,i.id,'APPROVE',{values:{approvedAmount:80}});
 const r=await request(i.id);
 assert.equal((await (await finance()).list()).rows[0].canExecute,true);
 assert.equal(await db.notification.count({where:{userId:outsider.actor.userId,deduplicationKey:`office-ready:${r.id}:${outsider.actor.userId}`}}),1);
 const otherOrg=key();await db.organization.create({data:{id:otherOrg,code:key(),name:'范围外',type:'FIRM',path:'/'+otherOrg}});
 await db.officeRequest.update({where:{id:r.id},data:{organizationId:otherOrg,organizationPath:'/'+otherOrg}});
 assert.equal((await (await finance()).list()).total,0);
 await db.officeRequest.update({where:{id:r.id},data:{organizationId:org,organizationPath:'/'+org}});
 const proof=await outsider.upload('转账凭证.pdf',Buffer.from('%PDF-1.4 finance scope'));
 await (await finance()).execute(r.id,{version:r.version,amount:20,occurredAt:new Date().toISOString(),method:'银行转账',account:'测试账户',proofIds:[proof.id]},key());
 await db.rolePermission.deleteMany({where:{roleId:role.id,permissionId:{in:PERMISSION_CATALOG.filter(p=>p.code.startsWith('payment.')).map(p=>p.id)}}});
 assert.equal((await (await finance()).list()).total,0);
 await assert.rejects((await finance()).execute(r.id,{version:r.version+1,amount:60,occurredAt:new Date().toISOString(),method:'银行转账',account:'测试账户',proofIds:[proof.id]},key()),/权限/);
});
