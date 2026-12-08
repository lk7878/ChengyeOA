import test from 'node:test';
import mm from 'egg-mock';
import { createApiSession } from '../helpers/auth-session';
process.env.EGG_TYPESCRIPT='true';
const app=mm.app();
import assert from 'node:assert/strict';
import { randomUUID as key } from 'node:crypto';
import { PrismaClient } from '@prisma/client';
import { clearTestApplicationData, createTestPrisma } from '../helpers/test-database';
import { WorkflowService } from '../../app/application/workflow/workflow-service';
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


test('HTTP synthetic reimbursement: upload, approval, linked ledgers, invoice, split payment, retries and denial',async()=>{
 const role=await db.role.findUniqueOrThrow({where:{code:'outsider'}});
 await db.rolePermission.createMany({data:PERMISSION_CATALOG.filter(p=>['cost.read','cost.update','payment.read','payment.create'].includes(p.code)).map(p=>({roleId:role.id,permissionId:p.id}))});
 const scope=await db.dataScope.create({data:{name:'合成财务本组织',scopeType:'ORG',organizationId:org,includeDescendants:true}});
 for(const resource of ['cost','payment']) await db.roleDataScope.create({data:{roleId:role.id,resource,dataScopeId:scope.id}});
 const auth=async(s:WorkflowService)=>({Authorization:`Bearer ${(await createApiSession(db,s.actor.userId,s===admin?'MFA':'PASSWORD')).token}`});
 const aa=await auth(applicant),ra=await auth(reviewer),da=await auth(director),fa=await auth(outsider),sa=await auth(admin),pa=await auth(partner);
 const post=async(path:string,a:Record<string,string>,data:unknown,k=key())=>(await app.httpRequest().post('/api/v1/'+path).set(a).set('idempotency-key',k).send(data).expect(200)).body.data;
 const get=async(path:string,a:Record<string,string>)=>(await app.httpRequest().get('/api/v1/'+path).set(a).expect(200)).body.data;
 const upload=async(a:Record<string,string>,name:string,body:string)=>(await app.httpRequest().post('/api/v1/workflows/files').set(a).attach('file',Buffer.from(body),name).expect(200)).body.data;
 const voucher=await upload(aa,'synthetic-receipt.pdf','%PDF-1.4 synthetic receipt');
 const input={kind:'REIMBURSEMENT',organizationId:org,content:{reason:'HTTP全链路合成报销',date:new Date().toISOString().slice(0,10),category:'交通费',amount:1000,payee:'虚拟员工',bank:'虚拟银行',account:'synthetic-only',vouchers:[voucher.id]}};
 const startKey=key(),i=await post('office/requests',aa,input,startKey);
 assert.equal((await post('office/requests',aa,input,startKey)).id,i.id);
 await post('workflows/instances/'+i.id+'/actions',ra,{action:'APPROVE',version:(await db.workflowInstance.findUniqueOrThrow({where:{id:i.id}})).version,values:{approvedAmount:900},nextApproverIds:[director.actor.userId]});
 assert.equal(await db.costEntry.count(),0);
 await post('workflows/instances/'+i.id+'/actions',da,{action:'APPROVE',version:(await db.workflowInstance.findUniqueOrThrow({where:{id:i.id}})).version});
 let r=await request(i.id);
 assert.equal(String(r.approvedAmount),'900');
 const list=await get('office/requests?request='+r.id,sa);
 assert.equal(list.rows[0].links.length,2);
 assert.equal((await get('office/requests?request='+r.id,aa)).rows[0].links.length,0);
 assert.equal((await get('office/requests?request='+r.id,pa)).total,0);
 assert.equal((await get('costs/'+r.costEntryId,fa)).amount,'900.00');
 const receipt=await upload(fa,'synthetic-invoice.pdf','%PDF-1.4 synthetic invoice');
 const invoice={version:r.version,action:'INVOICE',received:true,proofIds:[receipt.id],occurredAt:new Date().toISOString()};
 await app.httpRequest().post('/api/v1/office/requests/'+r.id+'/execute').set(aa).set('idempotency-key',key()).send(invoice).expect(403);
 const invoiceKey=key(),confirmation=await post('office/requests/'+r.id+'/execute',fa,invoice,invoiceKey);
 assert.equal((await post('office/requests/'+r.id+'/execute',fa,invoice,invoiceKey)).id,confirmation.id);
 const fields=(await drive.describe(expense)).fields,field=(name:string)=>fields.find(f=>f.name===name)!.id;
 const ledgerPath='tables/'+expense+'/records/'+r.ledgerRecordId;
 assert.equal((await get(ledgerPath,sa)).record.values[field('发票是否收到')],'是');
 const proof=await upload(fa,'synthetic-payment.pdf','%PDF-1.4 synthetic payment');
 r=await request(i.id);
 const pay={version:r.version,amount:400,method:'银行转账',account:'虚拟付款账户',proofIds:[proof.id],occurredAt:new Date().toISOString()};
 const pk=key(),first=await post('office/requests/'+r.id+'/execute',fa,pay,pk);
 assert.equal((await post('office/requests/'+r.id+'/execute',fa,pay,pk)).id,first.id);
 const half=await get(ledgerPath,sa);assert.equal(half.record.values[field('报销已付金额')],'400.00');assert.equal(half.record.values[field('报销待付金额')],'500.00');
 r=await request(i.id);
 await app.httpRequest().post('/api/v1/office/requests/'+r.id+'/execute').set(fa).set('idempotency-key',key()).send({...pay,version:r.version,amount:501}).expect(422);
 await post('office/requests/'+r.id+'/execute',fa,{...pay,version:r.version,amount:500});
 const final=await get('office/requests?request='+r.id,fa);
 assert.equal(final.rows[0].status,'COMPLETED');assert.equal(final.rows[0].unpaidAmount,'0.00');
 assert.equal(String(final.totals.approved),'900');assert.equal(String(final.totals.paid),'900');
 assert.equal((await get(ledgerPath,sa)).record.values[field('报销付款状态')],'已付清');
 assert.equal(await db.costEntry.count(),1);assert.equal(await db.officeExecution.count({where:{kind:'PAY'}}),2);
 assert.equal(await db.collabRecord.count({where:{officeRequestId:r.id}}),1);
 await app.httpRequest().get('/api/v1/'+ledgerPath).set(aa).expect(403);
 await db.rolePermission.deleteMany({where:{roleId:role.id,permissionId:{in:PERMISSION_CATALOG.filter(p=>p.code.startsWith('cost.')||p.code.startsWith('payment.')).map(p=>p.id)}}});
 assert.equal((await get('office/requests?request='+r.id,fa)).total,0);
});
