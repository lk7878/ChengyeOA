import { upgradeUnifiedSupplies } from '../../scripts/maintenance/upgrade-unified-supplies';
import { EmployeeService } from '../../app/application/master-data/employee-service';
import { StockService } from '../../app/application/inventory/stock-service';
import { enableStockLedger } from '../../scripts/maintenance/enable-stock-ledger';
import { InventoryService } from '../../app/application/inventory/inventory-service';
import { stockStatistics } from '../../app/application/inventory/stock-statistics';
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

async function enable(){
 for(const k of ['OFFICE_STOCK','OFFICE_STOCKTAKE','OFFICE_SUMMARY'])await drive.createTable(stockBase,{name:k,template:k},key());
 const role=await db.role.findUniqueOrThrow({where:{code:'reviewer'}});
 await db.rolePermission.createMany({data:PERMISSION_CATALOG.filter(p=>p.code.startsWith('inventory.')||p.code==='menu.inventory').map(p=>({roleId:role.id,permissionId:p.id})),skipDuplicates:true});
 reviewer=new WorkflowService(db,await new AuthorizationContextLoader(db).load(reviewer.actor.userId));
 const b=await db.collabBase.findUniqueOrThrow({where:{id:stockBase}});
 await drive.saveMember(b.workspaceId,{principalType:'ROLE',principalId:role.id,baseId:stockBase,role:'MANAGER',rowScope:'ALL',canCreate:true},key());
 await enableStockLedger(db,stockBase,admin.actor.userId);
 return new StockService(db,admin.actor);
}
test('complete receipt, reimbursement approval, partial payment, partial issue and reviewed stocktake; replay never double counts',async()=>{
 const service=await enable(),now=new Date().toISOString();
 const item=await service.createItem(stockBase,{name:'打印纸',specification:'A4',unit:'包'});
 const input={kind:'RECEIPT',occurredAt:now,supplier:'虚拟供应商',reason:'验收用打印纸',lines:[{itemId:item.id,quantity:100,price:20}]},k=key();
 const receipt=await service.create(stockBase,input,k);assert.equal((await service.create(stockBase,input,k)).id,receipt.id);assert.equal(String(receipt.amount),'2000');
 assert.equal(String((await db.inventoryItem.findUniqueOrThrow({where:{id:item.id}})).stock),'100');
 assert.equal(await db.costEntry.count(),0);
 const voucher=await admin.upload('测试报销.pdf',Buffer.from('%PDF-1.4 synthetic'));
 const claim={kind:'REIMBURSEMENT' as const,organizationId:org,content:{reason:'耗材采购',receiptNo:receipt.number,date:now.slice(0,10),category:'办公费',amount:2000,payee:'测试经办',bank:'虚拟银行',account:'test-only',vouchers:[voucher.id]}};
 const workflow=await admin.startOffice(claim,key());await assert.rejects(admin.startOffice(claim,key()),/重复报销/);
 await act(reviewer,workflow.id,'APPROVE',{values:{approvedAmount:2000}});
 let r=await request(workflow.id);assert.equal(String(r.approvedAmount),'2000');assert.equal(await db.costEntry.count(),1);
 const proof=await admin.upload('测试付款.pdf',Buffer.from('%PDF-1.4 synthetic paid'));
 for(const amount of [800,1200]) {r=await request(workflow.id);const pay={version:r.version,occurredAt:now,amount,method:'模拟登记',account:'test-only',proofIds:[proof.id]},payKey=key();const event=await office(admin).execute(r.id,pay,payKey);assert.equal((await office(admin).execute(r.id,pay,payKey)).id,event.id);}
 r=await request(workflow.id);assert.equal(String(r.paidAmount),'2000');assert.equal(r.status,'COMPLETED');assert.equal(await db.costEntry.count(),1);
 const supply=await applicant.startOffice({kind:'OFFICE_SUPPLIES',organizationId:org,content:{reason:'测试领用',lines:[{itemCode:item.code,item:item.name,spec:'A4',unit:'包',quantity:30}]}},key());
 await act(reviewer,supply.id,'APPROVE');assert.equal(String((await db.inventoryItem.findUniqueOrThrow({where:{id:item.id}})).stock),'100');
 for(const quantity of [10,20]) {const s=await request(supply.id),payload={version:s.version,occurredAt:now,quantities:{'0':quantity}},issueKey=key();const event=await office(reviewer).execute(s.id,payload,issueKey);assert.equal((await office(reviewer).execute(s.id,payload,issueKey)).id,event.id);}
 assert.equal(String((await db.inventoryItem.findUniqueOrThrow({where:{id:item.id}})).stock),'70');
 assert.equal((await stockStatistics(db,admin.actor,{kind:'OFFICE'},0,100)).list[0].quantity,'30');
 const count=await service.create(stockBase,{kind:'COUNT',occurredAt:now,reason:'实盘发现损耗2包',lines:[{itemId:item.id,actual:68}]},key());
 assert.equal(String((await db.inventoryItem.findUniqueOrThrow({where:{id:item.id}})).stock),'70');
 await assert.rejects(service.review(count.id,{version:count.version,action:'APPROVE',note:'自审'}),/权限/);
 const reviewRole=await db.role.findUniqueOrThrow({where:{code:'reviewer'}});await db.collabMember.deleteMany({where:{principalId:reviewRole.id}});
 const review=new StockService(db,reviewer.actor);await assert.rejects(review.list(stockBase));assert.equal((await review.inbox()).length,1);
 const payload={version:count.version,action:'APPROVE',note:'复核损耗2包属实'};
 await review.review(count.id,payload);await review.review(count.id,payload);
 assert.equal(String((await db.inventoryItem.findUniqueOrThrow({where:{id:item.id}})).stock),'68');assert.equal(await db.inventoryMovement.count({where:{action:'ADJUST'}}),1);
 assert.equal((await stockStatistics(db,admin.actor,{kind:'OFFICE'},0,100)).list[0].quantity,'30');
 const stockTable=await db.collabTable.findFirstOrThrow({where:{baseId:stockBase,inventoryKind:'OFFICE_STOCK'}}),detail=await drive.describe(stockTable.id),view=await drive.query(stockTable.id,{});
 assert.equal(view.records[0].values[detail.fields.find(f=>f.name==='库存数量')!.id],68);
 await assert.rejects(drive.saveRecord(inbound,undefined,{schemaVersion:1,values:{}},key()),/COLLAB_USE_BUSINESS_ACTION/);
 await assert.rejects(drive.previewTableMove(inbound,{targetBaseId:stockBase}),/COLLAB_USE_BUSINESS_ACTION/);
 await assert.rejects(drive.mutateTable(inbound,{archived:true,version:2},key()),/COLLAB_USE_BUSINESS_ACTION/);
 await assert.rejects(new StockService(db,outsider.actor).list(stockBase));
 assert.equal(await db.inventoryMovement.count(),4);assert.equal(await db.officeExecution.count(),4);
});
test('migration preserves historical balances, records and grants; stale counts are rejected, mixed units remain separate',async()=>{
 await stock(5);const before=await db.collabRecord.findMany({where:{tableId:inbound}});const service=await enable();
 assert.equal((await service.list(stockBase)).items[0].stock.toString(),'5');
 const members=await db.collabMember.findMany();assert.equal((await enableStockLedger(db,stockBase,admin.actor.userId)).alreadyEnabled,true);assert.deepEqual(await db.collabMember.findMany(),members);assert.equal((await db.collabRecord.findUniqueOrThrow({where:{id:before[0].id}})).archived,false);
 const item=(await service.list(stockBase)).items[0],other=await service.createItem(stockBase,{name:item.name,specification:item.specification,unit:'箱'}),now=new Date().toISOString();
 const count=await service.create(stockBase,{kind:'COUNT',occurredAt:now,reason:'测试过期盘点',lines:[{itemId:item.id,actual:4}]},key());
 await service.create(stockBase,{kind:'RECEIPT',occurredAt:now,reason:'盘点后新入库',supplier:'测试',lines:[{itemId:item.id,quantity:1,price:1},{itemId:other.id,quantity:2,price:10}]},key());
 const review=new StockService(db,reviewer.actor);await assert.rejects(review.review(count.id,{version:1,action:'APPROVE',note:'测试'}),/库存已发生变化/);
 assert.equal((await db.stockDocument.findUniqueOrThrow({where:{id:count.id}})).status,'PENDING');
 await review.review(count.id,{version:1,action:'REJECT',note:'请重新盘点'});
 assert.equal(String((await db.inventoryItem.findUniqueOrThrow({where:{id:item.id}})).stock),'6');assert.equal(String((await db.inventoryItem.findUniqueOrThrow({where:{id:other.id}})).stock),'2');
});
test('concurrent distinct applications cannot oversell; failed multi-line receipt rolls back; claim amount and ownership are checked',async()=>{
 const service=await enable(),now=new Date().toISOString();
 const item=await service.createItem(stockBase,{name:'新耗材',specification:'标准',unit:'个'});
 const invalid={kind:'RECEIPT',occurredAt:now,reason:'多项原子性',supplier:'测试',lines:[{itemId:item.id,quantity:10,price:1},{itemId:key(),quantity:1,price:1}]};
 await assert.rejects(service.create(stockBase,invalid,key()));assert.equal(await db.inventoryMovement.count(),0);assert.equal(await db.stockDocument.count(),0);
 const receipt=await service.create(stockBase,{...invalid,lines:[invalid.lines[0]]},key());
 const voucher=await admin.upload('合成.pdf',Buffer.from('%PDF-1.4 synthetic'));
 const claim={kind:'REIMBURSEMENT' as const,organizationId:org,content:{reason:'测试',receiptNo:receipt.number,date:now.slice(0,10),category:'办公费',amount:11,payee:'测试',bank:'测试',account:'test',vouchers:[voucher.id]}};
 await assert.rejects(admin.startOffice(claim,key()),/须等于/);
 const otherVoucher=await applicant.upload('合成.pdf',Buffer.from('%PDF-1.4 synthetic'));
 await assert.rejects(applicant.startOffice({...claim,content:{...claim.content,amount:10,vouchers:[otherVoucher.id]}},key()),/不可关联/);
 const orders=[];
 for(let n=0;n<2;n++){const i=await applicant.startOffice({kind:'OFFICE_SUPPLIES',organizationId:org,content:{reason:'并发测试',lines:[{itemCode:item.code,item:item.name,spec:item.specification,unit:item.unit,quantity:6}]}},key());await act(reviewer,i.id,'APPROVE');orders.push(await request(i.id));}
 const results=await Promise.allSettled(orders.map(r=>office(reviewer).execute(r.id,{version:r.version,occurredAt:now,quantities:{'0':6}},key())));
 assert.equal(results.filter(r=>r.status==='fulfilled').length,1);assert.equal(String((await db.inventoryItem.findUniqueOrThrow({where:{id:item.id}})).stock),'4');
 assert.equal(await db.officeExecution.count(),1);assert.equal(await db.inventoryMovement.count({where:{action:'OUTBOUND'}}),1);
 assert.equal((await stockStatistics(db,admin.actor,{kind:'OFFICE'},0,100)).list[0].quantity,'6');
});
test('warehouse operator can receive for another purchaser; withdrawal releases receipt for that purchaser only',async()=>{
 const service=await enable(),now=new Date().toISOString(),item=await service.createItem(stockBase,{name:'打印纸',specification:'A4',unit:'包'});
 const receipt=await service.create(stockBase,{kind:'RECEIPT',claimantId:applicant.actor.userId,occurredAt:now,supplier:'虚拟供应商',reason:'代验收入库',lines:[{itemId:item.id,quantity:3,price:20}]},key());
 assert.equal(receipt.claimantId,applicant.actor.userId);assert.equal((await office(applicant).options()).receipts.length,1);assert.equal((await office(admin).options()).receipts.length,0);
 const f=await applicant.upload('虚拟凭证.pdf',Buffer.from('%PDF-1.4 synthetic'));
 const input={kind:'REIMBURSEMENT' as const,organizationId:org,content:{reason:'采购',receiptNo:receipt.number,date:now.slice(0,10),category:'办公费',amount:60,payee:'虚拟员工',bank:'虚拟银行',account:'test-only',vouchers:[f.id]}};
 const i=await applicant.startOffice(input,key());await act(applicant,i.id,'WITHDRAW',{remark:'测试撤回'});
 assert.equal((await db.stockDocument.findUniqueOrThrow({where:{id:receipt.id}})).workflowId,null);
 const again=await applicant.startOffice(input,key());assert.notEqual(again.id,i.id);assert.equal(await db.costEntry.count(),0);assert.equal(String((await db.inventoryItem.findUniqueOrThrow({where:{id:item.id}})).stock),'3');
});

test('two receivers, one purchaser: combine receipts, reserve, return, release and settle only once',async()=>{
  const service=await enable(), now=new Date().toISOString();
  const paper=await service.createItem(stockBase,{name:'打印纸',specification:'A4',unit:'包'});
  const glue=await service.createItem(stockBase,{name:'固体胶',specification:'20g',unit:'支'});
  const receive=(receiver:StockService,itemId:string,price:number,buyer=applicant)=>receiver.create(stockBase,{
    kind:'RECEIPT',occurredAt:now,supplier:'模拟供应商',reason:'分批到货',claimantId:buyer.actor.userId,
    lines:[{itemId,quantity:1,price}],
  },key());
  const a=await receive(service,paper.id,100.10);
  const b=await receive(new StockService(db,reviewer.actor),glue.id,20.20);
  const other=await receive(service,paper.id,20.20,outsider);
  assert.notEqual(a.createdBy,b.createdBy);
  const {receipts}=await office(applicant).options();
  assert.equal(receipts.length,2);
  assert.deepEqual(receipts.find(d=>d.number===a.number)?.items,['打印纸 / A4']);
  assert.deepEqual(receipts.find(d=>d.number===b.number)?.items,['固体胶 / 20g']);
  const voucher=await applicant.upload('模拟合并报销.pdf',Buffer.from('%PDF-1.4 test'));
  const claim=(receiptNos=[a.number,b.number],amount=120.30)=>({kind:'REIMBURSEMENT' as const,organizationId:org,
    content:{receiptNos,amount,reason:'办公用品采购',date:now.slice(0,10),category:'办公费',payee:'模拟采购',bank:'模拟银行',account:'test',vouchers:[voucher.id]}});
  await assert.rejects(applicant.startOffice(claim([a.number,a.number],200.2),key()),/重复选择/);
  await assert.rejects(applicant.startOffice(claim([a.number,other.number]),key()),/不可关联/);
  await assert.rejects(applicant.startOffice(claim(undefined,120.29),key()),/金额合计/);
  assert.equal(await db.officeRequest.count(),0);
  const first=await applicant.startOffice(claim(),key());
  assert.equal((await office(applicant).options()).receipts.length,0);
  assert.equal(await db.stockDocument.count({where:{workflowId:first.id}}),2);
  await act(applicant,first.id,'WITHDRAW',{remark:'撤回重提'});
  assert.equal((await office(applicant).options()).receipts.length,2);
  const second=await applicant.startOffice(claim(),key());
  await act(reviewer,second.id,'REJECT',{remark:'驳回重提'});
  assert.equal((await office(applicant).options()).receipts.length,2);
  const k=key(), last=await applicant.startOffice(claim(),k);
  assert.equal((await applicant.startOffice(claim(),k)).id,last.id);
  await act(reviewer,last.id,'RETURN',{returnNode:'start',remark:'补充用途'});
  assert.equal((await office(applicant).options()).receipts.length,0);
  await assert.rejects(act(applicant,last.id,'RESUBMIT',{values:{receiptLines:[]}}),/只读/);
  await assert.rejects(act(applicant,last.id,'RESUBMIT',{values:{amount:1}}),/金额合计/);
  await act(applicant,last.id,'RESUBMIT',{values:{reason:'补充办公用途'}});
  await act(reviewer,last.id,'APPROVE',{values:{approvedAmount:120.30}});
  const r=await request(last.id);
  assert.equal(r.status,'APPROVED');
  assert.equal((r.content as {receiptLines:unknown[]}).receiptLines.length,2);
  assert.equal(await db.costEntry.count(),1);
  assert.equal(String((await db.costEntry.findFirstOrThrow()).amount),'120.3');
  assert.equal(await db.collabRecord.count({where:{officeRequestId:r.id}}),1);
  const proof=await admin.upload('付款.pdf',Buffer.from('%PDF-1.4 test paid'));
  await office(admin).execute(r.id,{version:r.version,occurredAt:now,amount:120.30,method:'模拟付款',account:'test',proofIds:[proof.id]},key());
  assert.equal((await request(last.id)).status,'COMPLETED');
  await assert.rejects(applicant.startOffice(claim([a.number],100.10),key()),/重复报销/);
  assert.equal(await db.stockDocument.count({where:{workflowId:last.id}}),2);
  assert.equal(await db.inventoryMovement.count(),3);
});

test('competing requests with an overlapping receipt never bind a partial group',async()=>{
  const stock=await enable(), now=new Date().toISOString();
  const item=await stock.createItem(stockBase,{name:'纸',specification:'A4',unit:'包'});
  const receive=()=>stock.create(stockBase,{kind:'RECEIPT',occurredAt:now,supplier:'虚拟供应商',reason:'采购',claimantId:applicant.actor.userId,lines:[{itemId:item.id,quantity:1,price:10}]},key());
  const a=await receive(), b=await receive(), c=await receive();
  const voucher=await applicant.upload('采购.pdf',Buffer.from('%PDF-1.4 test'));
  const submit=(receiptNos:string[])=>applicant.startOffice({kind:'REIMBURSEMENT',organizationId:org,content:{
    receiptNos,amount:20,reason:'耗材',date:now.slice(0,10),category:'办公费',payee:'申请人',bank:'测试银行',account:'test',vouchers:[voucher.id]}},key());
  const both=await Promise.allSettled([submit([a.number,b.number]),submit([b.number,c.number])]);
  assert.equal(both.filter(r=>r.status==='fulfilled').length,1);
  assert.match(String(both.find(r=>r.status==='rejected')?.reason),/重复报销/);
  const winner=await db.officeRequest.findFirstOrThrow();
  assert.equal(await db.officeRequest.count(),1);
  assert.equal(await db.stockDocument.count({where:{workflowId:winner.workflowId}}),2);
  assert.equal((await db.stockDocument.findUniqueOrThrow({where:{id:b.id}})).workflowId,winner.workflowId);
  assert.equal((await office(applicant).options()).receipts.length,1);
});

test('managed inventory splits adjustments, distinguishes namesakes and filters all dashboard figures', async () => {
  const custom = await drive.createTable(stockBase, {name:'定制登记',template:'INVENTORY_REGISTER'}, key());
  const detail = await drive.describe(custom.id);
  const bag = detail.fields.find(f => f.name === '档案袋')!;
  await drive.saveRecord(custom.id, undefined, {schemaVersion:detail.table.schemaVersion,values:{[bag.id]:2}}, key());
  const service = await enable();
  const now = new Date().toISOString();
  const item = await service.createItem(stockBase,{name:'固体胶',specification:'标准',unit:'个'});
  await service.create(stockBase,{kind:'RECEIPT',occurredAt:now,supplier:'虚拟供应商',reason:'入库',
    lines:[{itemId:item.id,quantity:50,price:2}]},key());
  for (const [who,name,qty] of [[applicant,'律师部',1],[partner,'行政部',2]] as const) {
    const id = key();
    await db.organization.create({data:{id,name,type:'DEPARTMENT',code:key(),parentId:org,level:1,path:'/'+org+'/'+id}});
    const position = await db.position.create({data:{organizationId:id,code:key(),categoryCode:'ADMIN',name:'员工'}});
    const employeeId = who.actor.employeeId!;
    await db.employee.update({where:{id:employeeId},data:{name:'虚拟同名员工'}});
    await db.employeeAssignment.updateMany({where:{employeeId},data:{organizationId:id,positionId:position.id}});
    const w = await who.startOffice({kind:'OFFICE_SUPPLIES',organizationId:id,content:{reason:'办公',
      lines:[{itemCode:item.code,item:item.name,spec:'标准',quantity:qty,unit:'个'}]}},key());
    await act(reviewer,w.id,'APPROVE');
    const r = await request(w.id);
    await office(reviewer).execute(r.id,{version:r.version,occurredAt:now,quantities:{'0':qty}},key());
  }
  const audit = new StockService(db,reviewer.actor);
  for (const [actual,action] of [[49,'APPROVE'],[46,'APPROVE'],[30,'REJECT']] as const) {
    const doc = await service.create(stockBase,{kind:'COUNT',occurredAt:now,reason:'复核数量',lines:[{itemId:item.id,actual}]},key());
    await audit.review(doc.id,{version:doc.version,action,note:'已复核'});
  }
  const balance = (await service.list(stockBase)).items.find(i=>i.id===item.id)!;
  assert.deepEqual([balance.received,balance.issued,balance.surplus,balance.shortage,balance.stock].map(Number),[50,3,2,3,46]);
  const table = await db.collabTable.findFirstOrThrow({where:{baseId:stockBase,inventoryKind:'OFFICE_STOCK'}});
  const fields = (await drive.describe(table.id)).fields;
  const record = (await drive.query(table.id,{})).records.find(r=>r.values[fields.find(f=>f.name==='物品编码')!.id]===item.code)!;
  assert.deepEqual(['采购入库','实际领用','盘盈','盘亏','库存数量'].map(k=>record.values[fields.find(f=>f.name===k)!.id]),[50,3,2,3,46]);
  await enableStockLedger(db,stockBase,admin.actor.userId);
  assert.equal((await drive.describe(table.id)).table.schemaVersion,table.schemaVersion);
  const stats = (options:Record<string,string>) => stockStatistics(db,admin.actor,options);
  const employees = await stats({kind:'OFFICE',groupBy:'employee'});
  assert.deepEqual(employees.list.map(e=>e.quantity).sort(),['1','2']);
  assert.equal(new Set(employees.list.map(e=>e.organizationPath)).size,2);
  const legal = await stats({kind:'OFFICE',groupBy:'organization',keyword:'律师部'});
  assert.deepEqual(legal.list.map(e=>[e.organizationPath,e.quantity]),[['测试总所 / 律师部','1']]);
  const officeOnly = (await stats({view:'dashboard',kind:'OFFICE'})).dashboard;
  assert.deepEqual([officeOnly.itemCount,officeOnly.inboundCount,officeOnly.outboundCount],[1,1,2]);
  const summary = officeOnly.top[0];
  assert.deepEqual([summary.itemName,summary.specification,summary.code,summary.quantity,summary.count],['固体胶','标准',item.code,'3',2]);
  assert.equal(summary.employeeName,'虚拟同名员工（2人同名）');
  assert.deepEqual(String(summary.organizationPath).split('、').sort(),['测试总所 / 律师部','测试总所 / 行政部'].sort());
  const byCode = (await stats({kind:'OFFICE',keyword:item.code})).list;
  assert.equal(byCode.length,1);
  assert.equal(byCode[0].code,item.code);
  assert.equal(legal.list[0].employeeName,'虚拟同名员工');
  const customized = (await stats({view:'dashboard',kind:'CUSTOMIZED'})).dashboard;
  assert.deepEqual(customized.top,[]);
  assert.equal(customized.outboundCount,0);
  assert.equal((await stats({view:'dashboard'})).dashboard.outboundCount,2);
  assert.equal((await drive.query(custom.id,{})).records[0].values[bag.id],2);
  const historic = await drive.describe(custom.id);
  assert.equal(historic.table.inventoryManaged,true);
  await assert.rejects(drive.saveRecord(custom.id,undefined,{schemaVersion:historic.table.schemaVersion,values:{[bag.id]:3}},key()),/COLLAB_USE_BUSINESS_ACTION/);
  await assert.rejects(drive.createTable(stockBase,{name:'重复登记',template:'INVENTORY_REGISTER'},key()),/COLLAB_USE_BUSINESS_ACTION/);
  for (const filter of [{keyword:'无匹配项'},{from:'2000-01-01',to:'2000-01-02'}]) {
    const dash = (await stats({view:'dashboard',...filter})).dashboard;
    assert.deepEqual([dash.itemCount,dash.lowStockCount,dash.inboundCount,dash.outboundCount,dash.top.length],[0,0,0,0,0]);
  }
});

test('offboarding transfers current reviews, stock counts and office policy together with fresh permissions and notices', async () => {
  const employees = new EmployeeService(db, { actorUserId: admin.actor.userId }, admin.actor);
  const id = reviewer.actor.employeeId!;
  const version = (await db.employee.findUniqueOrThrow({ where: { id } })).version;
  const service = await enable();
  const item = await service.createItem(stockBase, { name: '交接测试纸', specification: 'A4', unit: '包' });
  const count = await service.create(stockBase, { kind: 'COUNT', occurredAt: new Date().toISOString(),
    reason: '验证审核交接', lines: [{ itemId: item.id, actual: 2 }] }, key());
  const stale = (await employees.offboarding(id)).approvals!.revision;
  const claim = await reimb();
  const plan = (await employees.offboarding(id)).approvals!;
  assert.equal(plan.items.length, 3);
  const hand = (recipientUserId: string, revision = plan.revision) =>
    employees.handoverApprovals(id, { confirmed: true, version, recipientUserId, revision });
  await assert.rejects(employees.suspendAccount(id, { version, confirmed: true }), { code: 'APPROVAL_HANDOVER_REQUIRED' });
  await assert.rejects(employees.leave(id, { version, leaveDate: '2026-12-18', handoverConfirmed: true }), { code: 'APPROVAL_HANDOVER_REQUIRED' });
  await assert.rejects(employees.remove(id, { version, confirmed: true }), { code: 'APPROVAL_HANDOVER_REQUIRED' });
  await assert.rejects(hand(partner.actor.userId, stale), { code: 'APPROVAL_HANDOVER_CHANGED' });
  await assert.rejects(hand(applicant.actor.userId), { code: 'APPROVAL_RECIPIENT_INVALID' });
  await assert.rejects(hand(admin.actor.userId), { code: 'APPROVAL_RECIPIENT_INVALID' });
  await db.userRole.updateMany({ where: { userId: outsider.actor.userId }, data: { revokedAt: new Date(), revokedByUserId:admin.actor.userId, revokeReason:'测试离职交接前收回审批权限' } });
  await assert.rejects(hand(outsider.actor.userId), { code: 'APPROVAL_RECIPIENT_INVALID' });
  assert.equal((await db.user.findUniqueOrThrow({ where: { id: reviewer.actor.userId } })).status, 'ENABLED');
  assert.equal((await db.stockDocument.findUniqueOrThrow({ where: { id: count.id } })).reviewerId, reviewer.actor.userId);
  // Force a failure at the last write. Every prior reassignment and notice must roll back.
  await db.$executeRawUnsafe(`CREATE FUNCTION fail_handover() RETURNS trigger AS $$ BEGIN RAISE EXCEPTION 'handover audit failed'; END; $$ LANGUAGE plpgsql`);
  try {
    await db.$executeRawUnsafe(`CREATE TRIGGER fail_handover_log BEFORE INSERT ON operation_log FOR EACH ROW WHEN (NEW.action = 'EMPLOYEE_APPROVAL_HANDOVER') EXECUTE FUNCTION fail_handover()`);
    await assert.rejects(hand(partner.actor.userId), /handover audit failed/);
    assert.equal((await employees.offboarding(id)).approvals!.revision, plan.revision);
    assert.equal(await db.notification.count({ where: { userId: partner.actor.userId, relatedId: { in: [count.id, claim.id] } } }), 0);
  } finally {
    await db.$executeRawUnsafe('DROP TRIGGER IF EXISTS fail_handover_log ON operation_log');
    await db.$executeRawUnsafe('DROP FUNCTION IF EXISTS fail_handover()');
  }
  const result = await hand(partner.actor.userId);
  assert.equal(result.approvals!.items.length, 0);
  await assert.rejects(hand(partner.actor.userId), { code: 'APPROVAL_HANDOVER_CHANGED' });
  await assert.rejects(act(reviewer, claim.id, 'APPROVE', { values: { approvedAmount: 100 } }));
  assert.equal(await db.notification.count({ where: { userId: reviewer.actor.userId, relatedId: { in: [count.id, claim.id] }, isRead: false } }), 0);
  assert.equal(await db.notification.count({ where: { userId: partner.actor.userId, relatedId: { in: [count.id, claim.id] }, isRead: false } }), 2);
  await employees.suspendAccount(id, { version, confirmed: true });
  const checker = new StockService(db, partner.actor);
  const [pending] = await checker.inbox();
  assert.equal(pending.id, count.id);
  await checker.review(count.id, { action: 'APPROVE', version: pending.version, note: '复核盘盈' });
  assert.equal(String((await db.inventoryItem.findUniqueOrThrow({ where: { id: item.id } })).stock), '2');
  await act(partner, claim.id, 'APPROVE', { values: { approvedAmount: 80 } });
  assert.equal((await request(claim.id)).status, 'APPROVED');
  assert.equal(await db.costEntry.count(), 1);
  const next = await reimb();
  assert.equal(next.tasks[0].assigneeId, partner.actor.userId);
  assert.equal(await db.operationLog.count({ where: { targetId: id, action: 'EMPLOYEE_APPROVAL_HANDOVER' } }), 1);
});

test('sequential handover preserves previous votes, queued order and immutable schemas for subsequent visits', async () => {
  const employees = new EmployeeService(db, { actorUserId: admin.actor.userId }, admin.actor);
  const id = director.actor.employeeId!;
  const version = (await db.employee.findUniqueOrThrow({ where: { id } })).version;
  const d = await admin.saveDefinition(undefined, { name: '交接顺序审核', publish: true, schema: {
    fields: [{ key: 'title', label: '标题', type: 'text', required: true }],
    nodes: [
      { id: 'start', name: '发起', type: 'START', x: 0, y: 0 },
      { id: 'review', name: '审核', type: 'APPROVAL', x: 200, y: 0, mode: 'SEQUENTIAL',
        rule: { type: 'USER', ids: [reviewer.actor.userId, director.actor.userId] } },
      { id: 'end', name: '结束', type: 'END', x: 400, y: 0 },
    ], edges: [{ id: 'a', from: 'start', to: 'review' }, { id: 'b', from: 'review', to: 'end' }],
  } });
  const start = () => applicant.start({ definitionId: d.id, title: '虚拟申请', content: { title: '虚拟申请' } }, key());
  const first = await start();
  const existing = await reimb();
  await act(reviewer, existing.id, 'APPROVE', { values: { approvedAmount: 60 }, nextApproverIds: [director.actor.userId, outsider.actor.userId] });
  await act(outsider, existing.id, 'APPROVE');
  const original = await db.workflowInstance.findUniqueOrThrow({ where: { id: first.id } });
  const plan = (await employees.offboarding(id)).approvals!;
  const input = { version, confirmed: true as const, recipientUserId: partner.actor.userId, revision: plan.revision };
  await assert.rejects(employees.handoverApprovals(id, { ...input, recipientUserId: outsider.actor.userId }), { code: 'APPROVAL_RECIPIENT_INVALID' });
  await assert.rejects(employees.handoverApprovals(id, { ...input, recipientUserId: reviewer.actor.userId }), { code: 'APPROVAL_RECIPIENT_INVALID' });
  const unprivileged = new EmployeeService(db, { actorUserId: partner.actor.userId }, partner.actor);
  await assert.rejects(unprivileged.handoverApprovals(id, input), { code: 'SUPER_ADMIN_REQUIRED' });
  await employees.handoverApprovals(id, input);
  assert.deepEqual((await db.workflowInstance.findUniqueOrThrow({ where: { id: first.id } })).snapshot, original.snapshot);
  assert.equal(await db.notification.count({ where: { userId: partner.actor.userId, relatedId: first.id } }), 0);
  await act(partner, existing.id, 'APPROVE');
  assert.equal((await request(existing.id)).status, 'APPROVED');
  assert.equal(await db.workflowTask.count({ where: { instanceId: existing.id, assigneeId: outsider.actor.userId, status: 'APPROVED' } }), 1);
  await employees.suspendAccount(id, { version, confirmed: true });
  await act(reviewer, first.id, 'APPROVE');
  assert.equal(await db.notification.count({ where: { userId: partner.actor.userId, relatedId: first.id, isRead: false } }), 1);
  await act(partner, first.id, 'RETURN', { returnNode: 'start', remark: '退回重审' });
  await act(applicant, first.id, 'RESUBMIT', { values: { title: '虚拟申请补正' } });
  await act(reviewer, first.id, 'APPROVE');
  assert.equal((await act(partner, first.id, 'APPROVE')).status, 'APPROVED');
  assert.equal((await start()).tasks[1].assigneeId, partner.actor.userId);
});

test('mixed supplies: receipt batches, single expense and cost, payment, partial delivery, audit and category reporting',async()=>{
  const stock=await enable(), now=new Date().toISOString(), audit=new StockService(db,reviewer.actor);
  const paper=await stock.createItem(stockBase,{name:'打印纸',specification:'A4',unit:'包',kind:'OFFICE'});
  const bag=await stock.createItem(stockBase,{name:'档案袋',specification:'牛皮纸',unit:'个',kind:'CUSTOMIZED',minimumStock:490,customVersion:'2026',manufacturer:'虚拟定制厂'});
  const tote=await stock.createItem(stockBase,{name:'手提袋',specification:'大号',unit:'个',kind:'CUSTOMIZED'});
  assert.equal(bag.customVersion,'2026');
  const receipt={kind:'RECEIPT',occurredAt:now,supplier:'测试厂家',reason:'虚拟混合采购',claimantId:applicant.actor.userId};
  const first=await stock.create(stockBase,{...receipt,lines:[{itemId:paper.id,quantity:10,price:25},{itemId:bag.id,quantity:500,price:1.2,itemKind:'OFFICE'}]},key());
  const second=await audit.create(stockBase,{...receipt,lines:[{itemId:tote.id,quantity:100,price:3}]},key());
  assert.deepEqual([Number(first.amount),Number(second.amount)],[850,300]);
  assert.equal(await db.costEntry.count(),0);
  const voucher=await applicant.upload('虚拟发票.pdf',Buffer.from('%PDF-1.4 synthetic'));
  const claim={kind:'REIMBURSEMENT' as const,organizationId:org,content:{receiptNos:[first.number,second.number],
    amount:1150,reason:'混合采购',date:now.slice(0,10),category:'办公费',payee:'虚拟员工',bank:'虚拟银行',account:'test',vouchers:[voucher.id]}};
  const workflow=await applicant.startOffice(claim,key());
  await assert.rejects(applicant.startOffice(claim,key()),/重复报销/);
  await act(reviewer,workflow.id,'APPROVE',{values:{approvedAmount:1150}});
  const r=await request(workflow.id);
  assert.deepEqual([r.officeCost,r.customizedCost,r.approvedAmount,r.paidAmount].map(Number),[250,900,1150,0]);
  const totals=(await office(admin).list({kind:'REIMBURSEMENT'})).totals;
  assert.deepEqual([totals.officeCost,totals.customizedCost,totals.approved].map(Number),[250,900,1150]);
  assert.equal(await db.collabRecord.count({where:{officeRequestId:r.id,tableId:expense}}),1);
  const proof=await admin.upload('虚拟付款.pdf',Buffer.from('%PDF-1.4 synthetic paid'));
  const pay={version:r.version,occurredAt:now,amount:1150,method:'测试登记',account:'test',proofIds:[proof.id]},payKey=key();
  await office(admin).execute(r.id,pay,payKey);
  await office(admin).execute(r.id,pay,payKey);
  assert.equal((await request(workflow.id)).status,'COMPLETED');
  assert.deepEqual((await db.costEntry.findMany()).map(c=>Number(c.amount)),[1150]);
  const lines=[paper,bag,tote].map((p,i)=>({itemCode:p.code,quantity:[2,10,3][i],itemCategory:'办公用品'}));
  const supply=await applicant.startOffice({kind:'OFFICE_SUPPLIES',organizationId:org,content:{reason:'虚拟混合申领',lines}},key());
  await act(reviewer,supply.id,'APPROVE');
  const balance=async()=>Promise.all([paper,bag,tote].map(async p=>Number((await db.inventoryItem.findUniqueOrThrow({where:{id:p.id}})).stock)));
  assert.deepEqual(await balance(),[10,500,100]);
  for (const quantities of [{'0':1,'1':6,'2':1},{'0':1,'1':4,'2':2}]) {
    const s=await request(supply.id), k=key(), payload={version:s.version,occurredAt:now,quantities};
    assert.equal((s.content as {lines:{itemCategory:string}[]}).lines[1].itemCategory,'定制物品');
    await office(reviewer).execute(s.id,payload,k);
    await office(reviewer).execute(s.id,payload,k);
  }
  assert.equal((await request(supply.id)).status,'COMPLETED');
  assert.deepEqual(await balance(),[8,490,97]);
  const count=await stock.create(stockBase,{kind:'COUNT',occurredAt:now,reason:'虚拟实盘',lines:[{itemId:bag.id,actual:488},{itemId:tote.id,actual:98}]},key());
  assert.deepEqual(await balance(),[8,490,97]);
  await audit.review(count.id,{version:count.version,action:'APPROVE',note:'已核对'});
  assert.deepEqual(await balance(),[8,488,98]);
  for(const [kind,amount,inbound,outbound,adjustments,low] of [['OFFICE','250.00',1,2,0,0],['CUSTOMIZED','900.00',2,4,2,1],['','1150.00',3,6,2,1]] as const) {
    const d=(await stockStatistics(db,admin.actor,{view:'dashboard',kind})).dashboard;
    assert.deepEqual([d.purchaseAmount,d.inboundCount,d.outboundCount,d.adjustmentCount,d.lowStockCount],[amount,inbound,outbound,adjustments,low]);
  }
  const inventory=new InventoryService(db,{actorUserId:admin.actor.userId,requestId:key()},admin.actor);
  const csv=await inventory.export({view:'worksheet-statistics',kind:'CUSTOMIZED'});
  assert.match(csv.csv,/定制物品/);
  assert.match(csv.csv,/档案袋/);
  assert.doesNotMatch(csv.csv,/打印纸/);
  const stats=await stockStatistics(db,admin.actor,{kind:'CUSTOMIZED',groupBy:'employee'});
  assert.deepEqual(stats.list.map(l=>Number(l.quantity)).sort((a,b)=>a-b),[3,10]);
  assert.ok(stats.list.every(l=>l.employeeName==='applicant' && l.organizationPath==='测试总所'));
  const table=await drive.describe(register);
  const category=table.fields.find(f=>f.name==='物品类别')!;
  assert.equal((await drive.query(register,{})).records.filter(row=>row.values[category.id]==='定制物品').length,4);
});

test('reviewed opening is separate from purchases, surplus and claims even with identical names across kinds',async()=>{
  const stock=await enable(), now=new Date().toISOString();
  const product={name:'档案袋',specification:'A4',unit:'个'};
  const bag=await stock.createItem(stockBase,{...product,kind:'CUSTOMIZED'});
  const plain=await stock.createItem(stockBase,{...product,kind:'OFFICE'});
  assert.notEqual(bag.code,plain.code);
  await assert.rejects(stock.createItem(stockBase,{...product,kind:'CUSTOMIZED'}),/已经存在/);
  await assert.rejects(stock.createItem(stockBase,{...product,kind:'BAD'}),/类别/);
  const input={kind:'COUNT',opening:true,occurredAt:now,reason:'清点原有实物',lines:[{itemId:bag.id,actual:70}]};
  const d=await stock.create(stockBase,input,key());
  assert.equal(await db.inventoryMovement.count(),0);
  const audit=new StockService(db,reviewer.actor);
  for(let i=0;i<2;i++) await audit.review(d.id,{action:'APPROVE',note:'已核对',version:d.version});
  await assert.rejects(stock.create(stockBase,input,key()),/期初建账/);
  const item=(await stock.list(stockBase)).items.find(i=>i.id===bag.id)!;
  assert.deepEqual([item.opening,item.stock,item.received,item.issued,item.surplus,item.shortage].map(Number),[70,70,0,0,0,0]);
  assert.equal(await db.inventoryMovement.count(),1);
  assert.equal((await office(admin).options()).receipts.length,0);
  assert.equal(await db.costEntry.count(),0);
  const dashboard=(await stockStatistics(db,admin.actor,{view:'dashboard'})).dashboard;
  assert.deepEqual([dashboard.inboundCount,dashboard.outboundCount,dashboard.adjustmentCount,dashboard.purchaseAmount],[0,0,0,'0.00']);
});

test('a reduced mixed reimbursement splits only the approved amount to cents and ordinary expenses remain unclassified',async()=>{
  const stock=await enable(),now=new Date().toISOString();
  const items=await Promise.all(['OFFICE','CUSTOMIZED'].map(kind=>stock.createItem(stockBase,{kind,name:'纸杯',specification:'标准',unit:'包'})));
  const receipt=await stock.create(stockBase,{kind:'RECEIPT',occurredAt:now,supplier:'虚拟厂家',reason:'模拟核减',
    lines:items.map(item=>({itemId:item.id,quantity:1,price:10}))},key());
  const f=await admin.upload('虚拟发票.pdf',Buffer.from('%PDF-1.4 test'));
  const flow=await admin.startOffice({kind:'REIMBURSEMENT',organizationId:org,content:{receiptNo:receipt.number,amount:20,
    reason:'部分核准',date:now.slice(0,10),category:'办公费',payee:'模拟采购',bank:'模拟银行',account:'test',vouchers:[f.id]}},key());
  await act(reviewer,flow.id,'APPROVE',{values:{approvedAmount:15.01}});
  const approved=await request(flow.id);
  assert.deepEqual([approved.officeCost,approved.customizedCost,approved.approvedAmount].map(Number),[7.50,7.51,15.01]);
  assert.equal((await stockStatistics(db,admin.actor,{view:'dashboard'})).dashboard.purchaseAmount,'20.00');
  const other=await reimb();
  await act(reviewer,other.id,'APPROVE',{values:{approvedAmount:80}});
  const totals=(await office(admin).list({kind:'REIMBURSEMENT'})).totals;
  assert.deepEqual([totals.officeCost,totals.customizedCost,totals.approved].map(Number),[7.50,7.51,95.01]);
  assert.equal(await db.costEntry.count(),2);
});

test('upgrading an existing managed base keeps historical totals, tables, access and repeated upgrades stable',async()=>{
  const stock=await enable();
  const item=await stock.createItem(stockBase,{name:'纸杯',specification:'A',unit:'个'});
  await stock.create(stockBase,{kind:'RECEIPT',occurredAt:new Date().toISOString(),supplier:'虚拟厂家',reason:'已有采购',
    lines:[{itemId:item.id,quantity:5,price:1}]},key());
  // Reconstruct the old base before enabling the unified worksheet metadata.
  await db.collabBase.update({where:{id:stockBase},data:{inventoryManaged:false}});
  const custom=await drive.createTable(stockBase,{template:'INVENTORY_REGISTER',name:'定制物品领用登记表'},key());
  const summary=await drive.createTable(stockBase,{template:'INVENTORY_SUMMARY',name:'定制物品领用统计'},key());
  const reg=await drive.describe(custom.id), bag=reg.fields.find(f=>f.name==='档案袋')!;
  await drive.saveRecord(custom.id,undefined,{schemaVersion:reg.table.schemaVersion,values:{[bag.id]:23}},key());
  await db.collabBase.update({where:{id:stockBase},data:{inventoryManaged:true}});
  await db.collabTable.update({where:{id:inbound},data:{name:'入库明细表'}});
  const grants=await db.collabMember.findMany({orderBy:{id:'asc'}});
  const movements=await db.inventoryMovement.count();
  await assert.rejects(upgradeUnifiedSupplies(db,applicant.actor.userId),/超级管理员/);
  for(let n=0;n<2;n++) await upgradeUnifiedSupplies(db,admin.actor.userId);
  assert.deepEqual(await db.collabMember.findMany({orderBy:{id:'asc'}}),grants);
  assert.equal((await drive.describe(inbound)).table.name,'采购入库明细表');
  const detail=await drive.describe(summary.id);
  const name=detail.fields.find(f=>f.name==='物品名称')!.id, qty=detail.fields.find(f=>f.name==='领用数量')!.id;
  const history=await drive.query(summary.id,{});
  assert.equal(Number(history.records.find(r=>r.values[name]==='档案袋')?.values[qty]),23);
  assert.equal(await db.inventoryMovement.count(),movements);
  assert.equal(Number((await stock.list(stockBase)).items[0].stock),5);
  assert.equal(await db.costEntry.count(),0);
  assert.equal((await db.collabTable.count({where:{baseId:stockBase,inventoryManaged:true}})),8);
});

test('active manual registers in another base remain visible, but a migrated custom register is history only', async()=>{
  const old=await drive.createTable(stockBase,{name:'定制物品领用登记表',template:'INVENTORY_REGISTER'},key());
  const enter=async(id:string,quantity:number)=>{
    const detail=await drive.describe(id);
    const bag=detail.fields.find(f=>f.name==='档案袋')!;
    await drive.saveRecord(id,undefined,{schemaVersion:detail.table.schemaVersion,values:{[bag.id]:quantity}},key());
  };
  await enter(old.id,70);
  await enable();
  const base=await db.collabBase.findUniqueOrThrow({where:{id:stockBase}});
  const second=await drive.createDriveBase(base.workspaceId,{name:'其他未升级工作表',moduleSource:'INVENTORY_ITEMS'},key());
  const active=await drive.createTable(second.id,{name:'手工登记',template:'INVENTORY_REGISTER'},key());
  await enter(active.id,4);
  const inventory=new InventoryService(db,{actorUserId:admin.actor.userId,requestId:key()},admin.actor);
  const csv=await inventory.export({view:'worksheet-statistics',kind:'CUSTOMIZED'});
  assert.match(csv.csv,/"4"/);
  assert.doesNotMatch(csv.csv,/"74"|"70"/);
  const dash=(await stockStatistics(db,admin.actor,{view:'dashboard',kind:'CUSTOMIZED'})).dashboard;
  assert.equal(dash.outboundCount,1);
  assert.equal(dash.top[0].quantity,'4');
  assert.equal((await drive.query(old.id,{})).records.length,1);
});
