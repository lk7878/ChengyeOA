import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { clearTestApplicationData, createTestPrisma } from '../helpers/test-database';
import { deliverCollectionReminders } from '../../app/application/case/collection-reminder';

import { PERMISSION_CATALOG } from '../../app/domain/authorization/permission-catalog';

async function grant(userId:string, resource:string, scopeType='ALL') {
  const code=resource+'.read';
  const role=await db.role.create({data:{name:userId,code:userId,type:'BUSINESS',permissions:{create:[
    {permissionId:PERMISSION_CATALOG.find(p=>p.code===code)!.id},
  ]}}});
  const scope=await db.dataScope.create({data:{name:userId,scopeType}});
  await db.roleDataScope.create({data:{roleId:role.id,resource,dataScopeId:scope.id}});
  await db.userRole.create({data:{userId,roleId:role.id,validFrom:new Date(0)}});
}
const db = createTestPrisma();
const start = new Date('2026-11-01T01:12:00Z');
const day = (n: number) => new Date(start.getTime() + n*86400000);
const scan = (n: number) => deliverCollectionReminders(db, day(n));
test.beforeEach(async () => {
  await clearTestApplicationData(db);
  await db.organization.create({data:{id:'org',code:'org',name:'测试总所',type:'FIRM',path:'/org'}});
  await db.employee.create({data:{id:'lawyer',employeeNo:'L',name:'测试主办',phone:'13800000000',type:'LAWYER',status:'FORMAL',entryDate:start}});
  await db.user.create({data:{id:'lead',username:'lead',password:'unused',employeeId:'lawyer'}});
  await db.user.create({data:{id:'creator',username:'creator',password:'unused'}});
  await db.collabWorkspace.create({data:{id:'w',organizationId:'org',ownerId:'creator',name:'测试'}});
  await db.collabBase.create({data:{id:'base',workspaceId:'w',name:'案件管理'}});
  await db.collabTable.create({data:{id:'table',baseId:'base',name:'案件管理表',source:'CASES',createdBy:'creator'}});
  await grant('lead','case');
  await db.collabMember.create({data:{workspaceId:'w',principalId:'lead',role:'EDITOR',rowScope:'ALL'}});
  await db.customer.create({data:{id:'customer',customerNo:randomUUID(),name:'虚拟客户',phone:'0',phoneHash:randomUUID(),createdBy:'creator'}});
});
test.after(async()=>{await clearTestApplicationData(db); await db.$disconnect();});

async function fixture(id='A', method='常规代理', status='ACCEPTED') {
  await db.case.create({data:{id,caseNo:id,title:'不在通知显示',caseType:'民事',customerId:'customer',lawyerId:'lawyer',
    branchId:'org',createdBy:'creator',createdAt:day(-10),status,intakeData:{feeCollectionMethod:method,signedDate:start.toISOString()}}});
  await db.caseRegistration.create({data:{id:'r'+id,caseId:id,tableId:'table',caseVersion:1,recordVersion:1,submittedBy:'creator',
    reviewerId:'creator',status:'APPROVED',createdAt:day(2)}});
  await db.caseFinanceTask.create({data:{id:'f'+id,caseId:id,registrationId:'r'+id,caseNo:id,customerName:'虚拟客户',customerId:'customer',
    createdBy:'creator',amount:4000,snapshot:{}}});
}

test('签约满七日首次提示主办律师，重试、并发和查看通知不重复发送，停机后只补一次',async()=>{
  await fixture();
  assert.equal(await deliverCollectionReminders(db,new Date(day(7).getTime()-1)),0);
  assert.equal((await Promise.all([scan(7),scan(7)])).sort().join(','),'0,1');
  const notice=await db.notification.findFirstOrThrow();
  assert.equal(notice.userId,'lead');
  assert.equal(notice.routeUrl,'/cases?base=base&table=table&record=A');
  assert.equal(notice.relatedType,'CASE_COLLECTION');
  assert.doesNotMatch(notice.content,/虚拟客户|不在通知显示/);
  await db.notification.update({where:{id:notice.id},data:{isRead:true}});
  assert.equal(await scan(13),0);
  assert.equal(await scan(14),1);
  assert.equal(await scan(37),1);
  assert.equal(await scan(42),0);
  assert.equal(await scan(44),1);
  assert.equal(await db.notification.count(),4);
});

test('按累计确认到账口径，待确认不算到账，任务或合同足额到账后停止，退款不重新触发', async()=>{
  await fixture(); await fixture('B','常规代理','PROCESSING');
  await db.contract.create({data:{id:'k',contractNo:'K',contractType:'FORMAL',signDate:start,title:'测试',customerId:'customer',createdBy:'creator'}});
  await db.case.update({where:{id:'B'},data:{contractId:'k'}});
  const payment={customerId:'customer',createdBy:'creator',amount:'4000.00'};
  await db.payment.create({data:{...payment,paymentNo:'a',financeTaskId:'fA',status:'PENDING'}});
  await db.payment.create({data:{...payment,paymentNo:'b',contractId:'k',status:'CONFIRMED'}});
  assert.equal(await scan(7),1);
  assert.equal((await db.notification.findFirstOrThrow()).relatedId,'A');
  await db.payment.update({where:{paymentNo:'a'},data:{status:'CONFIRMED'}});
  assert.equal(await scan(14),0);
  await db.payment.updateMany({data:{status:'REFUNDED'}});
  assert.equal(await scan(21),0);
  await db.payment.update({where:{paymentNo:'a'},data:{status:'VOIDED'}});
  assert.equal(await scan(21),1);
});

test('其他代理方式、草稿、已结案、已归档、撤销、已删除、无需收款及停用账户均不通知',async()=>{
  await fixture('risk','半风险代理');
  await fixture('infinite');
  await db.case.update({where:{id:'infinite'},data:{intakeData:{feeCollectionMethod:'常规代理',signedDate:'-infinity'}}});
  await fixture('invalid');
  await db.case.update({where:{id:'invalid'},data:{intakeData:{feeCollectionMethod:'常规代理',signedDate:'2026-02-31'}}});
  for (const status of ['PENDING','CLOSED','ARCHIVED']) await fixture(status,'常规代理',status);
  await fixture('deleted'); await db.case.update({where:{id:'deleted'},data:{deletedAt:day(1)}});
  await fixture('revoked'); await db.caseRegistration.update({where:{id:'rrevoked'},data:{status:'REVOKED'}});
  await fixture('waived'); await db.caseFinanceTask.update({where:{id:'fwaived'},data:{collectionNotRequiredReason:'无需收款'}});
  assert.equal(await scan(7),0);
  await fixture();
  await db.user.update({where:{id:'lead'},data:{status:'DISABLED'}});
  assert.equal(await scan(7),0);
  await db.user.update({where:{id:'lead'},data:{status:'ENABLED'}});
  await db.employee.update({where:{id:'lawyer'},data:{status:'LEAVED'}});
  assert.equal(await scan(7),0);
});

test('财务按收款权限和数据范围接收，主办律师不可访问时仍然通知有权财务',async()=>{
  await fixture();
  for(const id of ['finance','denied','unrelated','admin']) {
    await db.employee.create({data:{id,employeeNo:id,name:id,phone:'13800000000',type:id==='admin'?'ADMIN':'FINANCE',status:'FORMAL',entryDate:start}});
    await db.user.create({data:{id,username:id,password:'unused',employeeId:id}});
    if(id!=='denied')await grant(id,'payment',id==='unrelated'?'SELF':'ALL');
  }
  assert.equal(await scan(7),2);
  const sent=await db.notification.findMany({orderBy:{userId:'asc'}});
  assert.deepEqual(sent.map(n=>n.userId),['finance','lead']);
  assert.equal(sent[0].routeUrl,'/payments?caseFinance=1&task=fA');
  await db.collabMember.deleteMany({where:{principalId:'lead'}});
  assert.equal(await scan(14),1);
  assert.equal(await db.notification.count({where:{userId:'finance'}}),2);
});

test('旧合同以合同签订时间为准，缺少签约日不兜底，日期按北京时间零点换算',async()=>{
  await fixture('A'); await fixture('B'); await fixture('C');
  await db.contract.create({data:{id:'k',contractNo:'K',contractType:'FORMAL',signDate:day(4),title:'测试',customerId:'customer',createdBy:'creator'}});
  await db.case.update({where:{id:'A'},data:{contractId:'k'}});
  await db.case.update({where:{id:'B'},data:{intakeData:{feeCollectionMethod:'常规代理'}}});
  await db.case.update({where:{id:'C'},data:{intakeData:{feeCollectionMethod:'常规代理',signedDate:'2026-11-01'}}});
  assert.equal(await deliverCollectionReminders(db,new Date('2026-11-07T15:59:59.999Z')),0);
  assert.equal(await deliverCollectionReminders(db,new Date('2026-11-07T16:00:00Z')),1);
  assert.equal((await db.notification.findFirstOrThrow()).relatedId,'C');
  assert.equal(await scan(10),0);
  assert.equal(await scan(11),1);
  assert.equal(await db.notification.count({where:{relatedId:'B'}}),0);
});

async function grantFinance() {
  await db.employee.create({ data: {
    id: 'fin', employeeNo: 'F', name: '测试财务', phone: '0', type: 'FINANCE', status: 'FORMAL', entryDate: start,
  } });
  await db.user.create({ data: { id: 'fin', username: 'fin', password: 'unused', employeeId: 'fin' } });
  await grant('fin', 'payment');
}

test('主办律师可读客户电话时，审计和提醒共同提交，律师与财务各收一份', async () => {
  await fixture();
  await grantFinance();
  await db.role.update({ where: { code: 'lead' }, data: {
    permissions: { create: { permissionId: PERMISSION_CATALOG.find(p => p.code === 'customer.read')!.id } },
    fieldPermissions: { create: { resource: 'customer', fieldCode: 'customer.phone', readLevel: 'READ' } },
  } });
  await db.collabField.create({ data: {
    tableId: 'table', name: '客户电话', type: 'TEXT', options: { businessKey: 'intake.customerPhone' },
  } });
  await db.case.update({ where: { id: 'A' }, data: {
    intakeData: { feeCollectionMethod: '常规代理', signedDate: start.toISOString(), customerPhone: '13800009999' },
  } });
  assert.equal(await scan(7), 2);
  assert.equal(await db.operationLog.count({ where: { action: 'READ_L3_FIELDS', userId: 'lead', targetId: 'A' } }), 1);
  const sent = await db.notification.findMany({ orderBy: { userId: 'asc' } });
  assert.deepEqual(sent.map(n => n.userId), ['fin', 'lead']);
  assert.doesNotMatch(JSON.stringify(sent), /13800009999|虚拟客户/);
});

test('一案写入失败不回滚其他案件，下一次仅补发失败案件', async () => {
  await fixture('A');
  await fixture('B');
  await grantFinance();
  const failures: string[] = [];
  // Exercise an actual aborted PostgreSQL transaction instead of mocking createMany.
  await db.$executeRaw`ALTER TABLE notification ADD CONSTRAINT test_collection_failure
    CHECK ("relatedId" <> 'A' OR "userId" <> 'lead')`;
  try {
    assert.equal(await deliverCollectionReminders(db, day(7), id => failures.push(id)), 2);
    assert.deepEqual(failures, ['A']);
    assert.equal(await db.notification.count({ where: { relatedId: 'A' } }), 0);
    assert.equal(await db.notification.count({ where: { relatedId: 'B' } }), 2);
  } finally {
    await db.$executeRaw`ALTER TABLE notification DROP CONSTRAINT test_collection_failure`;
  }
  assert.equal(await scan(7), 2);
  assert.equal(await scan(7), 0);
  assert.equal(await db.notification.count({ where: { relatedId: 'A' } }), 2);
  assert.equal(await db.notification.count({ where: { relatedId: 'B' } }), 2);
});

test('同案从未收款到尾款沿用七天间隔，双方各收一次，混合来源足额到账后停发', async () => {
  await fixture();
  await grantFinance();
  await db.contract.create({ data: {
    id: 'k', contractNo: 'K', contractType: 'FORMAL', signDate: start, title: '测试',
    customerId: 'customer', createdBy: 'creator', amount: '45000.00',
  } });
  await db.case.update({ where: { id: 'A' }, data: { contractId: 'k' } });
  const payment = { customerId: 'customer', createdBy: 'fin' };
  await db.payment.create({ data: {
    ...payment, paymentNo: 'first', contractId: 'k', amount: '10000.00', status: 'PENDING',
  } });
  assert.equal(await scan(6), 0);
  assert.equal(await scan(7), 2);
  assert.equal(await db.notification.count({ where: { title: '常规代理案件收款提醒' } }), 2);
  await db.payment.update({ where: { paymentNo: 'first' }, data: { status: 'CONFIRMED' } });
  await db.payment.create({ data: {
    ...payment, paymentNo: 'rest', financeTaskId: 'fA', amount: '35000.00', status: 'PENDING',
  } });
  assert.equal(await scan(13), 0);
  assert.equal(await scan(14), 2);
  assert.equal(await scan(14), 0);
  await db.notification.updateMany({ data: { isRead: true } });
  assert.equal(await scan(21), 2);
  for (const n of [14, 21]) {
    const rows = await db.notification.findMany({ where: { createdAt: day(n) }, orderBy: { userId: 'asc' } });
    assert.deepEqual(rows.map(r => r.userId), ['fin', 'lead']);
    assert.equal(rows[0].routeUrl, '/payments?caseFinance=1&task=fA');
    assert.equal(rows[1].routeUrl, '/cases?base=base&table=table&record=A');
    for (const row of rows) {
      assert.equal(row.relatedType, 'CASE_COLLECTION');
      assert.equal(row.title, '常规代理案件尾款提醒');
      assert.match(row.content, /部分到账/);
    }
  }
  await db.payment.update({ where: { paymentNo: 'rest' }, data: { status: 'CONFIRMED' } });
  assert.equal(await scan(28), 0);
  assert.equal(await scan(70), 0);
  assert.equal(await db.notification.count(), 6);
});

test('差一分钱仍催尾款，只有已执行的减免抵扣应收，全额减免后不再催款', async () => {
  await fixture();
  await db.contract.create({ data: {
    id: 'k', contractNo: 'K', contractType: 'FORMAL', signDate: start, title: '测试',
    customerId: 'customer', createdBy: 'creator', amount: 4000,
  } });
  await db.case.update({ where: { id: 'A' }, data: { contractId: 'k' } });
  await db.payment.create({ data: {
    customerId: 'customer', createdBy: 'creator', paymentNo: 'part', contractId: 'k',
    amount: '3999.99', status: 'CONFIRMED',
  } });
  await db.refundRequest.create({ data: {
    requestNo: 'waiver', type: 'WAIVER', contractId: 'k', customerId: 'customer', amount: '0.01',
    status: 'APPROVED', reason: '合成减免', createdBy: 'creator',
  } });
  assert.equal(await scan(7), 1);
  assert.equal((await db.notification.findFirstOrThrow()).title, '常规代理案件尾款提醒');
  await db.refundRequest.update({ where: { requestNo: 'waiver' }, data: { status: 'EXECUTED' } });
  assert.equal(await scan(14), 0);
  await db.payment.update({ where: { paymentNo: 'part' }, data: { status: 'VOIDED' } });
  await db.refundRequest.update({ where: { requestNo: 'waiver' }, data: { amount: '4000.00' } });
  assert.equal(await scan(21), 0);
});
