import { WorksheetPermissions } from '../../app/application/collaboration/worksheet-permissions';
import mm from 'egg-mock';
import { createApiSession } from '../helpers/auth-session';
process.env.EGG_TYPESCRIPT='true';
const app=mm.app();
import { StockService } from '../../app/application/inventory/stock-service';
import { enableStockLedger } from '../../scripts/maintenance/enable-stock-ledger';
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
test.before(async()=>{db=createTestPrisma();await app.ready();});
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
test.after(async()=>{await clearTestApplicationData(db);await db.$disconnect();await app.close();await mm.restore();});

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
test('HTTP stock receipt and count review keep stock, worksheets and dashboard consistent; deny unauthorized and raw mutations',async()=>{
 await enable();
 const auth=async(s:WorkflowService)=>({Authorization:`Bearer ${(await createApiSession(db,s.actor.userId,s===admin?'MFA':'PASSWORD')).token}`});
 const aa=await auth(admin),ra=await auth(reviewer),oa=await auth(outsider);
 const post=async(path:string,a:Record<string,string>,data:unknown,k=key())=>(await app.httpRequest().post('/api/v1/'+path).set(a).set('idempotency-key',k).send(data).expect(200)).body.data;
 const get=async(path:string,a:Record<string,string>)=>(await app.httpRequest().get('/api/v1/'+path).set(a).expect(200)).body.data;
 const item=await post('stock/'+stockBase+'/items',aa,{name:'打印纸',specification:'A4',unit:'包'}),now=new Date().toISOString();
 const input={kind:'RECEIPT',occurredAt:now,supplier:'虚拟供应商',reason:'HTTP采购验收',lines:[{itemId:item.id,quantity:100,price:20}]},k=key();
 const receipt=await post('stock/'+stockBase+'/documents',aa,input,k);assert.equal((await post('stock/'+stockBase+'/documents',aa,input,k)).id,receipt.id);
 assert.equal((await get('stock/'+stockBase,aa)).items[0].stock,'100');
 assert.equal((await get('inventory?view=dashboard',aa)).itemCount,1);
 const count=await post('stock/'+stockBase+'/documents',aa,{kind:'COUNT',occurredAt:now,reason:'HTTP盘点损耗',lines:[{itemId:item.id,actual:98}]});
 assert.equal((await get('office/stock-counts',ra)).length,1);assert.equal((await get('office/stock-counts',aa)).length,0);
 await app.httpRequest().post('/api/v1/stock/documents/'+count.id+'/review').set(aa).send({version:1,action:'APPROVE',note:'自审'}).expect(403);
 await post('stock/documents/'+count.id+'/review',ra,{version:1,action:'APPROVE',note:'复核属实'});
 await post('stock/documents/'+count.id+'/review',ra,{version:1,action:'APPROVE',note:'复核属实'});
 assert.equal((await get('stock/'+stockBase,aa)).items[0].stock,'98');
 assert.equal((await get('inventory?view=dashboard',aa)).outboundCount,0);
 await app.httpRequest().get('/api/v1/stock/'+stockBase).set(oa).expect(403);
 await app.httpRequest().post('/api/v1/inventory/stocktakes').set(aa).send({itemId:item.id,actualStock:1,version:3,reason:'旁路',occurredAt:now,idempotencyKey:key()}).expect(409);
 assert.equal(await db.inventoryMovement.count(),2);
});

test('front desk stock actions use the matching worksheet grants, including revocation and independent review', async () => {
  await enable();
  const desk = await person('front-desk');
  const userId = desk.actor.userId;
  const roleId = (await db.userRole.findFirstOrThrow({where:{userId}})).roleId;
  const countTable = (await db.collabTable.findFirstOrThrow({
    where: {baseId:stockBase, inventoryKind:'OFFICE_STOCKTAKE'},
  })).id;
  const manager = new WorksheetPermissions(db,admin.actor);
  const grant = async (tableId:string, codes:string[], overrides:Record<string,unknown>={}) => {
    const policy = await db.worksheetRolePolicy.findUnique({where:{tableId}});
    const rule = {
      level:tableId===countTable?'EDITOR':'MANAGER',rows:'ALL',add:true,fields:{},
      share:false,copy:false,import:false,remove:false,automate:false,analytics:true,
      business:{permissions:['inventory.read','menu.inventory','inventory.manage',...codes],scopeIds:[]},
      ...overrides,
    };
    await manager.change(tableId,{roleId,version:policy?.version??0,rule},false);
  };
  await grant(inbound,[]);
  await grant(outbound,[]);
  await grant(countTable,[]);
  const auth = {Authorization:'Bearer '+(await createApiSession(db,userId)).token};
  const reviewAuth = {Authorization:'Bearer '+(await createApiSession(db,reviewer.actor.userId)).token};
  const base = '/api/v1/stock/'+stockBase;
  const get = async () => (await app.httpRequest().get(base).set(auth).expect(200)).body.data;
  const post = async (url:string, data:unknown, status=200, actor=auth) =>
    (await app.httpRequest().post(url).set(actor).set('idempotency-key',key()).send(data).expect(status)).body.data;
  const flags = async (manage:boolean,receive:boolean,count:boolean) => {
    const d=await get();
    assert.deepEqual([d.canManage,d.canReceive,d.canCount],[manage,receive,count]);
  };
  assert.ok((await app.httpRequest().get('/api/v1/stock/bases').set(auth).expect(200)).body.data.some(b=>b.id===stockBase));
  await flags(true,false,false);
  const product = {kind:'CUSTOMIZED',name:'虚拟定制信纸',specification:'A4',unit:'包'};
  const item = await post(base+'/items',product);
  assert.equal(item.kind,'CUSTOMIZED');
  await post(base+'/items',product,409);
  const now = new Date().toISOString();
  const receipt = {kind:'RECEIPT',occurredAt:now,claimantId:userId,supplier:'虚拟供应商',reason:'模拟验收',
    lines:[{itemId:item.id,quantity:100,price:20}]};
  const count = {kind:'COUNT',occurredAt:now,reason:'模拟盘亏两包',lines:[{itemId:item.id,actual:98}]};
  await post(base+'/documents',receipt,403);
  await post(base+'/documents',count,403);
  await grant(inbound,['inventory.inbound']);
  await flags(true,true,false);
  assert.equal((await get()).defaultClaimantId,userId);
  const received = await post(base+'/documents',receipt);
  assert.equal(Number(received.amount),2000);
  assert.equal(received.createdBy,userId);
  assert.equal(Number((await get()).items[0].stock),100);
  await grant(countTable,['inventory.stocktake']);
  await flags(true,true,true);
  const pending = await post(base+'/documents',count);
  assert.equal(pending.createdBy,userId);
  assert.equal(pending.status,'PENDING');
  assert.equal(Number((await get()).items[0].stock),100);
  const review = '/api/v1/stock/documents/'+pending.id+'/review';
  const approval = {version:pending.version,action:'APPROVE',note:'复核虚拟损耗'};
  await post(review,approval,403);
  await post(review,approval,200,reviewAuth);
  assert.equal(Number((await get()).items[0].stock),98);
  await grant(inbound,[]);
  await flags(true,false,true);
  await post(base+'/documents',receipt,403);
  await grant(countTable,[]);
  await flags(true,false,false);
  await post(base+'/documents',count,403);
  await grant(inbound,['inventory.inbound'],{add:false});
  await flags(false,false,false);
  await post(base+'/items',{...product,name:'不应创建'},403);
  await grant(inbound,['inventory.inbound']);
  const field = await db.collabField.findFirstOrThrow({where:{tableId:outbound, archived:false}});
  await grant(outbound,[],{fields:{[field.id]:'HIDDEN'}});
  await app.httpRequest().get(base).set(auth).expect(403);
  await post(base+'/documents',receipt,403);
  await grant(outbound,[],{rows:'SELF'});
  await app.httpRequest().get(base).set(auth).expect(403);
  await post(base+'/documents',receipt,403);
  assert.equal(await db.inventoryItem.count(),1);
  assert.equal(await db.inventoryMovement.count(),2);
  assert.equal(await db.stockDocument.count(),2);
  const refreshed = await new AuthorizationContextLoader(db).load(userId);
  assert.ok(!refreshed.permissionCodes.some(code=>['inventory.manage','inventory.inbound','inventory.stocktake'].includes(code)));
});
