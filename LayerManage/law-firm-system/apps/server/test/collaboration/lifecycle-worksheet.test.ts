import { notifyApprovedCaseRefunds } from '../../app/application/workflow/case-refund-finance-notice';
import { WorkflowService } from '../../app/application/workflow/workflow-service';
import { createInvoiceReviewerFixture, issuedInvoiceFixture } from '../helpers/invoice-reviewer';
import { seedCaseNumbering } from '../helpers/case-numbering';
import { InvoiceService } from '../../app/application/finance/invoice-service';
import { standardizeCaseWorksheets } from '../../scripts/maintenance/standardize-case-worksheets';
import { ContractService } from '../../app/application/contract/contract-service';
import { ReceivableService } from '../../app/application/contract/receivable-service';
import { RefundService } from '../../app/application/finance/refund-service';
import { CASE_FIELD_ORDER } from '../../app/application/case/intake-contract';
import { CaseService } from '../../app/application/case/case-service';
import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID as key } from 'node:crypto';
import { PrismaClient } from '@prisma/client';
import { CollaborationService } from '../../app/application/collaboration/collaboration-service';
import { AuthorizationContext } from '../../app/application/authorization/authorization-service';
import { PERMISSION_CATALOG } from '../../app/domain/authorization/permission-catalog';
import { clearTestApplicationData, createTestPrisma } from '../helpers/test-database';

let db: PrismaClient, svc: CollaborationService, base: string, org: string, user: string, employee: string;

test('three canonical receipts sync to cases; edits, delete/undo, vouchers and role boundaries remain consistent', async()=>{
  const {contract,row}=await setup();
  await db.contract.update({where:{id:contract.id},data:{amount:'30000'}});
  const payments=await svc.createTable(base,{name:'财务明细',source:'PAYMENTS'},key());
  const cases=await svc.createTable(base,{name:'案件',source:'CASES'},key());
  const p=await svc.describe(payments.id),c=await svc.describe(cases.id);
  const pf=(name:string)=>p.fields.find(f=>(f.options as Record<string,unknown>).businessKey===name)!;
  const cf=(name:string)=>c.fields.find(f=>(f.options as Record<string,unknown>).businessKey===name)!;
  const finance=new ReceivableService(db,{actorUserId:user},ctx);
  const saved=[];
  for(const [amount,date] of [['10000','2026-01-02'],['5000','2026-03-06'],['5000','2026-10-15']]) {
    const item=await finance.createPayment({contractId:contract.id,amount,paidAt:date+'T02:00:00.000Z'});
    saved.push(await finance.confirmPayment(item.id,{}));
  }
  const read=async()=> (await svc.record(cases.id,row.id)).record;
  assert.equal((await read()).values[cf('receiptTotal').id],'20000.00');
  assert.equal(((await read()).values[cf('receiptDetails').id] as unknown[]).length,3);
  assert.equal(cf('receiptTotal').writable,false);
  await assert.rejects(svc.saveRecord(cases.id,row.id,{schemaVersion:1,version:row.version,values:{[cf('receiptTotal').id]:'1'}},key()),/COLLAB_USE_BUSINESS_ACTION|COLLAB_READONLY_FIELD/);
  const deleted=await svc.saveRecord(payments.id,saved[1].id,{schemaVersion:1,version:saved[1].version,archived:true},key());
  assert.equal((await read()).values[cf('receiptTotal').id],'15000.00');
  assert.equal((await db.contract.findUniqueOrThrow({where:{id:contract.id}})).receivedAmount.toFixed(2),'15000.00');
  await svc.reverseRecordOperation(payments.id,deleted.operationId,{direction:'undo'},key());
  assert.equal((await read()).values[cf('receiptTotal').id],'20000.00');
  const file=await db.collabAttachment.create({data:{tableId:payments.id,ownerId:user,name:'第一笔.pdf',mimeType:'application/pdf',size:1,storageKey:key()}});
  await svc.saveRecord(payments.id,saved[0].id,{schemaVersion:1,version:saved[0].version,values:{[pf('voucherFiles').id]:[file.id]}},key());
  const invoices=new InvoiceService(db,{actorUserId:user},ctx);
  const { id: reviewerId } = await createInvoiceReviewerFixture(db);
  const invoiceReview = new InvoiceService(db, { actorUserId: reviewerId }, {
    ...ctx, userId: reviewerId, grants: [], permissionCodes: [], isSystemSuperAdmin: false,
  });
  const invoice=await invoices.createInvoice({reviewerId,contractId:contract.id,amount:'10000'});
  assert.equal(((await read()).values[cf('receiptDetails').id] as {invoiceStatus:string}[])[0].invoiceStatus,'NOT_ISSUED');
  await invoiceReview.approveInvoice(invoice.id,{});
  await invoices.completeInvoice(invoice.id,{invoiceNo:'INV-001',attachments:[issuedInvoiceFixture]});
  assert.equal(((await read()).values[cf('receiptDetails').id] as {invoiceStatus:string}[])[0].invoiceStatus,'ISSUED');
  assert.equal((await svc.record(payments.id,saved[0].id)).record.values[pf('invoiceNo').id],'INV-001');
  await assert.rejects(finance.createPayment({contractId:contract.id,amount:'1'}),/VALIDATION_FAILED/);
  const receipt=(await svc.record(payments.id,saved[0].id)).record;
  await assert.rejects(svc.saveRecord(payments.id,saved[0].id,{schemaVersion:1,version:receipt.version,values:{[pf('paidAt').id]:null}},key()),/COLLAB_REQUIRED_FIELD|COLLAB_INVALID_VALUE/);
  const ordinary={...ctx,isSystemSuperAdmin:false,permissionCodes:ctx.permissionCodes.filter(p=>!p.startsWith('payment.')),grants:ctx.grants.filter(p=>!p.permissionCode.startsWith('payment.'))};
  const caseReader=new CollaborationService(db,ordinary);
  assert.equal((await caseReader.record(cases.id,row.id)).record.values[cf('receiptTotal').id],'20000.00');
  assert.equal((await caseReader.attachment(cases.id,file.id)).id,file.id);
  await assert.rejects(caseReader.saveRecord(payments.id,saved[2].id,{schemaVersion:1,version:saved[2].version,values:{[pf('amount').id]:'1'}},key()));
  const unrelated=await db.collabAttachment.create({data:{tableId:payments.id,ownerId:user,name:'未关联.pdf',mimeType:'application/pdf',size:1,storageKey:key()}});
  await assert.rejects(caseReader.attachment(cases.id,unrelated.id),/COLLAB_FORBIDDEN/);
  const otherTable=await svc.createTable(base,{name:'同源收款表',source:'PAYMENTS'},key());
  assert.equal((await svc.attachment(otherTable.id,file.id)).id,file.id,'canonical vouchers work from every authorized receipt worksheet');
  const adjusted=await svc.saveRecord(payments.id,saved[2].id,{schemaVersion:1,version:saved[2].version,values:{[pf('amount').id]:'4500'}},key());
  assert.equal((await read()).values[cf('receiptTotal').id],'19500.00');
  await svc.reverseRecordOperation(payments.id,adjusted.operationId,{direction:'undo'},key());
  assert.equal((await read()).values[cf('receiptTotal').id],'20000.00');
  assert.equal(await db.payment.count({where:{deletedAt:null}}),3);
});

test('case refund creates one financial application; approved execution writes back immutable results exactly once', async()=>{
  const {a,r,row,contract,vals,create}=await setup();
  const finance=new ReceivableService(db,{actorUserId:user},ctx);
  const payment=await finance.createPayment({contractId:contract.id,amount:'300',paidAt:'2026-10-20T01:00:00Z'});
  await finance.confirmPayment(payment.id,{});
  const after=await create(a,{upstreamId:row.id,content:'协商失败',status:'REFUND_REQUIRED'});
  const source=await create(r,{upstreamId:after.id,content:'申请退款',amount:'100',recipientName:'张某',recipientAccount:'001234'});
  let request=await db.refundRequest.findUniqueOrThrow({where:{sourceRecordId:source.id}});
  assert.equal(request.status,'PENDING'); assert.equal(request.amount.toFixed(2),'100.00'); assert.equal(request.recipientAccount,'001234');
  const financialTable=await svc.createTable(base,{name:'退费业务',source:'REFUNDS'},key());
  const f=await svc.describe(financialTable.id);
  const ff=(name:string)=>f.fields.find(field=>(field.options as Record<string,unknown>).businessKey===name)!;
  assert.equal((await svc.query(financialTable.id,{})).total,1);
  const refundService=new RefundService(db,{actorUserId:user},ctx);
  // Previously submitted finance requests retain their payment anchor when linked by the upgrade.
  await db.refundRequest.update({where:{id:request.id},data:{paymentId:payment.id}});
  await refundService.approveRefundRequest(request.id,{});
  await assert.rejects(refundService.executeRefundRequest(request.id,{}),/REFUND_EXECUTION_DETAILS_REQUIRED/);
  const file=await db.collabAttachment.create({data:{tableId:financialTable.id,ownerId:user,name:'退款回单.pdf',mimeType:'application/pdf',size:1,storageKey:key()}});
  request=await db.refundRequest.findUniqueOrThrow({where:{id:request.id}});
  await svc.saveRecord(financialTable.id,request.id,{schemaVersion:1,version:request.version,values:{[ff('actualAmount').id]:'80',[ff('paidAt').id]:'2026-10-21T03:00:00.000Z',[ff('voucherFiles').id]:[file.id]}},key());
  const noFinance={...ctx,isSystemSuperAdmin:false,permissionCodes:ctx.permissionCodes.filter(p=>p!=='refund.execute'),grants:ctx.grants.filter(p=>p.permissionCode!=='refund.execute')};
  await assert.rejects(new RefundService(db,{actorUserId:user},noFinance).executeRefundRequest(request.id,{}));
  await refundService.executeRefundRequest(request.id,{});
  await refundService.executeRefundRequest(request.id,{});
  const result=(await svc.record(r.table.id,source.id)).record;
  const rf=(name:string)=>r.fields.find(field=>(field.options as Record<string,unknown>).lifecycleKey===name)!;
  assert.equal(result.values[rf('actualRefundAmount').id],'80.00');
  assert.equal(result.values[rf('refundStatus').id],'已退款');
  assert.deepEqual(result.values[rf('refundReceiptLookup').id],[file.id]);
  assert.equal((await svc.attachment(r.table.id,file.id)).id,file.id);
  assert.equal((await db.contract.findUniqueOrThrow({where:{id:contract.id}})).receivedAmount.toFixed(2),'220.00');
  const caseTable = await svc.createTable(base, { name: '退费后净到账核对', source: 'CASES' }, key());
  const caseFields = (await svc.describe(caseTable.id)).fields;
  const field = (businessKey: string) => caseFields.find(item => (item.options as Record<string, unknown>).businessKey === businessKey)!.id;
  const amounts = (await svc.record(caseTable.id, row.id)).record.values;
  assert.deepEqual([amounts[field('receiptTotal')], amounts[field('refundTotal')], amounts[field('netReceiptTotal')]],
    ['300.00', '80.00', '220.00']);
  const receipts = amounts[field('receiptDetails')] as { amount: string; refunds: { number: string; amount: string }[] }[];
  assert.equal(receipts[0].amount, '300.00');
  assert.deepEqual(receipts[0].refunds.map(refund => [refund.number, refund.amount]), [[request.requestNo, '80.00']]);
  assert.equal(await db.refundAllocation.count({where:{refundId:request.id}}),1);
  await assert.rejects(svc.saveRecord(r.table.id,source.id,{schemaVersion:1,version:source.version,values:vals(r,{actualRefundAmount:'1'})},key()),/COLLAB_READONLY_FIELD/);
  await assert.rejects(svc.saveRecord(r.table.id,source.id,{schemaVersion:1,version:source.version,archived:true},key()),/LIFECYCLE_FINANCE_LOCKED/);
  await assert.rejects(finance.voidPayment(payment.id,{reason:'不能覆盖退款历史'}),/FINANCE_RECEIPT_HAS_REFUND/);
  assert.equal(await db.refundRequest.count({where:{sourceRecordId:source.id}}),1);
});
test('case refund approval requires a complete current record and releases the same finance request', async () => {
  const { a, r, row, contract, vals, create } = await setup();
  const applicant = new WorkflowService(db, ctx);
  const systemRole = await db.role.create({ data: {
    name: '合成系统权限', code: 'SYSTEM_SUPER_ADMIN', type: 'SYSTEM',
  } });
  const financeEmployee = await db.employee.create({ data: {
    employeeNo: key(), name: '合成财务人员', phone: '13900000000',
    type: 'FINANCE', entryDate: new Date('2025-01-01'), status: 'FORMAL',
  } });
  const financeUser = await db.user.create({ data: { username: key(), password: 'unused', employeeId: financeEmployee.id } });
  await db.userRole.createMany({ data: [user, financeUser.id].map(userId =>
    ({ userId, roleId: systemRole.id, validFrom: new Date('2000-01-01') })) });
  const reviewUser = await db.user.create({ data: { username: key(), password: 'unused' } });
  const reviewRole = await db.role.create({ data: { name: '合成退费审核人', code: key(), type: 'BUSINESS',
    permissions: { create: ['approval.read', 'approval.process'].map(code => ({ permission: { connect: { code } } })) },
  } });
  await db.userRole.create({ data: { userId: reviewUser.id, roleId: reviewRole.id, validFrom: new Date('2000-01-01') } });
  const reviewer = new WorkflowService(db, { ...ctx, userId: reviewUser.id, isSystemSuperAdmin: false });
  const finance = new RefundService(db, { actorUserId: user }, ctx);
  const received = new ReceivableService(db, { actorUserId: user }, ctx);
  const receipt = await received.createPayment({ contractId: contract.id, amount: '300', paidAt: '2026-10-20T01:00:00Z' });
  await received.confirmPayment(receipt.id, {});
  const definition = await applicant.saveDefinition(undefined, {
    name: '案件退费',
    schema: {
      fields: [{ key: 'refund', label: '关联退费', type: 'relation', tableId: r.table.id, required: true,
        referenceFieldIds: Object.keys(vals(r, { amount: '', content: '', recipientName: '', recipientBank: '', recipientAccount: '' })) }],
      nodes: [
        { id: 'start', name: '发起', type: 'START', x: 0, y: 0 },
        { id: 'review', name: '复核', type: 'APPROVAL', x: 200, y: 0, mode: 'ALL',
          rule: { type: 'USER', ids: [reviewUser.id] }, actions: { return: true } },
        { id: 'end', name: '结束', type: 'END', x: 400, y: 0 },
      ],
      edges: [{ id: 'a', from: 'start', to: 'review' }, { id: 'b', from: 'review', to: 'end' }],
    },
    publish: true,
  });
  const after = await create(a, { upstreamId: row.id, content: '合成协商失败', status: 'REFUND_REQUIRED' });
  const todo = await db.collabLifecycleLink.findFirstOrThrow({ where: { parentRecordId: after.id }, include: { record: true } });
  const start = (version: number) => applicant.start({
    title: '合成退费', definitionId: definition.id, content: { refund: todo.recordId }, caseRefundVersion: version,
  }, key());
  await assert.rejects(start(todo.record.version), /请补齐退费资料.*申请退款金额.*退案事由/);
  assert.equal(await db.workflowInstance.count({ where: { definitionId: definition.id } }), 0);
  const edit = (version: number, input: Record<string, unknown>) => svc.saveRecord(r.table.id, todo.recordId, {
    values: vals(r, input), schemaVersion: r.table.schemaVersion, version,
  }, key());
  const saved = await edit(todo.record.version, {
    amount: '100', content: '合成退案事由', recipientName: '合成退款人', recipientBank: '合成开户行', recipientAccount: '001234',
  });
  const request = await db.refundRequest.findUniqueOrThrow({ where: { sourceRecordId: todo.recordId } });
  await assert.rejects(finance.approveRefundRequest(request.id, {}), /请先完成当前版本的案件退费审批/);
  await db.refundRequest.update({ where: { id: request.id }, data: { status: 'APPROVED' } });
  await assert.rejects(finance.executeRefundRequest(request.id, {}), /请先完成当前版本的案件退费审批/);
  await db.refundRequest.update({ where: { id: request.id }, data: { status: 'PENDING' } });
  await assert.rejects(start(todo.record.version), /退费记录已更新/);
  const starts = await Promise.allSettled([start(saved.version), start(saved.version)]);
  assert.equal(starts.filter(result => result.status === 'fulfilled').length, 1,
    starts.filter(result => result.status === 'rejected').map(result => String(result.reason)).join(' | '));
  const active = starts.find(result => result.status === 'fulfilled')!;
  assert.equal(active.status, 'fulfilled');
  const approval = active.value;
  assert.equal(approval.relationSnapshots.refund.version, saved.version);

  const amended = await edit(saved.version, { amount: '80' });
  await assert.rejects(reviewer.act(approval.id, { action: 'APPROVE', version: approval.version }, key()), /退费资料版本已变化/);
  const returned = await reviewer.act(approval.id, { action: 'RETURN', version: approval.version, returnNode: 'start', remark: '请核对新金额' }, key());
  const resubmitted = await applicant.act(returned.id, {
    action: 'RESUBMIT', version: returned.version, caseRefundVersion: amended.version,
  }, key());
  const approved = await reviewer.act(resubmitted.id, { action: 'APPROVE', version: resubmitted.version }, key());
  assert.equal(approved.status, 'APPROVED');
  assert.equal(approved.relationSnapshots.refund.version, amended.version);
  const locked = (await svc.record(r.table.id, todo.recordId)).record;
  assert.equal(locked.writable, false);
  assert.equal(locked.refundApproved, true);
  assert.equal(locked.values[Object.keys(vals(r, { refundStatus: '' }))[0]], '案件审批已通过 · 待财务核准');
  await assert.rejects(edit(amended.version, { amount: '10', recipientAccount: '000042' }), /CASE_REFUND_APPROVED_LOCKED/);
  await assert.rejects(svc.reverseRecordOperation(r.table.id, amended.operationId, { direction: 'undo' }, key()), /CASE_REFUND_APPROVED_LOCKED/);
  await notifyApprovedCaseRefunds(db);
  await notifyApprovedCaseRefunds(db);
  const notices = await db.notification.findMany({ where: { relatedType: 'CASE_REFUND_FINANCE', relatedId: request.id } });
  assert.deepEqual(notices.map(n => [n.userId, n.routeUrl]), [[financeUser.id, '/refunds/' + request.id]]);
  assert.equal(notices[0].content, request.requestNo);

  const correction = await applicant.start({
    definitionId: definition.id, title: '合成退费更正', content: { refund: todo.recordId },
    correctionOf: approved.id, caseRefundVersion: amended.version,
    caseRefundChanges: vals(r, { amount: '70', recipientAccount: '000042' }),
  }, key());
  assert.equal((await db.refundRequest.findUniqueOrThrow({ where: { id: request.id } })).amount.toFixed(2), '80.00');
  await assert.rejects(finance.approveRefundRequest(request.id, {}), /财务办理已暂停/);
  const corrected = await reviewer.act(correction.id, { action: 'APPROVE', version: correction.version }, key());
  assert.equal(corrected.relationSnapshots.refund.version, amended.version + 1);
  assert.equal((await applicant.detail(approved.id)).relationSnapshots.refund.version, amended.version);
  assert.equal((await svc.record(r.table.id, todo.recordId)).record.writable, false);
  const financialRecord = await db.refundRequest.findUniqueOrThrow({ where: { id: request.id } });
  assert.equal(financialRecord.amount.toFixed(2), '70.00');
  assert.equal(financialRecord.recipientAccount, '000042');
  await notifyApprovedCaseRefunds(db);
  assert.equal(await db.notification.count({ where: { relatedType: 'CASE_REFUND_FINANCE', relatedId: request.id } }), 2);
  const financiallyApproved = await finance.approveRefundRequest(request.id, {});
  assert.equal(financiallyApproved.amount, '70.00');
  assert.equal(financiallyApproved.status, 'APPROVED');
  await assert.rejects(finance.executeRefundRequest(request.id, {}), /REFUND_EXECUTION_DETAILS_REQUIRED/);
  const table = await svc.createTable(base, { name: '审批后退费业务', source: 'REFUNDS' }, key());
  const detail = await svc.describe(table.id);
  const financeField = (businessKey: string) => detail.fields.find(field => (field.options as Record<string, unknown>).businessKey === businessKey)!.id;
  const file = await db.collabAttachment.create({ data: {
    tableId: table.id, ownerId: user, name: '合成回单.pdf', mimeType: 'application/pdf', size: 1, storageKey: key(),
  } });
  await svc.saveRecord(table.id, request.id, {
    schemaVersion: detail.table.schemaVersion, version: financiallyApproved.version,
    values: { [financeField('actualAmount')]: '70', [financeField('paidAt')]: '2026-10-21T03:00:00.000Z', [financeField('voucherFiles')]: [file.id] },
  }, key());
  assert.equal((await finance.executeRefundRequest(request.id, {})).status, 'EXECUTED');
  assert.equal(await db.refundRequest.count({ where: { sourceRecordId: todo.recordId } }), 1);
});

test('pending refund deletion cancels its application; undo and rejected resubmission reuse the same financial request', async()=>{
  const {a,r,row,vals,create}=await setup();
  const after=await create(a,{upstreamId:row.id,content:'协商失败',status:'REFUND_REQUIRED'});
  const source=await create(r,{upstreamId:after.id,content:'退款申请',amount:'100'});
  const request=await db.refundRequest.findUniqueOrThrow({where:{sourceRecordId:source.id}});
  const removed=await svc.saveRecord(r.table.id,source.id,{schemaVersion:1,version:source.version,archived:true},key());
  assert.equal((await db.refundRequest.findUniqueOrThrow({where:{id:request.id}})).status,'REJECTED');
  await svc.reverseRecordOperation(r.table.id,removed.operationId,{direction:'undo'},key());
  assert.equal((await db.refundRequest.findUniqueOrThrow({where:{id:request.id}})).status,'PENDING');
  await new RefundService(db,{actorUserId:user},ctx).rejectRefundRequest(request.id,{comment:'请补充说明'});
  const latest=(await svc.record(r.table.id,source.id)).record;
  await svc.saveRecord(r.table.id,source.id,{schemaVersion:1,version:latest.version,values:vals(r,{content:'补充退款原因',amount:'90'})},key());
  const resubmitted=await db.refundRequest.findUniqueOrThrow({where:{id:request.id}});
  assert.equal(resubmitted.status,'PENDING');
  assert.equal(resubmitted.amount.toFixed(2),'90.00');
  assert.equal(resubmitted.approvedBy,null);
  assert.equal(resubmitted.approvedAt,null);
  assert.equal(await db.refundRequest.count({where:{sourceRecordId:source.id}}),1);
});

test.before(() => {
  db = createTestPrisma();
});
test.beforeEach(async () => {
  await clearTestApplicationData(db);
  org = key();
  await db.organization.create({
    data: { id: org, code: org, name: '表格测试', type: 'FIRM', path: '/' + org },
  });
  employee = (
    await db.employee.create({
      data: {
        employeeNo: key(),
        name: '测试员工',
        phone: '13800000000',
        type: 'LAWYER',
        status: 'FORMAL',
        entryDate: new Date('2020-01-01'),
      },
    })
  ).id;
  const position = await db.position.create({
    data: { code: key(), name: '律师', organizationId: org, categoryCode: 'LAWYER' },
  });
  await db.employeeAssignment.create({
    data: {
      employeeId: employee,
      organizationId: org,
      positionId: position.id,
      assignmentType: 'PRIMARY',
      startedAt: new Date('2020-01-01'),
    },
  });
  user = (await db.user.create({ data: { username: key(), password: 'unused', employeeId: employee } })).id;
  ctx = {
    userId: user,
    employeeId: employee,
    isSystemSuperAdmin: true,
    isSystemAdmin: false,
    evaluatedAt: new Date(),
    permissionCodes: PERMISSION_CATALOG.map((p) => p.code),
    grants: PERMISSION_CATALOG.map((p) => ({
      sourceType: 'ROLE',
      sourceId: 'fixture',
      permissionCode: p.code,
      resource: p.resource,
      scopeIds: ['ALL'],
      validUntil: null,
    })),
    fieldRules: [],
  };
  svc = new CollaborationService(db, ctx);
  const workspace = await svc.createWorkspace({ name: '工作区', organizationId: org }, key());
  base = (await svc.createBase(workspace.id, { name: '业务表格' }, key())).id;
});
test.after(async () => {
  await clearTestApplicationData(db);
  await db.$disconnect();
});
async function setup() {
  const customer = await db.customer.create({
    data: { customerNo: key(), name: '客户甲', phone: '13800000001', phoneHash: key(), createdBy: user },
  });
  const contract = await db.contract.create({
    data: {
      contractNo: key(),
      contractType: 'FORMAL',
      title: '委托',
      customerId: customer.id,
      amount: '1200',
      createdBy: user,
      branchId: org,
      status: 'EFFECTIVE',
    },
  });
  const row = await db.case.create({
    data: {
      caseNo: key(),
      title: '案件甲',
      caseType: '合同纠纷',
      customerId: customer.id,
      contractId: contract.id,
      createdBy: user,
      branchId: org,
      lawyerId: employee,
    },
  });
  const after = await svc.createTable(base, { name: key(), template: 'AFTER_SALES' }, key());
  const refund = await svc.createTable(base, { name: key(), template: 'CASE_REFUNDS' }, key());
  const a = await svc.describe(after.id),
    r = await svc.describe(refund.id);
  const vals = (detail: typeof a, input: Record<string, unknown>) =>
    Object.fromEntries(
      Object.entries(input).map(([k, v]) => [
        detail.fields.find((f) => (f.options as Record<string, unknown>).lifecycleKey === k)!.id,
        v,
      ]),
    );
  const create = async (detail: typeof a, input: Record<string, unknown>) => {
    const pending = detail.table.id === r.table.id ? await db.collabLifecycleLink.findFirst({
      where: { tableId: r.table.id, parentRecordId: String(input.upstreamId), status: 'AUTO_PENDING' }, include: { record: true },
    }) : null;
    return svc.saveRecord(
      detail.table.id,
      pending?.recordId,
      { schemaVersion: detail.table.schemaVersion, ...(pending ? { version: pending.record.version } : {}), values: vals(detail, input) },
      key(),
    );
  };
  return { customer, contract, row, a, r, vals, create };
}
test('an empty misconfigured after-sales table can become a refund table without replacing field IDs', async () => {
  const { a, row, create } = await setup();
  await svc.configureLifecycle(a.table.id, { kind: 'CASE_REFUNDS', schemaVersion: a.table.schemaVersion }, key());
  const changed = await svc.describe(a.table.id);
  assert.equal(changed.table.lifecycleKind, 'CASE_REFUNDS');
  for (const field of a.fields) assert.ok(changed.fields.some(f => f.id === field.id));
  assert.ok(changed.fields.some(f => (f.options as Record<string, unknown>).lifecycleKey === 'amount'));
  await assert.rejects(create(changed, { upstreamId: row.id, content: '不能直接选案件', amount: '1' }));
  assert.equal(await db.operationLog.count({ where: { targetId: a.table.id, action: 'WORKSHEET_LINK_CONFIGURE' } }), 1);
});

test('reconfiguration never clears existing lifecycle data', async () => {
  const { a, row, create } = await setup();
  await create(a, { upstreamId: row.id, content: '保留数据' });
  await assert.rejects(svc.configureLifecycle(a.table.id, { kind: 'CASE_REFUNDS', schemaVersion: a.table.schemaVersion }, key()), /LIFECYCLE_TABLE_NOT_EMPTY/);
  assert.equal((await svc.query(a.table.id, {})).total, 1);
});

test('linked worksheets query current upstream fields; edits, deletion and undo retain stable IDs', async () => {
  const { customer, contract, row, a, vals, create } = await setup();
  const saved = await create(a, { upstreamId: row.id, content: '未及时沟通' });
  const query = await svc.query(a.table.id, {});
  assert.equal(query.total, 1);
  const field = (k: string) =>
    a.fields.find((f) => (f.options as Record<string, unknown>).lifecycleKey === k)!;
  assert.equal(query.records[0].values[field('contractNo').id], contract.contractNo);
  assert.equal(query.records[0].values[field('customerName').id], customer.name);
  await db.case.update({ where: { id: row.id }, data: { title: '案件新名称' } });
  assert.equal((await svc.query(a.table.id, {})).records[0].values[field('caseTitle').id], '案件新名称');
  assert.equal(field('contractAmount').writable, false);
  await assert.rejects(
    svc.saveRecord(
      a.table.id,
      saved.id,
      { schemaVersion: 1, version: 1, values: vals(a, { contractAmount: '1' }) },
      key(),
    ),
    /COLLAB_READONLY_FIELD/,
  );
  const edited = await svc.saveRecord(
    a.table.id,
    saved.id,
    { schemaVersion: 1, version: 1, values: vals(a, { content: '已联系' }) },
    key(),
  );
  const undone = await svc.reverseRecordOperation(
    a.table.id,
    edited.operationId,
    { direction: 'undo' },
    key(),
  );
  const latest = await svc.record(a.table.id, saved.id);
  assert.equal(latest.record.values[field('content').id], '未及时沟通');
  await svc.deleteRecords(
    a.table.id,
    { schemaVersion: 1, records: [{ id: saved.id, version: latest.record.version }] },
    key(),
  );
  assert.equal((await svc.query(a.table.id, {})).total, 0);
  const trash = await svc.recordOperations(a.table.id, { trash: 'true' });
  assert.ok('rows' in trash);
  await svc.reverseRecordOperation(a.table.id, trash.rows[0].id, { direction: 'undo' }, key());
  assert.equal((await svc.query(a.table.id, {})).total, 1);
  assert.ok(undone);
});
test('refund todo follows after-sales status; duplicates and orphan deletion remain rejected', async () => {
  const { row, a, r, vals, create } = await setup();
  const after = await create(a, { upstreamId: row.id, content: '退款争议' });
  const pendingChoices = await svc.lifecycleChoices(r.table.id, {});
  assert.equal('sourceKind' in pendingChoices && pendingChoices.sourceKind, 'AFTER_SALES');
  const pending = pendingChoices.rows[0] as { id: string; disabled: boolean; disabledReason: string };
  assert.equal(pending.id, after.id);
  assert.equal(pending.disabled, true);
  assert.match(pending.disabledReason, /协商中/);
  assert.equal((await svc.query(r.table.id, {})).total, 0);
  await assert.rejects(
    create(r, { upstreamId: after.id, content: '退款', amount: '100' }),
    /LIFECYCLE_REFUND_STATE/,
  );
  const changed = await svc.saveRecord(
    a.table.id,
    after.id,
    { schemaVersion: 1, version: 1, values: vals(a, { status: 'REFUND_REQUIRED' }) },
    key(),
  );
  const ready = (await svc.lifecycleChoices(r.table.id, {})).rows[0] as { id: string; disabled: boolean; disabledReason?: string };
  assert.equal(ready.id, after.id);
  assert.equal(ready.disabled, false);
  assert.equal(ready.disabledReason, undefined);
  assert.equal((await svc.query(r.table.id, {})).total, 1, 'status changes create one pending todo');
  assert.equal(await db.refundRequest.count(), 0, 'no financial application before amount is entered');
  const refund = await create(r, { upstreamId: after.id, content: '协商失败退款', amount: '100' });
  const linkedRefund = await db.collabLifecycleLink.findUniqueOrThrow({where:{recordId:refund.id}});
  assert.equal(linkedRefund.parentRecordId, after.id);
  assert.equal(linkedRefund.caseId, row.id);
  assert.equal((await svc.query(r.table.id, {})).total, 1);
  assert.equal((await svc.lifecycleChoices(r.table.id, {})).rows[0].id, after.id);
  await assert.rejects(
    create(r, { upstreamId: after.id, content: '重复', amount: '100' }),
    /LIFECYCLE_DUPLICATE_CASE/,
  );
  await assert.rejects(
    svc.saveRecord(
      a.table.id,
      after.id,
      { schemaVersion: 1, version: changed.version, archived: true },
      key(),
    ),
    /LIFECYCLE_HAS_CHILDREN/,
  );
  await svc.reverseRecordOperation(a.table.id, changed.operationId, { direction: 'undo' }, key());
  assert.equal((await svc.query(r.table.id, {})).total, 0);
  assert.equal((await db.collabRecord.findUniqueOrThrow({where:{id:refund.id}})).archived,true);
  await svc.reverseRecordOperation(a.table.id, changed.operationId, { direction: 'redo' }, key());
  assert.equal((await svc.query(r.table.id, {})).total, 1);
  await assert.rejects(
    new CaseService(db, { actorUserId: user }, ctx).deleteCase(row.id, { version: 1 }),
    (e: unknown) => (e as { code: string }).code === 'CASE_IN_USE',
  );
  assert.ok(await db.collabRecord.findUnique({ where: { id: refund.id } }));
  const feeField = r.fields.find(f => f.options.lifecycleKey === 'feeTotalLookup')!;
  await svc.saveRecord(a.table.id, after.id, {schemaVersion:1,version:(await db.collabRecord.findUniqueOrThrow({where:{id:after.id}})).version,values:vals(a,{feeTotal:'3000'})}, key());
  assert.equal((await svc.record(r.table.id,refund.id)).record.values[feeField.id], '3000');

});
test('row scope, field permissions and current permissions are enforced on query, write and restore', async () => {
  const { row, a, create } = await setup();
  const saved = await create(a, { upstreamId: row.id, content: '私有售后' });
  const restricted = {
    ...ctx,
    isSystemSuperAdmin: false,
    grants: ctx.grants.filter((g) => !g.permissionCode.startsWith('case.')),
  };
  const reader = new CollaborationService(db, restricted);
  assert.equal((await reader.query(a.table.id, {})).total, 0);
  await assert.rejects(reader.record(a.table.id, saved.id), /COLLAB_NOT_FOUND/);
  await assert.rejects(
    reader.saveRecord(a.table.id, saved.id, { schemaVersion: 1, version: 1, archived: true }, key()),
    /LIFECYCLE_CASE_UNAVAILABLE/,
  );
  const deleted = await svc.saveRecord(
    a.table.id,
    saved.id,
    { schemaVersion: 1, version: 1, archived: true },
    key(),
  );
  await assert.rejects(
    reader.reverseRecordOperation(a.table.id, deleted.operationId, { direction: 'undo' }, key()),
    /LIFECYCLE_CASE_UNAVAILABLE/,
  );
  assert.equal((await db.collabRecord.findUniqueOrThrow({ where: { id: saved.id } })).archived, true);
});

test('refund choices explain visible status without exposing hidden, archived or out-of-scope after-sales', async () => {
  const { row, a, r, vals, create } = await setup();
  const after = await create(a, { upstreamId: row.id, content: '已解决的售后', status: 'RESOLVED' });
  const other = await db.user.create({data:{username:key(),password:'unused'}});
  const workspaceId = (await db.collabBase.findUniqueOrThrow({where:{id:base}})).workspaceId;
  const member = await db.collabMember.create({data:{workspaceId,principalId:other.id,role:'READER',rowScope:'ALL'}});
  const actor = {...ctx,userId:other.id,isSystemSuperAdmin:false};
  const reader = new CollaborationService(db,actor);
  const choice = (await reader.lifecycleChoices(r.table.id,{})).rows[0] as {id:string;disabled:boolean;disabledReason:string};
  assert.equal(choice.id,after.id);
  assert.equal(choice.disabled,true);
  assert.match(choice.disabledReason,/已解决/);
  await assert.rejects(reader.saveRecord(a.table.id,after.id,{schemaVersion:1,version:1,values:vals(a,{status:'REFUND_REQUIRED'})},key()),/COLLAB_FORBIDDEN/);
  const status = a.fields.find(f=>f.options.lifecycleKey==='status')!;
  await db.collabMember.update({where:{id:member.id},data:{hiddenFields:[status.id]}});
  assert.deepEqual((await reader.lifecycleChoices(r.table.id,{})).rows,[]);
  await db.collabMember.update({where:{id:member.id},data:{hiddenFields:[],rowScope:'SELF'}});
  assert.deepEqual((await reader.lifecycleChoices(r.table.id,{})).rows,[]);
  await db.collabMember.update({where:{id:member.id},data:{rowScope:'ALL'}});
  const noCaseScope = new CollaborationService(db,{...actor,grants:actor.grants.filter(g=>!g.permissionCode.startsWith('case.'))});
  assert.deepEqual((await noCaseScope.lifecycleChoices(r.table.id,{})).rows,[]);
  await svc.saveRecord(a.table.id,after.id,{schemaVersion:1,version:1,archived:true},key());
  assert.deepEqual((await svc.lifecycleChoices(r.table.id,{})).rows,[]);
});
test('empty custom tables can be linked without dropping columns; nonempty tables are protected', async () => {
  const empty = await svc.createTable(base, { name: key() }, key());
  const before = await svc.describe(empty.id);
  await svc.configureLifecycle(empty.id, { kind: 'AFTER_SALES', schemaVersion: 1 }, key());
  const after = await svc.describe(empty.id);
  assert.ok(after.fields.some((f) => f.id === before.fields[0].id));
  assert.equal(after.table.lifecycleKind, 'AFTER_SALES');
  const normal = await svc.createTable(base, { name: key() }, key());
  const detail = await svc.describe(normal.id);
  await svc.saveRecord(
    normal.id,
    undefined,
    { schemaVersion: 1, values: { [detail.fields[0].id]: '保留' } },
    key(),
  );
  await assert.rejects(
    svc.configureLifecycle(normal.id, { kind: 'AFTER_SALES', schemaVersion: 1 }, key()),
    /LIFECYCLE_TABLE_NOT_EMPTY/,
  );
});
test('contract source requires signed visible negotiation and consistent customer; case source requires effective contract', async () => {
  const { customer, contract, row } = await setup();
  const n = await db.negotiation.create({
    data: {
      negotiationNo: key(),
      customerId: customer.id,
      negotiatorEmployeeId: employee,
      createdBy: user,
      branchId: org,
    },
  });
  const service = new ContractService(db, { actorUserId: user }, ctx);
  const input = {
    contractType: 'FIRST_SIGN' as const,
    title: '关联签约',
    customerId: customer.id,
    sourceType: 'NEGOTIATION' as const,
    negotiationId: n.id,
    amount: '100',
  };
  await assert.rejects(service.createContract(input), /LIFECYCLE_NEGOTIATION_NOT_SIGNED/);
  await db.negotiation.update({ where: { id: n.id }, data: { status: 'SIGNED' } });
  const created = await service.createContract(input);
  assert.equal(created.negotiationId, n.id);
  const cases = new CaseService(db, { actorUserId: user }, ctx);
  await assert.rejects(
    cases.createCase({
      title: '未生效',
      intakeData: { contractSigning: '需要签署' },
      customerId: customer.id,
      contractId: created.id,
      caseType: '合同',
      lawyerId: employee,
      branchId: org,
    }),
    /LIFECYCLE_CONTRACT_NOT_EFFECTIVE/,
  );
  await assert.rejects(
    cases.createCase({
      title: '重复关联',
      intakeData: { contractSigning: '需要签署' },
      customerId: customer.id,
      contractId: contract.id,
      caseType: '合同',
      lawyerId: employee,
      branchId: org,
    }),
    /LIFECYCLE_CONTRACT_HAS_CASE/,
  );
  assert.ok(row);
});
test('concurrent insertion cannot create duplicate case links and a whole-table deletion cannot bypass history protection', async () => {
  const { row, a, create } = await setup();
  const results = await Promise.allSettled([
    create(a, { upstreamId: row.id, content: '问题一' }),
    create(a, { upstreamId: row.id, content: '问题二' }),
  ]);
  assert.equal(results.filter((r) => r.status === 'fulfilled').length, 1);
  assert.equal((await svc.query(a.table.id, {})).total, 1);
  await assert.rejects(
    svc.mutateTable(a.table.id, { version: 1, remove: true }, key()),
    /LIFECYCLE_TABLE_HAS_RECORDS/,
  );
});
test('signed negotiation and effective contract display synchronized fields in downstream worksheets', async () => {
  const { customer, contract, row } = await setup();
  const n = await db.negotiation.create({
    data: {
      negotiationNo: key(),
      customerId: customer.id,
      negotiatorEmployeeId: employee,
      createdBy: user,
      branchId: org,
      status: 'SIGNED',
      quotedAmount: '888',
    },
  });
  await db.contract.update({ where: { id: contract.id }, data: { negotiationId: n.id } });
  const ct = await svc.createTable(base, { name: key(), source: 'CONTRACTS' }, key());
  const ca = await svc.createTable(base, { name: key(), source: 'CASES' }, key());
  const fields = (await svc.describe(ct.id)).fields;
  const quoted = fields.find((f) => (f.options as Record<string, unknown>).businessKey === 'quotedAmount')!;
  assert.equal(quoted.writable, false);
  assert.equal((await svc.query(ct.id, {})).records[0].values[quoted.id], '888.00');
  const caseFields = (await svc.describe(ca.id)).fields;
  const amount = caseFields.find(
    (f) => (f.options as Record<string, unknown>).businessKey === 'intake.contractNumber',
  )!;
  assert.equal(
    (await svc.query(ca.id, {})).records.find((r) => r.id === row.id)!.values[amount.id],
    contract.contractNo,
  );
  const cs = new ContractService(db, { actorUserId: user }, ctx);
  await assert.rejects(
    cs.mutateDraft(contract.id, { version: 1, title: '修改已生效合同' }, false, db),
    (e) => (e as { code: string }).code === 'CONTRACT_GRID_STATE_INVALID',
  );
});
test('unlinked negotiation deletion is recoverable and linked signed negotiations remain protected', async () => {
  const { customer } = await setup();
  const n = await db.negotiation.create({
    data: {
      negotiationNo: key(),
      customerId: customer.id,
      negotiatorEmployeeId: employee,
      createdBy: user,
      branchId: org,
    },
  });
  const t = await svc.createTable(base, { name: key(), source: 'NEGOTIATIONS' }, key());
  const result = await svc.saveRecord(t.id, n.id, { schemaVersion: 1, version: 1, archived: true }, key());
  assert.ok((await db.negotiation.findUniqueOrThrow({ where: { id: n.id } })).deletedAt);
  await svc.reverseRecordOperation(t.id, result.operationId, { direction: 'undo' }, key());
  assert.equal((await db.negotiation.findUniqueOrThrow({ where: { id: n.id } })).deletedAt, null);
});
test('ordinary editor and reader roles share authorized cases while hidden fields stay out of selection previews', async () => {
  const { row, a, create, vals } = await setup();
  const saved = await create(a, { upstreamId: row.id, content: '管理员登记' });
  const other = await db.user.create({ data: { username: key(), password: 'unused' } });
  const workspaceId = (await db.collabBase.findUniqueOrThrow({ where: { id: base } })).workspaceId;
  const member = await db.collabMember.create({
    data: { workspaceId, principalId: other.id, role: 'READER', rowScope: 'ALL' },
  });
  const ordinary = new CollaborationService(db, {
    ...ctx,
    userId: other.id,
    employeeId: null,
    isSystemSuperAdmin: false,
  });
  assert.equal((await ordinary.query(a.table.id, {})).total, 1);
  await assert.rejects(
    ordinary.saveRecord(
      a.table.id,
      saved.id,
      { schemaVersion: 1, version: 1, values: vals(a, { content: '拒绝' }) },
      key(),
    ),
    /COLLAB_FORBIDDEN/,
  );
  const amount = a.fields.find(
    (f) => (f.options as Record<string, unknown>).lifecycleKey === 'contractAmount',
  )!;
  await db.collabMember.update({
    where: { id: member.id },
    data: { role: 'EDITOR', hiddenFields: [amount.id] },
  });
  const options = await ordinary.lifecycleChoices(a.table.id, {});
  const preview = (options.rows[0] as unknown as { preview: Record<string, unknown> }).preview;
  assert.equal(Object.hasOwn(preview, 'contractAmount'), false);
  assert.equal(preview.caseTitle, '案件甲');
  await ordinary.saveRecord(
    a.table.id,
    saved.id,
    { schemaVersion: 1, version: 1, values: vals(a, { content: '普通角色更新' }) },
    key(),
  );
  assert.equal(
    (await svc.record(a.table.id, saved.id)).record.values[Object.keys(vals(a, { content: '' }))[0]],
    '普通角色更新',
  );
});

test('contract-to-case lookup uses the canonical case scope and excludes deleted cases', async () => {
  const { row, contract } = await setup();
  const service = new CaseService(db, { actorUserId: user }, ctx);
  assert.deepEqual(
    (await service.listCases({ contractId: contract.id })).list.map((r) => r.id),
    [row.id],
  );
  assert.equal((await service.listCases({ contractId: key() })).total, 0);
  const otherUser = (await db.user.create({ data: { username: key(), password: 'unused' } })).id;
  const restricted: AuthorizationContext = {
    ...ctx,
    userId: otherUser,
    employeeId: null,
    isSystemSuperAdmin: false,
    permissionCodes: ['case.read'],
    grants: [
      {
        sourceType: 'ROLE',
        sourceId: 'restricted',
        permissionCode: 'case.read',
        resource: 'case',
        scopeIds: ['SELF'],
        validUntil: null,
      },
    ],
  };
  assert.equal(
    (await new CaseService(db, { actorUserId: otherUser }, restricted).listCases({ contractId: contract.id }))
      .total,
    0,
  );
  await db.case.update({ where: { id: row.id }, data: { deletedAt: new Date() } });
  assert.equal((await service.listCases({ contractId: contract.id })).total, 0);
});


test('standard fields synchronize case data and refund attachment lookup enforces parent field permissions', async()=>{
  const {a,r,row,contract,vals,create}=await setup();
  await db.case.update({where:{id:row.id},data:{intakeData:{contractNumber:'CUSTOM-001',signedDate:'2026-10-20T01:30:00.000Z',caseCategory:'民事',agencyProcedure:'["一审","二审"]',handlingLawyer:'张律师'}}});
  const caseOptions=await svc.lifecycleChoices(a.table.id,{keyword:contract.contractNo});
  assert.equal(caseOptions.rows[0].id,row.id);
  const aField=(k:string)=>a.fields.find(f=>(f.options as Record<string,unknown>).lifecycleKey===k)!;
  const rField=(k:string)=>r.fields.find(f=>(f.options as Record<string,unknown>).lifecycleKey===k)!;
  const file=await db.collabAttachment.create({data:{tableId:a.table.id,ownerId:user,name:'退款凭证.pdf',mimeType:'application/pdf',size:1,storageKey:key()}});
  const parent=await create(a,{upstreamId:row.id,content:'协商退费',status:'REFUND_REQUIRED',feeTotal:'12,000.00',refundReceipt:[file.id],closed:'否',handling1:'第一次沟通'});
  const refund=await create(r,{upstreamId:parent.id,content:'解除委托',amount:'100',recipientName:'王某',recipientBank:'招商',recipientAccount:'0012345'});
  let view=(await svc.record(r.table.id,refund.id)).record;
  assert.equal(view.values[rField('feeTotalLookup').id],'12,000.00');
  assert.equal(view.values[rField('refundReceiptLookup').id],null, 'an after-sales attachment is not proof of a financial refund');
  assert.equal(view.values[rField('handlingLawyer').id],'张律师');
  assert.deepEqual(view.values[rField('agencyProcedure').id],['一审','二审']);
  assert.equal(view.values[rField('customerPhone').id],'13800000001');
  assert.equal(view.values[rField('terminated').id],null);
  assert.equal((await svc.record(a.table.id,parent.id)).record.values[aField('terminated').id],null);
  assert.equal(aField('terminated').writable,false);
  assert.equal(rField('terminated').writable,false);
  await assert.rejects(svc.saveRecord(a.table.id,parent.id,{schemaVersion:1,version:1,values:vals(a,{terminated:'是'})},key()),/COLLAB_READONLY_FIELD/);
  await assert.rejects(svc.attachment(r.table.id,file.id),/COLLAB_FORBIDDEN/);
  await db.contract.update({where:{id:contract.id},data:{status:'TERMINATED'}});
  view=(await svc.record(r.table.id,refund.id)).record;
  assert.equal(view.values[rField('terminated').id],null);
  assert.equal((await svc.record(a.table.id,parent.id)).record.values[aField('terminated').id],null);
  assert.equal(rField('refundReceiptLookup').writable,false);
  await assert.rejects(svc.saveRecord(r.table.id,refund.id,{schemaVersion:1,version:refund.version,values:vals(r,{refundReceiptLookup:[]})},key()),/COLLAB_READONLY_FIELD/);
  const other=(await db.user.create({data:{username:key(),password:'unused'}})).id;
  const actor={...ctx,userId:other,isSystemSuperAdmin:false};
  const ordinary=new CollaborationService(db,actor);
  const workspaceId=(await db.collabBase.findUniqueOrThrow({where:{id:base}})).workspaceId;
  const member=await db.collabMember.create({data:{workspaceId,principalId:other,role:'READER',rowScope:'ALL',hiddenFields:[aField('refundReceipt').id,aField('feeTotal').id]}});
  const hidden=(await ordinary.record(r.table.id,refund.id)).record;
  assert.equal(hidden.values[rField('refundReceiptLookup').id],null);
  assert.equal(hidden.values[rField('feeTotalLookup').id],null);
  assert.equal(hidden.values[rField('customerPhone').id],'13800000001');
  await assert.rejects(ordinary.attachment(r.table.id,file.id),/COLLAB_FORBIDDEN/);
  await db.collabMember.update({where:{id:member.id},data:{hiddenFields:[]}});
  await assert.rejects(ordinary.attachment(r.table.id,file.id),/COLLAB_FORBIDDEN/);
  assert.equal((a.views[0].config as {visibleFields:string[]}).visibleFields.length,27);
  assert.equal((r.views[0].config as {visibleFields:string[]}).visibleFields.length,31);
});


test('field layout upgrade preserves records and IDs while applying exact defaults to existing tables',async()=>{
 const {a,r,row,create}=await setup();
 await db.user.update({where:{id:user},data:{username:'admin'}});
 const cases=await svc.createTable(base,{name:'案件管理表',source:'CASES'},key());
 const saved=await create(a,{upstreamId:row.id,content:'保留业务数据'});
 const missing=r.fields.find(f=>(f.options as Record<string,unknown>).lifecycleKey==='recipientBank')!;
 await db.collabField.delete({where:{id:missing.id}});
 const retired = await db.collabField.create({ data: { tableId: cases.id, name: '首次代理费', type: 'CURRENCY', options: { businessKey: 'intake.firstPayment', businessSource: 'CASES' } } });
 const originalView = await db.collabView.findFirstOrThrow({ where: { tableId: cases.id } });
 await db.collabView.update({ where: { id: originalView.id }, data: { config: { filter: { fieldId: retired.id, operator: 'eq', value: '10' }, sorts: [{ fieldId: retired.id, direction: 'asc' }], groupBy: [retired.id] } } });
 const oldFields=await db.collabField.findMany({where:{tableId:cases.id}});
 const first=oldFields.find(f=>(f.options as Record<string,unknown>).businessKey==='caseNo')!;
 await db.collabField.update({where:{id:first.id},data:{position:99}});
 await standardizeCaseWorksheets(db,true);
 await standardizeCaseWorksheets(db,true);
 assert.equal(await db.collabRecord.count({where:{id:saved.id}}),1);
 assert.equal(await db.collabField.count({where:{tableId:cases.id}}),oldFields.length);
 for(const f of oldFields)assert.ok(await db.collabField.findUnique({where:{id:f.id}}));
 assert.equal(await db.collabField.count({ where: { tableId: cases.id, archived: false } }), CASE_FIELD_ORDER.length);
 assert.equal((await db.collabField.findUniqueOrThrow({ where: { id: retired.id } })).archived, true);
 const updated=await svc.describe(cases.id);
 assert.equal(updated.fields.length, CASE_FIELD_ORDER.length);
 assert.equal((updated.views[0].config as { filter?: unknown }).filter, undefined);
 await assert.rejects(svc.saveRecord(cases.id,row.id,{schemaVersion:updated.table.schemaVersion,version:1,values:{[retired.id]:'20'}},key()), /COLLAB_FIELD_UNAVAILABLE/);
 const ids=(updated.views[0].config as {visibleFields:string[]}).visibleFields;
 const orderedFields = ids.map(id => updated.fields.find(f => f.id === id)!);
 assert.deepEqual(orderedFields.map(f => f.options.businessKey), CASE_FIELD_ORDER);
 assert.deepEqual(orderedFields.map(f => f.name), [
   '案件编号','是否需要签署合同','签约日期','合同编号','客户姓名','案件来源','地区','客户电话','对方当事人',
   '案件类型','案由','代理程序','代理费收款方式','固定代理费','案件基础代理费','风险代理金额','风险代理比例',
   '代理费付款特别约定','所属业务部门','主办律师','承办律师','合同附件','合同金额（同步）','累计确认到账',
   '累计已退费','累计净到账','收款明细','收款凭证（同步）','记录创建时间','最近修改时间','备注',
 ]);
 for(const t of [a,r])assert.equal(((await svc.describe(t.table.id)).views[0].config as {visibleFields:string[]}).visibleFields.length,t.table.lifecycleKind==='AFTER_SALES'?27:31);
 assert.ok((await svc.describe(r.table.id)).fields.some(f=>(f.options as Record<string,unknown>).lifecycleKey==='recipientBank'));
});


test('customer address upgrades existing worksheets and supports authorized edit and clear', async () => {
  const { customer } = await setup();
  await db.user.update({ where: { id: user }, data: { username: 'admin' } });
  const table = await svc.createTable(base, { name: '客户管理', source: 'CUSTOMERS' }, key());
  const field = (await svc.describe(table.id)).fields.find(f => f.options.businessKey === 'address')!;
  await db.collabField.delete({ where: { id: field.id } });
  await standardizeCaseWorksheets(db, true);
  const description = await svc.describe(table.id);
  const address = description.fields.find(f => f.options.businessKey === 'address')!;
  assert.ok(address.writable);
  const before = (await svc.record(table.id, customer.id)).record;
  const input = { schemaVersion: description.table.schemaVersion, version: before.version, values: { [address.id]: '重庆市永川区' } };
  const other = await db.user.create({ data: { username: key(), password: 'unused' } });
  const workspaceId = (await db.collabBase.findUniqueOrThrow({where:{id:base}})).workspaceId;
  const member = await db.collabMember.create({ data: { workspaceId, principalId: other.id, role: 'READER', rowScope: 'ALL' } });
  const ordinary = new CollaborationService(db, { ...ctx, userId: other.id, isSystemSuperAdmin: false });
  await assert.rejects(ordinary.saveRecord(table.id, customer.id, input, key()), /COLLAB_FORBIDDEN/);
  await db.collabMember.update({where:{id:member.id},data:{role:'EDITOR'}});
  const saved = await ordinary.saveRecord(table.id, customer.id, input, key());
  assert.equal((await db.customer.findUniqueOrThrow({where:{id:customer.id}})).address,'重庆市永川区');
  assert.equal((await svc.record(table.id,customer.id)).record.values[address.id],'重庆市永川区');
  await ordinary.saveRecord(table.id,customer.id,{...input,version:saved.version,values:{[address.id]:null}},key());
  assert.equal((await db.customer.findUniqueOrThrow({where:{id:customer.id}})).address,null);
});

test('linked cases fill authoritative intake; manual cases keep editable values', async () => {
  const { customer } = await setup();
  await db.customer.update({where:{id:customer.id},data:{address:'重庆市永川区'}});
  const upstream = await db.contract.create({data:{contractNo:key(),title:'新的已生效合同',contractType:'FIRST_SIGN',customerId:customer.id,status:'EFFECTIVE',signDate:new Date('2026-02-13T00:00:00Z'),createdBy:user,branchId:org}});
  const service = new CaseService(db,{actorUserId:user},ctx);
  const input = { title:'新案件',caseType:'合同纠纷',customerId:customer.id,lawyerId:employee,branchId:org };
  await seedCaseNumbering(db, [org]);
  const linked = await service.createCase({...input,contractId:upstream.id,intakeData:{contractSigning:'需要签署',signedDate:'2020-01-01T00:00:00.000Z',region:'伪造地区',customerPhone:'13811112222'}});
  assert.equal(linked.intakeData.region,'重庆市永川区');
  assert.equal(linked.intakeData.signedDate,'2026-02-13T00:00:00.000Z');
  assert.equal(linked.intakeData.customerPhone,customer.phone);
  const table=await svc.createTable(base,{name:'案件管理',source:'CASES'},key());
  const description=await svc.describe(table.id);
  assert.equal(description.fields.length, CASE_FIELD_ORDER.length);
  const field=(name:string)=>description.fields.find(f=>f.options.businessKey===name)!;
  const record=(await svc.record(table.id,linked.id)).record;
  for(const name of ['signedDate','region','customerPhone']) {
    assert.ok(record.readonlyFields?.includes(field('intake.'+name).id));
    await assert.rejects(svc.saveRecord(table.id,linked.id,{schemaVersion:1,version:linked.version,values:{[field('intake.'+name).id]:'篡改'}},key()),/COLLAB_READONLY_FIELD/);
  }
  await assert.rejects(service.updateCase(linked.id,{version:linked.version,intakeData:{region:'篡改'}}),/VALIDATION_FAILED/);
  const manual=await service.createCase({...input,intakeData:{contractSigning:'无需签署',region:'手工地区',signedDate:'2026-10-20T00:00:00.000Z',customerPhone:'13911112222'}});
  const manualRecord=(await svc.record(table.id,manual.id)).record;
  assert.deepEqual(manualRecord.readonlyFields,[]);
  assert.equal(manualRecord.values[field('intake.customerPhone').id],'13911112222');
  const saved=await svc.saveRecord(table.id,manual.id,{schemaVersion:1,version:manual.version,values:{[field('intake.customerPhone').id]:'13933334444',[field('intake.region').id]:'手工新地区'}},key());
  assert.equal((await service.getCase(manual.id)).intakeData.customerPhone,'13933334444');
  assert.equal((await db.customer.findUniqueOrThrow({where:{id:customer.id}})).phone,customer.phone);
  await svc.saveRecord(table.id,manual.id,{schemaVersion:1,version:saved.version,values:{[field('intake.region').id]:null}},key());
  assert.equal((await service.getCase(manual.id)).intakeData.region,undefined);
  const restricted = {...ctx,isSystemSuperAdmin:false};
  assert.equal((await new CaseService(db,{actorUserId:user},restricted).getCase(linked.id)).intakeData.customerPhone,'13800000001');
});

test('case handling lawyer can replace or clear an old name only with a current employee', async () => {
  const { row } = await setup();
  const table = await svc.createTable(base, { name: '案件', source: 'CASES' }, key());
  const detail = await svc.describe(table.id);
  const field = detail.fields.find(f => f.options.businessKey === 'intake.handlingLawyer')!;
  const remark = detail.fields.find(f => f.options.businessKey === 'intake.remark')!;
  assert.equal(field.type, 'USER');
  await db.case.update({ where: { id: row.id }, data: { intakeData: { handlingLawyer: '历史姓名' } } });
  const read = async () => (await svc.record(table.id, row.id)).record;
  const save = async (values: Record<string, string | null>) => svc.saveRecord(table.id, row.id, {
    schemaVersion: detail.table.schemaVersion, version: (await read()).version, values,
  }, key());
  await save({ [remark.id]: '其他修改' });
  assert.equal((await read()).values[field.id], '历史姓名');
  await assert.rejects(save({ [field.id]: '新手填姓名' }), /CASE_HANDLING_LAWYER_UNAVAILABLE/);
  await assert.rejects(save({ [field.id]: key() }), /CASE_HANDLING_LAWYER_UNAVAILABLE/);
  const assignee = await db.employee.create({ data: {
    employeeNo: key(), name: '同名测试律师', phone: '0', type: 'LAWYER', status: 'FORMAL', entryDate: new Date(),
  } });
  await assert.rejects(save({ [field.id]: assignee.id }), /CASE_HANDLING_LAWYER_UNAVAILABLE/);
  const position = await db.position.findFirstOrThrow({ where: { organizationId: org } });
  await db.employeeAssignment.create({ data: {
    employeeId: assignee.id, organizationId: org, positionId: position.id, assignmentType: 'PRIMARY', startedAt: new Date(),
  } });
  await save({ [field.id]: assignee.id });
  const linked = await read();
  assert.equal(linked.values[field.id], assignee.id);
  assert.equal(linked.displayValues?.[field.id], '同名测试律师');
  await db.employee.update({ where: { id: assignee.id }, data: { status: 'LEAVED' } });
  await save({ [remark.id]: '历史关联保留' });
  assert.equal((await read()).values[field.id], assignee.id);
  await save({ [field.id]: null });
  assert.equal((await read()).values[field.id], null);
  await assert.rejects(save({ [field.id]: assignee.id }), /CASE_HANDLING_LAWYER_UNAVAILABLE/);
});

test('case overview reuses the primary lawyer, retaining custom view order, old cases and the separate handling lawyer', async () => {
  const { row } = await setup();
  const table = await svc.createTable(base, { name: '案件管理表', source: 'CASES' }, key());
  const desc = await svc.describe(table.id);
  const primary = desc.fields.find(f => f.options.businessKey === 'lawyerId')!;
  const handler = desc.fields.find(f => f.options.businessKey === 'intake.handlingLawyer')!;
  const remark = desc.fields.find(f => f.options.businessKey === 'intake.remark')!;
  const view = desc.views.find(v => v.isDefault)!;
  const config = { visibleFields: [remark.id, handler.id], widths: { [remark.id]: 250 } };
  await db.collabField.update({ where: { id: primary.id }, data: { archived: true, position: 77 } });
  await db.collabView.update({ where: { id: view.id }, data: { config } });
  const personal = await db.collabView.create({ data: { tableId: table.id, ownerId: user, name: '个人视图', config } });
  const { readFileSync } = await import('node:fs');
  const migration = readFileSync('prisma/migrations/202611190003_case_primary_lawyer_column/migration.sql', 'utf8');
  await db.$executeRawUnsafe(migration);
  await db.$executeRawUnsafe(migration);
  const restored = await svc.describe(table.id);
  assert.equal(restored.fields.filter(f => f.options.businessKey === 'lawyerId').length, 1);
  assert.equal(restored.fields.find(f => f.id === primary.id)?.writable, false);
  assert.deepEqual((await db.collabView.findUniqueOrThrow({where:{id:view.id}})).config,
    { ...config, visibleFields: [remark.id, primary.id, handler.id] });
  assert.deepEqual((await db.collabView.findUniqueOrThrow({where:{id:personal.id}})).config, config);
  const cases = new CaseService(db, {actorUserId:user}, ctx);
  const read = async () => (await svc.record(table.id, row.id)).record;
  assert.equal((await read()).displayValues?.[primary.id], (await cases.getCase(row.id)).lawyerName);
  await db.case.update({where:{id:row.id}, data:{intakeData:{handlingLawyer:employee},lawyerId:null}});
  assert.equal((await read()).values[primary.id], null);
  const other = await db.employee.create({data:{employeeNo:key(),name:'另一位主办律师',phone:'0',type:'LAWYER',entryDate:new Date()}});
  await cases.updateCase(row.id, {version:row.version,lawyerId:other.id});
  const current = await read();
  assert.equal(current.values[primary.id], other.id);
  assert.equal(current.displayValues?.[primary.id], '另一位主办律师');
  assert.equal(current.values[handler.id], employee);
  const reader = await db.user.create({ data: { username: key(), password: 'unused' } });
  const { workspaceId } = await db.collabBase.findUniqueOrThrow({where:{id:base}});
  await db.collabMember.create({data:{workspaceId,principalId:reader.id,role:'READER',rowScope:'ALL',hiddenFields:[primary.id]}});
  const member = new CollaborationService(db, {...ctx,userId:reader.id,isSystemSuperAdmin:false});
  const restricted = (await member.record(table.id,row.id)).record;
  assert.equal(restricted.values[primary.id], undefined);
  assert.equal(restricted.displayValues?.[primary.id], undefined);
  assert.equal(restricted.values[handler.id], employee);
  // A worksheet created without this column must receive a usable definition too.
  await db.collabField.delete({where:{id:primary.id}});
  await db.collabView.update({where:{id:view.id},data:{config}});
  await db.$executeRawUnsafe(migration);
  const added = await db.collabField.findFirstOrThrow({where:{tableId:table.id,archived:false,options:{path:['businessKey'],equals:'lawyerId'}}});
  assert.equal(added.type, 'USER');
  assert.deepEqual((await db.collabView.findUniqueOrThrow({where:{id:view.id}})).config,
    { ...config, visibleFields: [remark.id, added.id, handler.id] });
});


test('automatic todos are idempotent, incomplete, permission-filtered and support deleting/restoring before filling amount', async () => {
  const { a, r, row, vals, create, contract, customer } = await setup();
  const after = await create(a, { upstreamId: row.id, status: 'REFUND_REQUIRED', content: '不应绕过售后字段授权复制的备注' });
  const todo = await db.collabLifecycleLink.findFirstOrThrow({ where: { parentRecordId: after.id }, include: { record: true } });
  const rf = (k: string) => r.fields.find(f => f.options.lifecycleKey === k)!.id;
  assert.equal(todo.status, 'AUTO_PENDING');
  assert.equal((todo.record.values as Record<string, unknown>)[rf('amount')], undefined);
  assert.equal((todo.record.values as Record<string, unknown>)[rf('content')], '售后转退费，待补充退款信息');
  assert.equal(await db.refundRequest.count(), 0);
  const projected = (await svc.record(r.table.id, todo.recordId)).record;
  assert.equal(projected.values[rf('contractNo')], contract.contractNo);
  assert.equal(projected.values[rf('customerName')], customer.name);
  assert.equal(projected.values[rf('refundStatus')], '待补充退款信息');
  const limited = new CollaborationService(db, { ...ctx, isSystemSuperAdmin: false,
    permissionCodes: ctx.permissionCodes.filter(p => !['customer.read', 'contract.read'].includes(p)),
    grants: ctx.grants.filter(p => !['customer.read', 'contract.read'].includes(p.permissionCode)) });
  const masked = (await limited.record(r.table.id, todo.recordId)).record;
  assert.equal(masked.values[rf('customerName')], null);
  assert.equal(masked.values[rf('customerPhone')], null);
  assert.equal(masked.values[rf('contractNo')], null);
  for (const amount of ['0', '-1', '1.001']) {
    await assert.rejects(svc.saveRecord(r.table.id, todo.recordId, { schemaVersion: 1, version: todo.record.version, values: vals(r, { amount }) }, key()), /LIFECYCLE_INVALID_AMOUNT|COLLAB_INVALID_VALUE|COLLAB_INVALID_CURRENCY/);
  }
  await svc.saveRecord(a.table.id, after.id, { schemaVersion: 1, version: after.version, values: vals(a, { status: 'REFUND_REQUIRED', content: '更新协商备注' }) }, key());
  assert.equal(await db.collabLifecycleLink.count({ where: { parentRecordId: after.id } }), 1);
  const partial = await svc.saveRecord(r.table.id, todo.recordId, { schemaVersion: 1, version: todo.record.version, values: vals(r, { recipientName: '收款人甲' }) }, key());
  assert.equal(await db.refundRequest.count(), 0);
  const removed = await svc.saveRecord(r.table.id, todo.recordId, { schemaVersion: 1, version: partial.version, archived: true }, key());
  await svc.reverseRecordOperation(r.table.id, removed.operationId, { direction: 'undo' }, key());
  assert.equal(await db.refundRequest.count(), 0);
  assert.equal((await svc.query(r.table.id, {})).total, 1);
});

test('withdraw and re-enter reuse the same todo and cancel pending finance without erasing user input', async () => {
  const { a, r, row, vals, create } = await setup();
  const after = await create(a, { upstreamId: row.id, status: 'REFUND_REQUIRED', content: '需要退款' });
  const refund = await create(r, { upstreamId: after.id, amount: '123.45', content: '经办人填写', recipientName: '甲', recipientAccount: '12345' });
  const original = await db.collabRecord.findUniqueOrThrow({ where: { id: refund.id } });
  let version = after.version;
  for (const status of ['OPEN', 'REFUND_REQUIRED', 'RESOLVED', 'REFUND_REQUIRED']) {
    const changed = await svc.saveRecord(a.table.id, after.id, { schemaVersion: 1, version, values: vals(a, { status }) }, key());
    version = changed.version;
    assert.equal((await svc.query(r.table.id, {})).total, status === 'REFUND_REQUIRED' ? 1 : 0);
    assert.equal((await db.collabRecord.findUniqueOrThrow({ where: { id: after.id } })).archived, false);
    assert.deepEqual((await db.collabRecord.findUniqueOrThrow({ where: { id: refund.id } })).values, original.values);
    assert.equal((await db.refundRequest.findUniqueOrThrow({ where: { sourceRecordId: refund.id } })).status, 'REJECTED');
  }
  assert.equal(await db.collabLifecycleLink.count({ where: { parentRecordId: after.id } }), 1);
  const latest = await db.collabRecord.findUniqueOrThrow({ where: { id: refund.id } });
  await svc.saveRecord(r.table.id, refund.id, { schemaVersion: 1, version: latest.version, values: vals(r, { content: '确认重新申请' }) }, key());
  assert.equal((await db.refundRequest.findUniqueOrThrow({ where: { sourceRecordId: refund.id } })).status, 'PENDING');
  assert.equal(await db.refundRequest.count(), 1);
});

test('approved finance atomically blocks status rollback and preserves the after-sales and refund records', async () => {
  const { a, r, row, vals, create } = await setup();
  const after = await create(a, { upstreamId: row.id, status: 'REFUND_REQUIRED', content: '需要退款' });
  const refund = await create(r, { upstreamId: after.id, amount: '50', content: '退款申请' });
  const request = await db.refundRequest.findUniqueOrThrow({ where: { sourceRecordId: refund.id } });
  await new RefundService(db, { actorUserId: user }, ctx).approveRefundRequest(request.id, {});
  await assert.rejects(svc.saveRecord(a.table.id, after.id, { schemaVersion: 1, version: after.version, values: vals(a, { status: 'RESOLVED' }) }, key()), /LIFECYCLE_FINANCE_LOCKED/);
  assert.equal((await db.collabLifecycleLink.findUniqueOrThrow({ where: { recordId: after.id } })).status, 'REFUND_REQUIRED');
  assert.equal((await db.collabRecord.findUniqueOrThrow({ where: { id: after.id } })).version, after.version);
  assert.equal((await db.collabRecord.findUniqueOrThrow({ where: { id: refund.id } })).archived, false);
});

test('missing or ambiguous refund destination rolls back source save rather than silently dropping or duplicating todos', async () => {
  const { a, r, row, vals, create } = await setup();
  const after = await create(a, { upstreamId: row.id, content: '协商中' });
  const transition = () => svc.saveRecord(a.table.id, after.id, { schemaVersion: 1, version: after.version, values: vals(a, { status: 'REFUND_REQUIRED' }) }, key());
  await db.collabTable.update({ where: { id: r.table.id }, data: { archived: true } });
  await assert.rejects(transition(), /LIFECYCLE_REFUND_TARGET_UNAVAILABLE/);
  await db.collabTable.update({ where: { id: r.table.id }, data: { archived: false } });
  await svc.createTable(base, { name: '第二个退费目标', template: 'CASE_REFUNDS' }, key());
  await assert.rejects(transition(), /LIFECYCLE_REFUND_TARGET_UNAVAILABLE/);
  assert.equal((await db.collabLifecycleLink.findUniqueOrThrow({ where: { recordId: after.id } })).status, 'OPEN');
  assert.equal(await db.collabLifecycleLink.count({ where: { parentRecordId: after.id } }), 0);
});

test('concurrent source saves produce one todo and reject stale versions; no refund creation permission is delegated', async () => {
  const { a, r, row, vals, create } = await setup();
  const after = await create(a, { upstreamId: row.id, content: '协商中' });
  const ordinary = { ...ctx, isSystemSuperAdmin: false,
    permissionCodes: ctx.permissionCodes.filter(p => !p.startsWith('refund.')),
    grants: ctx.grants.filter(p => !p.permissionCode.startsWith('refund.')) };
  const writer = new CollaborationService(db, ordinary);
  const results = await Promise.allSettled([1, 2].map(() => writer.saveRecord(a.table.id, after.id, { schemaVersion: 1, version: after.version, values: vals(a, { status: 'REFUND_REQUIRED' }) }, key())));
  assert.equal(results.filter(r => r.status === 'fulfilled').length, 1);
  assert.equal(await db.collabLifecycleLink.count({ where: { parentRecordId: after.id } }), 1);
  const todo = await db.collabLifecycleLink.findFirstOrThrow({ where: { parentRecordId: after.id }, include: { record: true } });
  await assert.rejects(writer.saveRecord(r.table.id, todo.recordId, { schemaVersion: 1, version: todo.record.version, values: vals(r, { amount: '10' }) }, key()), /COLLAB_FORBIDDEN/);
  assert.equal(await db.refundRequest.count(), 0);
});


test('cancel unfinished refund todo keeps history and never creates a financial refund', async () => {
  const { a, r, row, vals, create } = await setup();
  const after = await create(a, { upstreamId: row.id, status: 'REFUND_REQUIRED', content: '合成退款诉求' });
  const todo = await db.collabLifecycleLink.findFirstOrThrow({where:{parentRecordId:after.id},include:{record:true}});
  const cancelled = await svc.saveRecord(r.table.id,todo.recordId,{schemaVersion:1,version:todo.record.version,values:vals(r,{status:'CANCELLED'})},key());
  assert.equal((await db.collabLifecycleLink.findUniqueOrThrow({where:{recordId:todo.recordId}})).status,'CANCELLED');
  assert.equal(await db.refundRequest.count(),0);
  await svc.saveRecord(r.table.id,todo.recordId,{schemaVersion:1,version:cancelled.version,values:vals(r,{content:'保留取消说明'})},key());
  assert.equal(await db.refundRequest.count(),0);
  assert.ok(await db.collabRecord.findUnique({where:{id:todo.recordId}}));
});

test('cancel a populated unapproved refund preserves the request and original amount', async () => {
  const { a, r, row, vals, create } = await setup();
  const after=await create(a,{upstreamId:row.id,status:'REFUND_REQUIRED',content:'合成诉求'});
  const refund=await create(r,{upstreamId:after.id,amount:'123.45',content:'合成退费申请'});
  const original=await db.refundRequest.findUniqueOrThrow({where:{sourceRecordId:refund.id}});
  await svc.saveRecord(r.table.id,refund.id,{schemaVersion:1,version:refund.version,values:vals(r,{status:'CANCELLED'})},key());
  const current=await db.refundRequest.findUniqueOrThrow({where:{sourceRecordId:refund.id}});
  assert.equal(current.id,original.id);assert.equal(current.amount.toFixed(2),'123.45');assert.equal(current.status,'REJECTED');assert.equal(current.approvalComment,'SOURCE_CANCELLED');assert.equal(current.executedAt,null);
  const refundStatus=r.fields.find(f=>f.options.lifecycleKey==='refundStatus')!.id;
  assert.equal((await svc.record(r.table.id,refund.id)).record.values[refundStatus],'已取消');
  assert.equal(await db.operationLog.count({where:{targetId:current.id,action:'REFUND_APPLICATION_WITHDRAWN'}}),1);
});
