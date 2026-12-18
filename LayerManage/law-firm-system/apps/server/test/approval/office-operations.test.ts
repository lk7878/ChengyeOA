import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID as key } from 'node:crypto';
import { PrismaClient } from '@prisma/client';
import { clearTestApplicationData, createTestPrisma } from '../helpers/test-database';
import { WorkflowService } from '../../app/application/workflow/workflow-service';
import { upgradeOfficeLedgers, upgradeOfficeCostMenu } from '../../scripts/maintenance/office-ledger-links';
import { CostService } from '../../app/application/finance/cost-service';
import { ensureExpenseSettlementFields } from '../../app/application/collaboration/administrative-expenses';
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
 const paymentNotice = () => db.notification.findUniqueOrThrow({
   where: { deduplicationKey: `office-ready:${r.id}:${admin.actor.userId}` },
 });
 assert.equal((await paymentNotice()).isRead, false);
 assert.equal((await paymentNotice()).title, '报销待付款');
 const next=await request(i.id);
 await assert.rejects(office(admin).execute(r.id,{...pay,version:next.version,amount:51},key()),/超过/);
 const results=await Promise.allSettled([1,2].map(()=>office(admin).execute(r.id,{...pay,version:next.version,amount:50},key())));
 assert.equal(results.filter(r=>r.status==='fulfilled').length,1);assert.equal((await request(i.id)).status,'COMPLETED');
 assert.equal(await db.costEntry.count(),1);assert.equal(await db.officeExecution.count(),2);
 assert.equal((await paymentNotice()).isRead, true);
 assert.equal((await paymentNotice()).title, '报销已付款');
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
 const dispatchNotice=()=>db.notification.findUniqueOrThrow({where:{deduplicationKey:`office-ready:${r.id}:${reviewer.actor.userId}`}});
 assert.equal((await dispatchNotice()).isRead,false);
 r=await request(i.id);assert.equal(r.status,'PARTIAL');
 await assert.rejects(office(reviewer).execute(r.id,{...payload,version:r.version,quantities:{'0':5}},key()),/库存不足/);
 assert.equal(await db.officeExecution.count(),1);assert.deepEqual((await request(i.id)).fulfilled,{'0':'3'});
 await stock(3);r=await request(i.id);
 const res=await Promise.allSettled([1,2].map(()=>office(reviewer).execute(r.id,{...payload,version:r.version,quantities:{'0':5}},key())));
 assert.equal(res.filter(r=>r.status==='fulfilled').length,1);assert.equal((await request(i.id)).status,'COMPLETED');
 assert.equal((await dispatchNotice()).isRead,true);
 assert.equal((await dispatchNotice()).title,'办公用品已发放');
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


test('reimbursement links, invoice confirmation and worksheet settlement remain scoped and idempotent', async()=>{
 const i=await reimb(); await act(reviewer,i.id,'APPROVE',{values:{approvedAmount:90}});
 let r=await request(i.id);
 const fields=(await drive.describe(expense)).fields;
 const field=(name:string)=>fields.find(f=>(f.options as {inventoryKey?:string}).inventoryKey===name)!.id;
 const ledger=async()=> (await drive.record(expense,r.ledgerRecordId!)).record;
 assert.equal((await ledger()).values[field('报销已付金额')],'0.00');
 assert.equal((await ledger()).values[field('报销待付金额')],'90.00');
 assert.equal((await ledger()).values[field('报销付款状态')],'待付款');
 assert.equal((await ledger()).writable,false);
 assert.equal((await office(admin).list({request:r.id})).rows[0].links.length,2);
 assert.deepEqual((await office(applicant).list({request:r.id})).rows[0].links,[]);
 assert.equal((await office(applicant).list({request:r.id})).rows[0].canRegisterInvoice,false);
 assert.equal((await office(outsider).list({request:r.id})).total,0);
 assert.equal((await office(admin).list({workflow:i.id})).total,1);
 const costService=new CostService(db,{actorUserId:admin.actor.userId},admin.actor);
 assert.equal((await costService.getCostEntry(r.costEntryId!)).sourceWorkflowId,i.id);
 await assert.rejects(costService.updateCostEntry(r.costEntryId!,{amount:1,version:1}));
 const proof=await admin.upload('合成发票.pdf',Buffer.from('%PDF-1.4 synthetic invoice'));
 const invoice={version:r.version,occurredAt:new Date().toISOString(),action:'INVOICE' as const,received:true,proofIds:[proof.id],note:'核对发票'};
 await assert.rejects(office(applicant).execute(r.id,invoice,key()),/权限/);
 await assert.rejects(office(admin).execute(r.id,{...invoice,proofIds:[]},key()),/发票附件/);
 const foreign=await applicant.upload('他人凭证.pdf',Buffer.from('%PDF-1.4 not owned'));
 await assert.rejects(office(admin).execute(r.id,{...invoice,proofIds:[foreign.id]},key()),/不可用/);
 const k=key(),event=await office(admin).execute(r.id,invoice,k);
 assert.equal((await office(admin).execute(r.id,invoice,k)).id,event.id);
 await assert.rejects(office(admin).execute(r.id,{...invoice,received:false},k),/请求编号/);
 assert.equal((await ledger()).values[field('发票是否收到')],'是');
 assert.equal((await office(admin).list({request:r.id})).rows[0].invoiceReceived,true);
 assert.equal(String((await office(admin).list()).totals.paid),'0');
 assert.deepEqual((await applicant.download(proof.id,i.id)).bytes,Buffer.from('%PDF-1.4 synthetic invoice'));
 await assert.rejects(outsider.download(proof.id,i.id));
 r=await request(i.id);
 const pay={version:r.version,occurredAt:new Date().toISOString(),amount:40,method:'银行转账',account:'虚拟账户',proofIds:[proof.id]};
 await office(admin).execute(r.id,pay,key());
 assert.equal((await ledger()).values[field('报销已付金额')],'40.00');
 assert.equal((await ledger()).values[field('报销待付金额')],'50.00');
 assert.equal((await ledger()).values[field('报销付款状态')],'部分付款');
 const query=await drive.query(expense,{config:{filter:{fieldId:field('报销待付金额'),operator:'gt',value:0}}});
 assert.equal(query.total,1);assert.equal(query.records[0].officeRequestId,r.id);
 r=await request(i.id);await office(admin).execute(r.id,{...pay,version:r.version,amount:50},key());
 assert.equal((await ledger()).values[field('报销付款状态')],'已付清');
 assert.equal((await drive.query(expense,{config:{filter:{fieldId:field('报销付款状态'),operator:'eq',value:'已付清'}}})).total,1);
 assert.equal((await ledger()).values[field('报销待付金额')],'0.00');
 r=await request(i.id);
 assert.equal((await office(admin).list()).rows[0].canRegisterInvoice,true);
 await office(admin).execute(r.id,{...invoice,version:r.version,received:false,proofIds:[],note:'发票退回补正'},key());
 assert.equal((await ledger()).values[field('发票是否收到')],'否');
 assert.equal((await office(admin).list()).rows[0].invoiceReceived,false);
 assert.equal(String((await request(i.id)).paidAmount),'90');
 assert.equal((await request(i.id)).status,'COMPLETED');
 assert.equal(await db.costEntry.count(),1);
 assert.equal(await db.collabRecord.count({where:{officeRequestId:r.id}}),1);
 assert.equal(String((await office(admin).list()).totals.paid),'90');
 await assert.rejects(office(admin).execute(r.id,{...pay,version:(await request(i.id)).version,amount:1},key()),/未办完/);
});

test('legacy expense schema gains settlement fields once and leaves manual expenses blank', async()=>{
 const fields=(await drive.describe(expense)).fields;
 const added=fields.filter(f=>String((f.options as {inventoryKey?:string}).inventoryKey).startsWith('报销'));
 await db.collabField.deleteMany({where:{id:{in:added.map(f=>f.id)}}});
 const before=await db.collabTable.findUniqueOrThrow({where:{id:expense}});
 assert.equal(await db.$transaction(tx=>ensureExpenseSettlementFields(tx,expense)),true);
 assert.equal(await db.$transaction(tx=>ensureExpenseSettlementFields(tx,expense)),false);
 const detail=await drive.describe(expense);assert.equal(detail.table.schemaVersion,before.schemaVersion+1);
 const f=Object.fromEntries(detail.fields.map(f=>[f.name,f.id]));
 const row=await drive.saveRecord(expense,undefined,{schemaVersion:detail.table.schemaVersion,values:{[f['采购日期']]:new Date().toISOString(),[f['申请人']]:'虚拟行政',[f['产品名称']]:'手工费用',[f['数量']]:2,[f['单价']]:'15.50'}},key());
 const record=(await drive.record(expense,row.id)).record;
 assert.equal(record.values[f['费用金额']],'31.00');
 assert.equal(record.values[f['报销已付金额']],null);
 assert.equal(record.values[f['报销待付金额']],null);
 assert.equal(record.values[f['报销付款状态']],null);
 await assert.rejects(drive.saveRecord(expense,row.id,{schemaVersion:detail.table.schemaVersion,version:record.version,values:{[f['报销付款状态']]:'已付清'}},key()),/READONLY/);
 assert.equal(await db.costEntry.count(),0);
});


test('cost worksheet uses approval organization snapshot and upgrades only ambiguous default names',async()=>{
 const i=await reimb();await act(reviewer,i.id,'APPROVE',{values:{approvedAmount:90}});
 const r=await request(i.id),expenseBase=await db.collabTable.findUniqueOrThrow({where:{id:expense},include:{base:{include:{workspace:true}}}});
 const root=expenseBase.base.workspace.moduleParentId!;
 const fw=(await drive.provisionModuleWorkspace(root,{source:'COSTS'},key())).id;
 const fb=(await drive.createDriveBase(fw,{name:'合成财务',moduleSource:'COSTS',connectBusiness:true},key())).id;
 const table=await db.collabTable.findFirstOrThrow({where:{baseId:fb}});
 await db.collabTable.update({where:{id:table.id},data:{name:'费用报销'}});
 const extra=await drive.createTable(fb,{name:'自定义成本名称',source:'COSTS'},key());
 const dry=await upgradeOfficeLedgers(db,admin.actor.userId);
 assert.equal(dry.find(t=>t.id===table.id)!.nextName,'财务成本台账');
 assert.equal((await db.collabTable.findUniqueOrThrow({where:{id:table.id}})).name,'费用报销');
 await upgradeOfficeLedgers(db,admin.actor.userId,true);
 const version=(await db.collabTable.findUniqueOrThrow({where:{id:table.id}})).schemaVersion;
 await upgradeOfficeLedgers(db,admin.actor.userId,true);
 assert.equal((await db.collabTable.findUniqueOrThrow({where:{id:table.id}})).schemaVersion,version);
 assert.equal((await db.collabTable.findUniqueOrThrow({where:{id:extra.id}})).name,'自定义成本名称');
 // Historical imported costs remain discoverable from finance even when kept in an administrative base.
 await db.collabTable.update({where:{id:table.id},data:{baseId:expenseBase.baseId,originBaseId:fb}});
 assert.ok((await drive.businessTables({source:'COSTS'})).tables.some(t=>t.id===table.id));
 assert.equal((await drive.businessTables({source:'COSTS'})).tables.find(t=>t.id===table.id)!.moduleSource,'COSTS');
 const administrative=await drive.businessTables({source:'INVENTORY_MOVEMENTS'});
 assert.ok(!administrative.tables.some(t=>t.id===table.id));
 assert.ok(administrative.tables.some(t=>t.id===expense));
 assert.ok((await drive.businessTables({source:'COSTS',recordId:r.costEntryId!})).tables.some(t=>t.id===table.id));
 assert.equal((await db.collabTable.findUniqueOrThrow({where:{id:table.id}})).baseId,expenseBase.baseId);
 await assert.rejects(new DriveService(db,applicant.actor).businessTables({source:'COSTS'}));
 await db.navigationMenu.create({data:{id:'business',version:1,nodes:[{id:'cost',label:'税务申报管理',target:'/costs',parentId:null,position:0},{id:'inventory',label:'行政事务',target:'/inventory/movements',parentId:null,position:1}]}});
 assert.equal((await upgradeOfficeCostMenu(db,admin.actor.userId)).changed,true);
 await upgradeOfficeCostMenu(db,admin.actor.userId,true);
 assert.equal((await upgradeOfficeCostMenu(db,admin.actor.userId,true)).changed,false);
 const menu=await db.navigationMenu.findUniqueOrThrow({where:{id:'business'}});
 assert.equal(menu.version,2);assert.equal((menu.nodes as Array<{label:string}>)[0].label,'成本管理');assert.equal((menu.nodes as Array<{label:string}>)[1].label,'行政事务');

 const other=key();await db.organization.create({data:{id:other,code:key(),name:'合成调任组织',type:'FIRM',path:'/'+other}});
 const pos=await db.position.create({data:{organizationId:other,code:key(),name:'合成岗位',categoryCode:'ADMIN'}});
 await db.employeeAssignment.updateMany({where:{employeeId:applicant.actor.employeeId!},data:{endedAt:new Date()}});
 await db.employeeAssignment.create({data:{employeeId:applicant.actor.employeeId!,organizationId:other,positionId:pos.id,assignmentType:'PRIMARY',startedAt:new Date()}});
 const rows=await drive.query(table.id,{});assert.equal(rows.total,1);
 assert.equal(rows.records[0].id,r.costEntryId);assert.equal(rows.records[0].officeRequestId,r.id);assert.equal(rows.records[0].writable,false);
});

test('a designated stock issuer sees only approved supplies and issues them once without reviewer or finance rights', async () => {
 const clerk = await person('desk');
 const roleId = clerk.actor.activeRoleIds![0];
 await db.collabBase.update({where:{id:stockBase},data:{inventoryManaged:true}});
 const item = await db.inventoryItem.create({data:{baseId:stockBase,code:key(),name:'固体胶',unit:'个',specification:'常规',
   category:'办公',kind:'CONSUMABLE',stock:50,createdBy:admin.actor.userId}});
 const grant = (issue:boolean) => ({[roleId]:{level:'EDITOR',rows:'ALL',fields:{},add:true,remove:false,copy:false,automate:false,
   analytics:true,share:false,import:false,business:{scopeIds:[],permissions:['inventory.read','menu.inventory','inventory.manage',...(issue?['inventory.outbound']:[])]}}});
 for(const tableId of [inbound,outbound]) {
   const rules = grant(tableId===outbound);
   await db.collabTable.update({where:{id:tableId},data:{inventoryManaged:true}});
   await db.worksheetRolePolicy.upsert({where:{tableId},create:{tableId,rules},update:{rules}});
 }
 const actor=await new AuthorizationContextLoader(db).load(clerk.actor.userId);
 const desk=new OfficeService(db,actor);
 const kind='OFFICE_SUPPLIES' as const;
 const i=await applicant.startOffice({kind,organizationId:org,content:{reason:'测试办公',lines:[
   {item:item.name,itemCode:item.code,spec:'常规',unit:item.unit,quantity:3}]}},key());
 assert.equal((await desk.list({kind})).total,0);
 await act(reviewer,i.id,'APPROVE');
 const r=await request(i.id);
 const current=async()=>Number((await db.inventoryItem.findUniqueOrThrow({where:{id:item.id}})).stock);
 assert.equal(await current(),50);
 // A different stock base in the frozen request must not be reachable through this role.
 const original = r.policySnapshot as Record<string,string>;
 await db.officeRequest.update({where:{id:r.id},data:{policySnapshot:{...original,suppliesBaseId:key()}}});
 assert.equal((await desk.list({kind})).total,0);
 await db.officeRequest.update({where:{id:r.id},data:{policySnapshot:original}});
 const list=await desk.list({kind,issueStatus:'APPROVED'});
 assert.equal(list.total,1);assert.equal(list.rows[0].canExecute,true);
 assert.equal((await office(reviewer).list({kind})).rows[0].canExecute,false);
 assert.equal((await office(outsider).list({kind})).total,0);
 const note=await db.notification.findUniqueOrThrow({where:{deduplicationKey:`office-ready:${r.id}:${actor.userId}`}});
 assert.equal(note.routeUrl,`/office-operations?kind=OFFICE_SUPPLIES&request=${r.id}`);
 assert.equal(await db.notification.count({where:{relatedId:r.id,userId:reviewer.actor.userId}}),0);
 await reimb();
 assert.equal((await desk.list({kind:'REIMBURSEMENT'})).total,0);
 await assert.rejects(desk.list({kind,issueStatus:'PENDING'}),/发放状态/);
 const payload={version:r.version,occurredAt:new Date().toISOString(),quantities:{'0':1}};
 await assert.rejects(office(reviewer).execute(r.id,payload,key()),/权限/);
 await assert.rejects(desk.execute(r.id,{...payload,quantities:{'0':4}},key()),/超过/);
 await assert.rejects(desk.execute(r.id,{...payload,quantities:{'00':3}},key()),/明细/);
 await db.inventoryItem.update({where:{id:item.id},data:{stock:0}});
 await assert.rejects(desk.execute(r.id,payload,key()),/库存不足/);
 assert.equal(await db.officeExecution.count({where:{requestId:r.id}}),0);
 await db.inventoryItem.update({where:{id:item.id},data:{stock:50}});
 const token=key();
 await desk.execute(r.id,payload,token);await desk.execute(r.id,payload,token);
 assert.equal(await current(),49);
 assert.equal((await desk.list({kind,issueStatus:'PARTIAL'})).total,1);
 assert.equal((await desk.list({kind,issueStatus:'APPROVED'})).total,0);
 const finish={...payload,version:r.version+1,quantities:{'0':2}};
 const results=await Promise.allSettled([1,2].map(()=>desk.execute(r.id,finish,key())));
 assert.equal(results.filter(x=>x.status==='fulfilled').length,1);
 assert.equal(await current(),47);
 assert.equal((await desk.list({kind,issueStatus:'COMPLETED'})).rows[0].canExecute,false);
 assert.equal(await db.officeExecution.count({where:{requestId:r.id}}),2);
 assert.equal(await db.inventoryMovement.count({where:{itemId:item.id}}),2);
 assert.equal(await db.costEntry.count(),0);
 await db.worksheetRolePolicy.update({where:{tableId:outbound},data:{rules:grant(false)}});
 assert.equal((await desk.list({kind})).total,0);
});

test('review notices follow their exact task, including withdrawal, rework, and concurrent signers', async () => {
  const messages = (id: string, actor: WorkflowService) => db.notification.findMany({
    where: { relatedId: id, userId: actor.actor.userId, isRead: false },
  });
  const submitted = await reimb();
  await act(applicant, submitted.id, 'WITHDRAW');
  const [withdrawn] = await messages(submitted.id, applicant);
  assert.equal(withdrawn.title, '您的日常报销已撤回');
  const closed = await db.notification.findFirstOrThrow({
    where: { relatedId: submitted.id, userId: reviewer.actor.userId },
  });
  assert.equal(closed.title, '该申请已撤回，无需审批');
  assert(closed.isRead);

  const i = await reimb();
  await assert.rejects(act(reviewer, i.id, 'REJECT'), /请填写/);
  assert.equal((await messages(i.id, reviewer)).length, 1);
  await act(reviewer, i.id, 'RETURN', { returnNode: 'start', remark: '请补充凭证' });
  const [returned] = await messages(i.id, applicant);
  assert.equal(returned.title, '您的日常报销已退回，请修改后重新提交');
  assert.match(returned.content, /请补充凭证/);
  assert.equal((await messages(i.id, reviewer)).length, 0);
  await act(applicant, i.id, 'RESUBMIT', { values: { reason: '已补充' } });
  assert.equal((await messages(i.id, applicant)).length, 0);
  assert.equal((await messages(i.id, reviewer)).length, 1);
  await act(reviewer, i.id, 'APPROVE', {
    values: { approvedAmount: 80 }, nextApproverIds: [director.actor.userId, partner.actor.userId],
  });
  await act(director, i.id, 'APPROVE');
  assert.equal((await messages(i.id, director)).length, 0);
  assert.equal((await messages(i.id, partner)).length, 1);
  await act(partner, i.id, 'REJECT', { remark: '金额有误' });
  const [rejected] = await messages(i.id, applicant);
  assert.equal(rejected.title, '您的日常报销已驳回');
  assert.match(rejected.content, /金额有误/);
  assert.equal((await messages(i.id, partner)).length, 0);
  assert.equal((await messages(i.id, outsider)).length, 0);
});
