import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID as id } from 'node:crypto';
import { createTestPrisma, clearTestApplicationData } from '../helpers/test-database';
import { PERMISSION_CATALOG } from '../../app/domain/authorization/permission-catalog';
import { AuthorizationContextLoader } from '../../app/application/authorization/authorization-context-loader';
import { PaymentCancellationService } from '../../app/application/finance/payment-cancellation-service';
import { ReceivableService } from '../../app/application/contract/receivable-service';
import { CaseFinanceService } from '../../app/application/finance/case-finance-service';
import { financeContractChoices } from '../../app/application/contract/payment-contract-choices';
import { registrationRecallBlock } from '../../app/application/case/registration-recall';
import { registrationLifecycleBlockers } from '../../app/application/case/registration-lifecycle-blockers';
import { CollaborationService } from '../../app/application/collaboration/collaboration-service';
const db = createTestPrisma();
test.beforeEach(()=>clearTestApplicationData(db));
test.after(async()=>{await clearTestApplicationData(db);await db.$disconnect();});
async function setup(noContract=false, canConfirm=true) {
  const orgId=id();const org = await db.organization.create({data:{id:orgId,name:'合成总所',code:id(),type:'FIRM',path:'/'+orgId}});
  const user = await db.user.create({data:{username:id(),password:'unused'}});
  const codes=['payment.read','payment.create', ...(canConfirm ? ['payment.confirm'] : [])];
  const role=await db.role.create({data:{code:id(),name:'合成财务',type:'BUSINESS',permissions:{create:PERMISSION_CATALOG.filter(p=>codes.includes(p.code)).map(p=>({permissionId:p.id}))}}});
  const scope=await db.dataScope.create({data:{name:'仅本所',scopeType:'ORG',organizationId:org.id,includeDescendants:true}});
  await db.roleDataScope.create({data:{roleId:role.id,resource:'payment',dataScopeId:scope.id}});
  await db.userRole.create({data:{roleId:role.id,userId:user.id,validFrom:new Date(0)}});
  const actor=await new AuthorizationContextLoader(db).load(user.id);
  const customer=await db.customer.create({data:{name:'合成客户',customerNo:id(),phone:'0',phoneHash:id(),createdBy:user.id}});
  const contract=noContract?null:await db.contract.create({data:{contractNo:id(),title:'合成合同',contractType:'FORMAL',sourceType:'CASE',customerId:customer.id,branchId:org.id,amount:1000,createdBy:user.id,status:'SIGNED'}});
  const row=await db.case.create({data:{caseNo:id(),title:'合成案件',caseType:'民事',customerId:customer.id,contractId:contract?.id,branchId:org.id,createdBy:user.id,status:'ACCEPTED'}});
  const registration=await db.caseRegistration.create({data:{caseId:row.id,tableId:id(),submittedBy:user.id,reviewerId:user.id,caseVersion:1,recordVersion:1,status:'APPROVED'}});
  const task=await db.caseFinanceTask.create({data:{caseId:row.id,caseNo:row.caseNo,registrationId:registration.id,customerId:customer.id,customerName:customer.name,branchId:org.id,amount:1000,snapshot:{},createdBy:user.id}});
  const payment=await db.payment.create({data:{caseId:row.id,contractId:contract?.id,financeTaskId:noContract?task.id:null,paymentNo:id(),customerId:customer.id,amount:100,createdBy:user.id}});
  const cancel=new PaymentCancellationService(db,actor), service=new ReceivableService(db,{actorUserId:user.id},actor);
  return {org,user,role,actor,customer,contract,row,registration,task,payment,cancel,service};
}
test('cancel retains original receipt and audit, is idempotent, and agrees with pending summaries and history filters',async()=>{
 const f=await setup(); const input={reason:'重复登记',version:1};
 assert.equal((await financeContractChoices(db,f.actor,{page:1,keyword:'',id:f.contract!.id},'payment.create')).list[0].pendingAmount,'100.00');
 const saved=await f.cancel.cancel(f.payment.id,input);assert.equal(saved.status,'CANCELLED');assert.equal(saved.paymentNo,f.payment.paymentNo);assert.equal(saved.amount,'100.00');assert.equal(saved.cancelReason,input.reason);assert.equal(saved.cancelledBy,f.user.id);assert.ok(saved.cancelledAt);
 assert.equal((await f.cancel.cancel(f.payment.id,input)).version,2);
 assert.equal(await db.operationLog.count({where:{targetId:f.payment.id,action:'PAYMENT_CANCEL'}}),1);
 assert.equal((await db.contract.findUniqueOrThrow({where:{id:f.contract!.id}})).receivedAmount.toString(),'0');
 assert.equal((await f.service.listPayments({status:'PENDING'})).total,0);assert.equal((await f.service.listPayments({status:'CANCELLED'})).list[0].id,f.payment.id);
 assert.equal((await financeContractChoices(db,f.actor,{page:1,keyword:'',id:f.contract!.id},'payment.create')).list[0].pendingAmount,'0.00');
 assert.equal(await registrationRecallBlock(db,f.row.id),null);
 await assert.rejects(f.service.confirmPayment(f.payment.id,{}));
});
test('cancellation rechecks current role, organization scope, reason and version',async()=>{
 const f=await setup();await assert.rejects(f.cancel.cancel(f.payment.id,{reason:' ',version:1}));await assert.rejects(f.cancel.cancel(f.payment.id,{reason:'旧版本',version:2}));
 const otherId=id();const other=await db.organization.create({data:{id:otherId,code:id(),name:'其他所',type:'BRANCH',path:'/'+otherId}});
 await db.contract.update({where:{id:f.contract!.id},data:{branchId:other.id}});await assert.rejects(f.cancel.cancel(f.payment.id,{reason:'跨所',version:1}));
 await db.contract.update({where:{id:f.contract!.id},data:{branchId:f.org.id}});
 await db.userRole.updateMany({where:{userId:f.user.id},data:{revokedAt:new Date(),revokedByUserId:f.user.id,revokeReason:'合成测试撤销当前财务权限'}});await assert.rejects(f.cancel.cancel(f.payment.id,{reason:'已撤销权限',version:1}));
 assert.equal((await db.payment.findUniqueOrThrow({where:{id:f.payment.id}})).status,'PENDING');
});
test('worksheet exposes cancellation for a registrar’s own pending receipt without confirmation permission', async () => {
  const f = await setup(false, false);
  const outsider = await db.user.create({ data: { username: id(), password: 'unused' } });
  const receipt = { contractId: f.contract!.id, customerId: f.customer.id, amount: 25 };
  const other = await db.payment.create({ data: { ...receipt, paymentNo: id(), createdBy: outsider.id } });
  const confirmed = await db.payment.create({ data: {
    ...receipt, paymentNo: id(), createdBy: f.user.id, status: 'CONFIRMED', confirmedAt: new Date(),
  } });
  const workspace = await db.collabWorkspace.create({ data: {
    organizationId: f.org.id, name: '财务工作区', ownerId: f.user.id,
    members: { create: { principalId: f.user.id, role: 'OWNER', rowScope: 'ALL' } },
  } });
  const base = await db.collabBase.create({ data: { workspaceId: workspace.id, name: '财务' } });
  const table = await db.collabTable.create({ data: {
    baseId: base.id, name: '收款', source: 'PAYMENTS', createdBy: f.user.id,
  } });
  await db.collabExtension.create({ data: {
    tableId: table.id, recordId: f.payment.id, values: {}, updatedBy: f.user.id,
  } });
  const worksheet = new CollaborationService(db, f.actor);
  assert.equal((await worksheet.describe(table.id)).canDeleteRecords, false);
  const records = (await worksheet.query(table.id, {})).records as Array<{ id: string; version: number; cancelPaymentVersion?: number }>;
  assert.equal(records.length, 3);
  assert.equal(records.find(r => r.id === f.payment.id)?.version, 2);
  assert.equal(records.find(r => r.id === f.payment.id)?.cancelPaymentVersion, 1);
  assert.equal(records.find(r => r.id === other.id)?.cancelPaymentVersion, undefined);
  assert.equal(records.find(r => r.id === confirmed.id)?.cancelPaymentVersion, undefined);
  const input = { version: 1, reason: '本人误录' };
  await assert.rejects(f.cancel.cancel(other.id, input), /无权操作/);
  await assert.rejects(f.cancel.cancel(confirmed.id, input), /仅可取消尚未确认/);
  assert.equal((await f.cancel.cancel(f.payment.id, input)).status, 'CANCELLED');
  const history = (await worksheet.record(table.id, f.payment.id)).record as {
    cancelPaymentVersion?: number; archiveCancelledPaymentVersion?: number; paymentDeleteBlocked?: boolean;
  };
  assert.equal(history.cancelPaymentVersion, undefined);
  assert.equal(history.archiveCancelledPaymentVersion, 2);
  assert.equal(history.paymentDeleteBlocked, true);
});
for(const noContract of [false,true])test(`confirmation/cancellation race has exactly one winner (no contract=${noContract})`,async()=>{
 const f=await setup(noContract);
 const results=await Promise.allSettled([f.cancel.cancel(f.payment.id,{reason:'竞争测试',version:1}),f.service.confirmPayment(f.payment.id,{})]);
 assert.equal(results.filter(r=>r.status==='fulfilled').length,1);
 const receipt=await db.payment.findUniqueOrThrow({where:{id:f.payment.id}});
 assert.ok(['CANCELLED','CONFIRMED'].includes(receipt.status));
 assert.equal(await db.operationLog.count({where:{targetId:f.payment.id,action:{in:['PAYMENT_CANCEL','PAYMENT_CONFIRM']}}}),1);
 if(f.contract)assert.equal((await db.contract.findUniqueOrThrow({where:{id:f.contract.id}})).receivedAmount.toNumber(),receipt.status==='CONFIRMED'?100:0);
 if(receipt.status==='CONFIRMED')await assert.rejects(f.cancel.cancel(receipt.id,{reason:'确认后不能取消',version:receipt.version}));
});
test('no-contract receipt remains readable and cancellable after recall, while finance work is suspended',async()=>{
 const f=await setup(true);await db.case.update({where:{id:f.row.id},data:{status:'PENDING'}});await db.caseRegistration.update({where:{id:f.registration.id},data:{status:'REVOKED'}});
 const finance=new CaseFinanceService(db,f.actor);assert.equal((await finance.list({})).total,0);
 assert.equal((await f.service.getPayment(f.payment.id)).id,f.payment.id);await assert.rejects(f.service.confirmPayment(f.payment.id,{}));
 const otherId=id();const other=await db.organization.create({data:{id:otherId,code:id(),name:'其他所',type:'BRANCH',path:'/'+otherId}});
 await db.caseFinanceTask.update({where:{id:f.task.id},data:{branchId:other.id}});await assert.rejects(f.cancel.cancel(f.payment.id,{reason:'跨所',version:1}));
 await db.caseFinanceTask.update({where:{id:f.task.id},data:{branchId:f.org.id}});
 await f.cancel.cancel(f.payment.id,{reason:'撤销后清理',version:1});assert.equal((await f.service.listPayments({status:'CANCELLED'})).total,1);
 await db.case.update({where:{id:f.row.id},data:{status:'ACCEPTED'}});await db.caseRegistration.update({where:{id:f.registration.id},data:{status:'APPROVED'}});
 assert.equal((await finance.list({})).total,1);assert.equal((await finance.detail(f.task.id)).receipts[0].status,'CANCELLED');assert.equal(await db.payment.count(),1);
 const next=await finance.createPayment(f.task.id,{amount:'1000',payerName:'合成付款人',paidAt:'2026-12-01',idempotencyKey:id()});assert.notEqual(next.id,f.payment.id);
});
test('recall distinguishes effective lifecycle state from preserved history and still rejects monetary history',async()=>{
 const f=await setup();const workspace=await db.collabWorkspace.create({data:{name:'合成业务',ownerId:f.user.id,organizationId:f.org.id}});const base=await db.collabBase.create({data:{name:'合成业务',workspaceId:workspace.id}});
 async function link(kind:string,status:string,parentRecordId?:string){const table=await db.collabTable.create({data:{name:kind,baseId:base.id,createdBy:f.user.id,lifecycleKind:kind}});const field=await db.collabField.create({data:{tableId:table.id,name:'状态',options:{lifecycleKey:'status'}}});const record=await db.collabRecord.create({data:{tableId:table.id,createdBy:f.user.id,updatedBy:f.user.id,ownerId:f.user.id,values:{[field.id]:status}}});await db.collabLifecycleLink.create({data:{caseId:f.row.id,tableId:table.id,recordId:record.id,parentRecordId,kind,status}});return {table,field,record};}
 const after=await link('AFTER_SALES','REFUND_REQUIRED'),refund=await link('CASE_REFUNDS','AUTO_PENDING',after.record.id);
 assert.equal((await registrationLifecycleBlockers(db,f.row.id)).length,2);assert.match((await registrationRecallBlock(db,f.row.id))!,/需退款/);
 await db.collabRecord.updateMany({data:{archived:true}});assert.equal((await registrationLifecycleBlockers(db,f.row.id)).length,2);
 await db.collabLifecycleLink.update({where:{recordId:after.record.id},data:{status:'RESOLVED'}});await db.collabRecord.update({where:{id:after.record.id},data:{values:{[after.field.id]:'RESOLVED'}}});await db.collabLifecycleLink.update({where:{recordId:refund.record.id},data:{status:'AUTO_WITHDRAWN'}});
 assert.equal(await registrationRecallBlock(db,f.row.id),null);assert.equal(await db.collabLifecycleLink.count(),2);assert.equal(await db.collabRecord.count(),2);
 await db.collabLifecycleLink.update({where:{recordId:refund.record.id},data:{status:'CANCELLED'}});await db.collabRecord.update({where:{id:refund.record.id},data:{archived:false,values:{[refund.field.id]:'CANCELLED'}}});assert.equal(await registrationRecallBlock(db,f.row.id),null);
 await db.payment.update({where:{id:f.payment.id},data:{status:'VOIDED',confirmedAt:new Date(),voidedAt:new Date()}});assert.match((await registrationRecallBlock(db,f.row.id))!,/确认到账/);
});
