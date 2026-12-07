import { ReceivableService } from '../../app/application/contract/receivable-service';
import { RegistrationRecallService, registrationRecallInfo } from '../../app/application/case/registration-recall';
import { CaseFinanceService } from '../../app/application/finance/case-finance-service';
import { assertFinanceContractEligible } from '../../app/application/contract/finance-contract-eligibility';
import { assertNoSealFileDeletion } from '../../app/application/case/seal-file-protection';
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import { CaseSealService } from '../../app/application/case/seal-service';
import { randomUUID as key } from 'node:crypto';
import { createTestPrisma, clearTestApplicationData } from '../helpers/test-database';
import { PERMISSION_CATALOG } from '../../app/domain/authorization/permission-catalog';
import { AuthorizationContextLoader } from '../../app/application/authorization/authorization-context-loader';
import { CollaborationService } from '../../app/application/collaboration/collaboration-service';
import { CaseRegistrationService } from '../../app/application/case/registration-service';
import { CaseService } from '../../app/application/case/case-service';
import { WorkflowService } from '../../app/application/workflow/workflow-service';

test('lawyer registration freezes submitted content; designated manager rejects, applicant resubmits and withdraws; no self or cross-account approval', async () => {
  const db = createTestPrisma();
  try {
    await clearTestApplicationData(db);
    async function person(name: string, roleCode: string, permissions: string[]) {
      const employee = await db.employee.create({ data: { employeeNo: name, name, phone: '0', type: 'LAWYER', entryDate: new Date() } });
      const user = await db.user.create({ data: { username: name, password: 'unused', employeeId: employee.id } });
      const role = await db.role.create({ data: { name, code: roleCode, type: ['SYSTEM_ADMIN', 'SYSTEM_SUPER_ADMIN'].includes(roleCode) ? 'SYSTEM' : 'BUSINESS', permissions: { create: PERMISSION_CATALOG.filter(p => permissions.includes(p.code)).map(p => ({ permissionId: p.id })) } } });
      const scope = await db.dataScope.create({ data: { name: name + '本人', scopeType: ['MANAGER','SEAL_ADMIN','SEAL_OTHER'].includes(roleCode) ? 'ALL' : 'SELF' } });
      await db.roleDataScope.create({ data: { roleId: role.id, resource: 'case', dataScopeId: scope.id } });
      await db.userRole.create({ data: { userId: user.id, roleId: role.id, validFrom: new Date(0) } });
      return await new AuthorizationContextLoader(db).load(user.id);
    }
    const permissions = ['case.read', 'case.create', 'case.update', 'case.delete', 'case.close', 'customer.read', 'approval.read', 'approval.apply', 'approval.process'];
    const admin = await person('admin', 'SYSTEM_SUPER_ADMIN', permissions);
    const systemAdmin = await person('system_admin', 'SYSTEM_ADMIN', ['case.seal.manage']);
    const lawyer = await person('chengyelj', 'LAWYER', permissions);
    const other = await person('chengyelzh', 'OTHER_LAWYER', permissions);
    const manager = await person('chengyelmj', 'MANAGER', permissions);
    const sealer = await person('seal_test', 'SEAL_ADMIN', ['case.seal.manage', 'case.read']);
    const otherSealer = await person('seal_other', 'SEAL_OTHER', ['case.seal.manage', 'case.read']);
    const sealInput = { contractRequired:true, numberCode: 'MS', sealReviewerId: sealer.userId };
    await db.caseSource.create({ data: { name: '门市' } });
    const orgId = key();
    await db.organization.create({ data: { id: orgId, code: orgId, name: '隔离审批测试', type: 'FIRM', path: '/' + orgId } });
    const owner = new CollaborationService(db, admin);
    const workspace = await owner.createWorkspace({ name: '案件', organizationId: orgId }, key());
    const base = await owner.createBase(workspace.id, { name: '案件' }, key());
    const table = await owner.createTable(base.id, { name: '案件登记', source: 'CASES' }, key());
    const printField = await db.collabField.create({ data: { tableId: table.id, name: '合同附件（打印）', type: 'FILE' } });
    const extraField = await db.collabField.create({ data: { tableId: table.id, name: '测试补充信息', type: 'TEXT' } });
    for (const actor of [lawyer, other, manager, sealer, otherSealer]) await db.collabMember.create({ data: { workspaceId: workspace.id, principalId: actor.userId, role: 'EDITOR', rowScope: [manager.userId,sealer.userId,otherSealer.userId].includes(actor.userId) ? 'ALL' : 'SELF' } });
    const customer = await db.customer.create({ data: { customerNo: key(), name: '合成客户', phone: '0', phoneHash: key(), createdBy: lawyer.userId } });
    const row = await db.case.create({ data: { caseNo: key(), title: '合成登记案件', caseType: '合同纠纷', branchId: orgId, customerId: customer.id, createdBy: lawyer.userId, registrationRequired: true, intakeData:{fixedAgencyFee:'45000.00',region:'已审核地区',signedDate:'2026-11-01',caseSource:'门市',feeCollectionMethod:'半风险代理',riskAgencyRatio:'10.00',paymentTerms:'按实际收到赔偿款的 10% 支付'} } });
    const service = new CaseRegistrationService(db, lawyer);
    const editor = new CollaborationService(db, lawyer);
    const business = new CaseService(db, { actorUserId: lawyer.userId }, lawyer);
    const wf = new WorkflowService(db, lawyer), review = new WorkflowService(db, manager);
    const info = await service.detail(table.id, row.id);
    assert.equal(info.canSubmit, true);
    assert.deepEqual(info.reviewers.map(u => u.id), [manager.userId]);
    assert.deepEqual(info.sealReviewers.map(u => u.id), [otherSealer.userId, sealer.userId]);
    for (const account of [admin, systemAdmin]) {
      await assert.rejects(service.submit(table.id, row.id, {
        ...sealInput, sealReviewerId: account.userId, version: info.version, reviewerId: manager.userId,
      }), /请选择有效的印章管理员/);
    }
    await assert.rejects(new CaseRegistrationService(db, other).submit(table.id, row.id, { ...sealInput, version: info.version, reviewerId: manager.userId }));
    await assert.rejects(service.submit(table.id, row.id, { ...sealInput, version: info.version, reviewerId: lawyer.userId }));
    await assert.rejects(business.transitionCase(row.id, { version: row.version, status: 'ACCEPTED' }), /登记/);
    await assert.rejects(business.closeCase(row.id, {}), /登记/);
    const first = await service.submit(table.id, row.id, { ...sealInput, version: info.version, reviewerId: manager.userId });
    assert.match(JSON.stringify((await db.workflowInstance.findUniqueOrThrow({where:{id:first.workflowInstanceId}})).content), /合成客户/);
    assert.equal((await editor.record(table.id, row.id)).record.writable, false);
    await assert.rejects(service.submit(table.id, row.id, { ...sealInput, version: info.version, reviewerId: manager.userId }));
    const schema = await editor.describe(table.id);
    const titleField = extraField;
    await assert.rejects(editor.saveRecord(table.id, row.id, { schemaVersion: schema.table.schemaVersion, version: info.version, values: { [titleField.id]: '非法变更' } }, key()));
    const instance = await review.detail(first.workflowInstanceId);
    assert.deepEqual(instance.registrationPrintFiles, { tableId: table.id, ids: [] });
    assert.equal(instance.content.party, '合成客户');
    assert.equal(instance.content.cause,'合同纠纷');
    assert.ok(!('registration' in instance.content));
    const agencyIndex = instance.snapshot.fields.findIndex(field => field.key === 'agency');
    assert.deepEqual(instance.snapshot.fields.slice(agencyIndex + 1, agencyIndex + 3).map(field => field.label),
      ['风险代理约定比例', '风险代理费收费约定']);
    assert.equal(instance.content.riskAgencyRatio, '10%');
    assert.equal(instance.content.riskAgencyTerms, '按实际收到赔偿款的 10% 支付');
    assert.ok(!instance.editable.includes('riskAgencyTerms'));
    await assert.rejects(wf.act(instance.id, { action: 'APPROVE', version: instance.version }, key()));
    await assert.rejects(new WorkflowService(db, other).detail(instance.id));
    await assert.rejects(new WorkflowService(db, admin).act(instance.id, { action: 'APPROVE', version: instance.version }, key()));
    await review.act(instance.id, { action: 'REJECT', version: instance.version, remark: '补充登记内容' }, key());
    assert.equal((await db.caseRegistration.findFirstOrThrow()).status, 'REJECTED');
    assert.equal((await db.case.findUniqueOrThrow({ where: { id: row.id } })).status, 'PENDING');
    assert.equal(await db.caseContractNumber.count(), 0);
    assert.equal((await editor.record(table.id, row.id)).record.writable, true);
    const second = await service.submit(table.id, row.id, { ...sealInput, version: info.version, reviewerId: manager.userId });
    await wf.act(second.workflowInstanceId, { action: 'WITHDRAW', version: (await wf.detail(second.workflowInstanceId)).version }, key());
    assert.equal((await editor.record(table.id, row.id)).record.writable, true);
    const third = await service.submit(table.id, row.id, { ...sealInput, version: info.version, reviewerId: manager.userId });
    // Removing the reviewer role revokes pending decision access immediately.
    await db.userRole.updateMany({ where: { userId: manager.userId }, data: { revokedAt: new Date(), revokedByUserId: admin.userId, revokeReason: '隔离测试撤销案件管理员审批资格' } });
    await assert.rejects(review.act(third.workflowInstanceId, { action: 'APPROVE', version: (await wf.detail(third.workflowInstanceId)).version }, key()));
    await db.userRole.updateMany({ where: { userId: manager.userId }, data: { revokedAt: null, revokedByUserId: null, revokeReason: null } });
    const pending = await review.detail(third.workflowInstanceId);
    // A change from another writer must not be accepted using a stale approval snapshot.
    const printIds = [key(), key()];
    await db.collabAttachment.createMany({ data: printIds.map((id, i) => ({
      id, tableId: table.id, ownerId: lawyer.userId, name: '打印原件' + i + '.pdf', mimeType: 'application/pdf', size: 100, storageKey: id,
    })) });
    await db.collabExtension.create({ data: { tableId: table.id, recordId: row.id, values: { [printField.id]: printIds, [extraField.id]: '并发补充' }, version: 1, updatedBy: admin.userId } });
    assert.deepEqual((await review.detail(pending.id)).registrationPrintFiles, { tableId: table.id, ids: printIds });
    const reviewerTable = new CollaborationService(db, manager);
    assert.equal((await reviewerTable.attachment(table.id, printIds[1])).name, '打印原件1.pdf');
    await assert.rejects(review.act(pending.id, { action: 'APPROVE', version: pending.version }, key()), /已变化/);
    assert.equal((await db.case.findUniqueOrThrow({ where: { id: row.id } })).status, 'PENDING');
    assert.equal(await db.caseContractNumber.count(), 0);
    assert.equal((await db.caseRegistration.findUniqueOrThrow({ where: { workflowInstanceId: pending.id } })).status, 'PENDING');
    await review.act(pending.id, { action: 'REJECT', version: pending.version, remark: '退回核对修改' }, key());
    const current = await editor.record(table.id, row.id);
    await assert.rejects(service.submit(table.id, row.id, { ...sealInput, version: info.version, reviewerId: manager.userId }), /已被修改/);
    const edited = await editor.saveRecord(table.id, row.id, { schemaVersion: schema.table.schemaVersion, version: current.record.version, values: { [extraField.id]: '已核对补充' } }, key());
    const fourth = await service.submit(table.id, row.id, { ...sealInput, version: edited.version, reviewerId: manager.userId });
    const finalReview = await review.detail(fourth.workflowInstanceId);
    const decisionKey = key();
    const approvalInput = { action: 'APPROVE', version: finalReview.version, confirmedContractAmount: '45000.0' };
    assert.deepEqual(finalReview.registrationAmountReview, { amount: '45000.00', canEdit: true });
    assert.equal((await wf.detail(finalReview.id)).registrationAmountReview?.canEdit, false);
    await assert.rejects(review.act(finalReview.id, { action: 'APPROVE', version: finalReview.version }, key()), /请输入确认合同金额/);
    await assert.rejects(review.act(finalReview.id, { ...approvalInput, confirmedContractAmount: '44999.99' }, key()), /金额不一致/);
    assert.equal((await review.detail(finalReview.id)).status, 'PENDING');
    assert.equal(await db.caseSealRequest.count(), 0);
    assert.equal(await db.caseFinanceTask.count(), 0);
    const approved = await review.act(finalReview.id, approvalInput, decisionKey);
    assert.equal(approved.confirmedContractAmount, '45000.00');
    assert.equal(approved.contractReview?.canConfirm, false);
    // Simulate an already-approved application created before risk fields existed.
    const storedWorkflow = await db.workflowInstance.findUniqueOrThrow({ where: { id: approved.id } });
    const previousContent = storedWorkflow.content as Record<string, string>;
    const { riskAgencyRatio: _ratio, riskAgencyTerms: _terms, ...legacyContent } = previousContent;
    const storedSnapshot = storedWorkflow.snapshot as { fields: { key: string }[] };
    await db.workflowInstance.update({ where: { id: approved.id }, data: {
      content: legacyContent,
      snapshot: { ...storedSnapshot, fields: storedSnapshot.fields.filter(field => !['riskAgencyRatio', 'riskAgencyTerms'].includes(field.key)) },
    } });
    const legacy = await review.detail(approved.id);
    assert.equal(legacy.content.riskAgencyRatio, '10%');
    assert.equal(legacy.content.riskAgencyTerms, '按实际收到赔偿款的 10% 支付');
    await db.workflowInstance.update({ where: { id: approved.id }, data: {
      content: previousContent, snapshot: storedSnapshot,
    } });
    const confirmService=new CaseRegistrationService(db,manager);
    const finalText={fileName:'审定合同.txt',fileType:'text/plain',category:'合同附件',base64:Buffer.from('测试合同文本').toString('base64')};
    const confirmInput={amount:'45000',fileIds:[],attachments:[finalText]};
    await assert.rejects(service.confirmContract(finalReview.id,confirmInput));
    await assert.rejects(confirmService.confirmContract(finalReview.id,confirmInput));
    const accepted = await db.case.findUniqueOrThrow({ where: { id: row.id } });
    assert.equal(accepted.status, 'ACCEPTED');
    assert.equal(accepted.version, row.version + 1);
    assert.equal(accepted.updatedBy, manager.userId);
    assert.equal((await business.getCase(row.id)).intakeData.region,'已审核地区');
    const approvedGrid=await editor.record(table.id,row.id);
    assert.equal(approvedGrid.record.values[schema.fields.find(f=>f.options.businessKey==='intake.region')!.id],'已审核地区');
    assert.equal((await db.caseRegistration.findUniqueOrThrow({ where: { workflowInstanceId: finalReview.id } })).status, 'APPROVED');
    await review.act(finalReview.id, approvalInput, decisionKey);
    assert.equal((await db.case.findUniqueOrThrow({ where: { id: row.id } })).version, accepted.version);
    assert.equal(await db.operationLog.count({ where: { targetId: row.id, action: 'CASE_STATUS' } }), 1);
    assert.equal((await service.detail(table.id, row.id)).canSubmit, false);
    assert.equal(await db.approvalInstance.count(), 0);
    assert.equal(await db.caseContractNumber.count(), 1);
    const contract = await db.contract.findUniqueOrThrow({ where: { id: accepted.contractId! } });
    assert.equal(JSON.parse(contract.terms!).caseSource, '门市');
    assert.equal(contract.amount.toFixed(2), '45000.00', 'explicit registered fee must not be shadowed by Case.fee default zero');
    const year = new Intl.DateTimeFormat('en', {timeZone:'Asia/Shanghai',year:'numeric'}).format(new Date());
    assert.equal(contract.contractNo, `渝承民字（${year}）MS${year.slice(-2)}0001`);
    assert.equal(await db.contractReadGrant.count({where:{userId:lawyer.userId,contractId:contract.id}}),1);
    const task = await db.caseSealRequest.findUniqueOrThrow({where:{caseId:row.id}});
    assert.equal(await db.caseSealRequest.count(),1);
    assert.equal(await db.caseFinanceTask.count({ where: { caseId: row.id } }), 1);
    assert.equal(await db.payment.count(), 0);
    assert.equal((task.snapshot as {intake:{caseSource:string}}).intake.caseSource,'门市');
    assert.equal((await editor.record(table.id,row.id)).record.writable,false);
    const seal = new CaseSealService(db,sealer);
    assert.deepEqual((await seal.detail(task.id)).snapshot.files.map(file => file.id).sort(), [...printIds].sort());
    const printFolder = path.resolve('var/storage/collaboration');
    await fs.mkdir(printFolder, { recursive: true });
    const printPath = path.join(printFolder, printIds[0]);
    await fs.writeFile(printPath, '合成打印原件');
    try {
      assert.equal(Buffer.from((await seal.file(task.id, printIds[0])).base64, 'base64').toString(), '合成打印原件');
      await assert.rejects(new CaseSealService(db, otherSealer).file(task.id, printIds[0]));
      await assert.rejects(seal.file(task.id, key()), /文件不属于/);
    } finally {
      await fs.rm(printPath);
    }
    await assert.rejects(new CaseSealService(db,lawyer).detail(task.id));
    await assert.rejects(new CaseSealService(db,otherSealer).detail(task.id));
    assert.equal((await new CaseSealService(db,otherSealer).list({})).total,0);
    // Case scope and seal-review permission permit the name, not customer-directory data.
    const nameId = schema.fields.find(f => f.options.businessKey === 'customerName')!.id;
    const phoneId = schema.fields.find(f => f.options.businessKey === 'intake.customerPhone')!.id;
    const sealGrid = new CollaborationService(db, sealer);
    assert.equal(sealer.permissionCodes.includes('customer.read'), false);
    assert.equal((await sealGrid.record(table.id, row.id)).record.values[nameId], '合成客户');
    assert.equal((await sealGrid.query(table.id, {})).records.find(r => r.id === row.id)!.values[nameId], '合成客户');
    assert.equal((await sealGrid.record(table.id, row.id)).record.values[phoneId] ?? null, null);
    assert.equal((await new CollaborationService(db, otherSealer).record(table.id, row.id)).record.values[nameId], '合成客户');
    const noSeal = { ...sealer, permissionCodes: sealer.permissionCodes.filter(p => p !== 'case.seal.manage'), grants: sealer.grants.filter(g => g.permissionCode !== 'case.seal.manage') };
    assert.equal((await new CollaborationService(db, noSeal).record(table.id, row.id)).record.values[nameId], null);
    const outsideId = key();
    await db.organization.create({ data: { id: outsideId, code: outsideId, name: '范围外测试律所', type: 'FIRM', path: '/' + outsideId } });
    const outsideCase = await db.case.create({ data: { caseNo: key(), title: '范围外案件', caseType: '合同纠纷', branchId: outsideId, customerId: customer.id, createdBy: lawyer.userId } });
    assert.equal((await sealGrid.query(table.id, {})).records.some(r => r.id === outsideCase.id), false);
    await assert.rejects(sealGrid.record(table.id, outsideCase.id));
    await assert.rejects(seal.changeAttachments(task.id, { version: task.version, removeIds: [], attachments: [], reason: '测试' }));
    await assert.rejects(seal.stamp(task.id,{version:task.version,attachments:[]}),/上传盖章合同/);
    await assert.rejects(seal.correctNumber(task.id,{version:task.version,number:'invalid',reason:'测试'}));
    const corrected = `渝承民字（${year}）MS${year.slice(-2)}0002`;
    await seal.correctNumber(task.id,{version:task.version,number:corrected,reason:'隔离测试编号更正'});
    assert.equal((await db.case.findUniqueOrThrow({where:{id:row.id}})).intakeData &&
      ((await db.case.findUniqueOrThrow({where:{id:row.id}})).intakeData as {contractNumber:string}).contractNumber,corrected);
    assert.equal(await db.caseContractNumber.count(),2);
    const version = (await seal.detail(task.id)).version;
    await assert.rejects(seal.stamp(task.id,{version:task.version,attachments:[{fileName:'盖章.txt',fileType:'text/plain',category:'合同附件',base64:Buffer.from('合成合同').toString('base64')}]}),/已变化/);
    await db.userRole.updateMany({where:{userId:sealer.userId},data:{revokedAt:new Date(),revokedByUserId:admin.userId,revokeReason:'隔离测试撤销印章管理员权限'}});
    await assert.rejects(seal.detail(task.id));
    await db.userRole.updateMany({where:{userId:sealer.userId},data:{revokedAt:null,revokedByUserId:null,revokeReason:null}});
    const sealedFile = { fileName: '盖章.txt', fileType: 'text/plain', category: '合同附件', base64: Buffer.from('合成盖章合同').toString('base64') };
    const forbiddenPayload={version,attachments:[sealedFile],signedAmount:'44000'};
    await assert.rejects(seal.stamp(task.id,forbiddenPayload));
    await seal.stamp(task.id,{version,attachments:[sealedFile]});
    const stamped=await seal.detail(task.id);
    assert.doesNotMatch(JSON.stringify(stamped),/45000|approvedAmount|signedAmount|fixedAgencyFee|contractAmount/);
    assert.equal(stamped.status,'STAMPED');
    assert.equal(stamped.stampedFiles.length,1);
    assert.equal(Buffer.from((await seal.file(task.id,stamped.stampedFiles[0].id)).base64,'base64').toString(),'合成盖章合同');
    assert.equal((await db.contract.findUniqueOrThrow({where:{id:contract.id}})).status,'SIGNED');
    await assert.rejects(seal.correctNumber(task.id,{version:stamped.version,number:contract.contractNo,reason:'不能盖章后改号'}));
    const originalId = stamped.stampedFiles[0].id;
    const remove = { version: stamped.version, removeIds: [originalId], attachments: [], reason: '误传附件' };
    await assert.rejects(new CaseSealService(db, otherSealer).changeAttachments(task.id, remove));
    await assert.rejects(new CaseSealService(db, lawyer).changeAttachments(task.id, remove));
    await assert.rejects(seal.changeAttachments(task.id, { ...remove, removeIds: [key()] }));
    await assert.rejects(seal.changeAttachments(task.id, { ...remove, reason: ' ' }));
    await assert.rejects(db.$transaction(tx => assertNoSealFileDeletion(tx, row.id, [originalId])), /保留历史/);
    const beforeContract = await db.contract.findUniqueOrThrow({ where: { id: contract.id } });
    await seal.changeAttachments(task.id, remove);
    await assert.rejects(seal.changeAttachments(task.id, remove), /已变化/);
    const removedDetail = await seal.forCase(row.id);
    assert.equal(removedDetail.stampedFiles.length, 0);
    assert.equal(removedDetail.retiredFiles[0].id, originalId);
    assert.ok((await db.caseFile.findUniqueOrThrow({ where: { id: originalId } })).retiredAt);
    assert.equal(Buffer.from((await seal.file(task.id, originalId)).base64, 'base64').toString(), '合成盖章合同');
    await assert.rejects(db.$transaction(tx => assertNoSealFileDeletion(tx, row.id, [originalId])), /保留历史/);
    const fileField = schema.fields.find(f => f.options.businessKey === 'files.合同附件')!.id;
    assert.equal((await owner.record(table.id, row.id)).record.values[fileField], null);
    assert.equal((await db.contract.findUniqueOrThrow({ where: { id: contract.id } })).version, beforeContract.version);
    assert.equal(await db.payment.count(), 0);
    assert.equal(await db.operationLog.count({ where: { targetId: task.id, action: 'CASE_SEAL_ATTACHMENTS_CHANGED' } }), 1);
    const upload = { version: removedDetail.version, removeIds: [], attachments: [{ fileName: '正确合同.pdf', fileType: 'application/pdf', category: '合同附件', base64: Buffer.from('synthetic replacement').toString('base64') }], reason: '补传正确文件' };
    await db.userRole.updateMany({where:{userId:sealer.userId},data:{revokedAt:new Date(),revokedByUserId:admin.userId,revokeReason:'隔离测试撤销印章管理员权限'}});
    await assert.rejects(seal.changeAttachments(task.id, upload));
    await db.userRole.updateMany({where:{userId:sealer.userId},data:{revokedAt:null,revokedByUserId:null,revokeReason:null}});
    await seal.changeAttachments(task.id, upload);
    const replaced = await seal.detail(task.id);
    assert.equal(replaced.stampedFiles.length, 1);
    assert.equal(replaced.retiredFiles.length, 1);
    assert.match(JSON.stringify((await owner.record(table.id, row.id)).record.values[fileField]), /正确合同.pdf/);
    assert.doesNotMatch(JSON.stringify((await owner.record(table.id, row.id)).record.values[fileField]), new RegExp(originalId));
    const recall = new RegistrationRecallService(db, manager);
    const finance = new CaseFinanceService(db, admin);
    const financeTask = await db.caseFinanceTask.findUniqueOrThrow({ where: { caseId: row.id } });
    const approvalInfo = await registrationRecallInfo(db, manager, finalReview.id);
    assert.ok(approvalInfo && !approvalInfo.blockedReason);
    assert.equal(await registrationRecallInfo(db, lawyer, finalReview.id), null);
    assert.equal((await review.detail(finalReview.id)).registrationRecall?.registrationId, approvalInfo.registrationId);
    assert.equal((await finance.list({})).total, 1);
    assert.equal((await finance.detail(financeTask.id)).caseNo, row.caseNo);
    assert.equal((await owner.record(table.id, row.id)).record.values[schema.fields.find(f => f.options.businessKey === 'caseNo')!.id], row.caseNo);
    const recallInput = { registrationId: approvalInfo.registrationId, version: approvalInfo.version, reason: '原登记信息需补充，退回重新审核' };
    await assert.rejects(new RegistrationRecallService(db, lawyer).recall(table.id, row.id, recallInput));
    await assert.rejects(new RegistrationRecallService(db, admin).recall(table.id, row.id, recallInput));
    await assert.rejects(recall.recall(table.id, row.id, { ...recallInput, reason: '' }));
    await assert.rejects(recall.recall(table.id, row.id, { ...recallInput, version: approvalInfo.version - 1 }));
    await db.userRole.updateMany({ where: { userId: manager.userId }, data: { revokedAt: new Date(), revokedByUserId: admin.userId, revokeReason: '隔离测试撤销审批管理员权限' } });
    await assert.rejects(recall.recall(table.id, row.id, recallInput));
    assert.equal(await registrationRecallInfo(db, manager, finalReview.id), null);
    await db.userRole.updateMany({ where: { userId: manager.userId }, data: { revokedAt: null, revokedByUserId: null, revokeReason: null } });
    const payment = await db.payment.create({ data: { paymentNo: key(), contractId: contract.id, caseId: row.id, customerId: customer.id, amount: 1, status: 'CONFIRMED', confirmedAt: new Date(), createdBy: admin.userId } });
    await assert.rejects(recall.recall(table.id, row.id, recallInput), /确认到账/);
    assert.equal((await db.caseRegistration.findUniqueOrThrow({ where: { id: approvalInfo.registrationId } })).status, 'APPROVED');
    // Synthetic state only: represent an unconfirmed draft for the allowed path.
    await db.payment.update({ where: { id: payment.id }, data: { status: 'PENDING', confirmedAt: null } });
    await recall.recall(table.id, row.id, recallInput);
    await recall.recall(table.id, row.id, recallInput);
    assert.equal((await review.detail(finalReview.id)).status, 'REVOKED');
    assert.equal((await db.case.findUniqueOrThrow({ where: { id: row.id } })).status, 'PENDING');
    assert.equal((await finance.list({})).total, 0);
    await assert.rejects(finance.detail(financeTask.id));
    await assert.rejects(db.$transaction(tx => assertFinanceContractEligible(tx, contract.id)));
    assert.equal((await seal.list({})).total, 0);
    assert.equal((await seal.detail(task.id)).status, 'RECALLED');
    assert.equal((await db.contract.findUniqueOrThrow({ where: { id: contract.id } })).status, 'SIGNED');
    assert.equal((await db.payment.findUniqueOrThrow({ where: { id: payment.id } })).status, 'PENDING');
    assert.equal(await db.operationLog.count({ where: { targetId: row.id, action: 'CASE_REGISTRATION_RECALLED' } }), 1);
    await assert.rejects(seal.stamp(task.id, { version: (await seal.detail(task.id)).version, attachments: upload.attachments }));
    const draft = await editor.record(table.id, row.id);
    assert.equal(draft.record.writable, true);
    const changed = await editor.saveRecord(table.id, row.id, { schemaVersion: schema.table.schemaVersion, version: draft.record.version, values: { [extraField.id]: '按撤销意见补充' } }, key());
    const resubmitted = await service.submit(table.id, row.id, { contractRequired:true, version: changed.version, reviewerId: manager.userId, sealReviewerId: sealer.userId });
    await assert.rejects(recall.recall(table.id, row.id, recallInput), /新的登记申请/);
    const newReview = await review.detail(resubmitted.workflowInstanceId);
    await review.act(newReview.id, { action: 'APPROVE', version: newReview.version, confirmedContractAmount: '45000' }, key());
    assert.equal((await finance.list({})).total, 1);
    assert.equal((await db.caseFinanceTask.findUniqueOrThrow({ where: { caseId: row.id } })).id, financeTask.id);
    assert.notEqual((await db.caseFinanceTask.findUniqueOrThrow({ where: { caseId: row.id } })).registrationId, financeTask.registrationId);
    assert.equal(await db.caseContractNumber.count(), 2);
    assert.equal((await db.case.findUniqueOrThrow({ where: { id: row.id } })).caseNo, row.caseNo);
    const renewed = await seal.detail(task.id);
    assert.equal(renewed.status, 'PENDING');
    assert.equal(renewed.canCorrectNumber, false);
    assert.equal(renewed.contractNo, corrected);
    await assert.rejects(seal.correctNumber(task.id, { version: renewed.version, number: contract.contractNo, reason: '不能改已签署编号' }), /已签署/);
    await seal.stamp(task.id, { version: renewed.version, attachments: upload.attachments });
    assert.equal((await db.caseSealRequest.findUniqueOrThrow({ where: { caseId: row.id } })).status, 'STAMPED');
    await db.$transaction(tx => assertFinanceContractEligible(tx, contract.id));
    const renewedInfo = await registrationRecallInfo(db, manager, newReview.id);
    assert.ok(renewedInfo && !renewedInfo.blockedReason);
    const invoice = await db.invoiceRequest.create({ data: { requestNo: key(), contractId: contract.id, customerId: customer.id, amount: 1, status: 'APPROVED', createdBy: admin.userId } });
    assert.match((await registrationRecallInfo(db, manager, newReview.id))!.blockedReason!, /开票/);
    await assert.rejects(recall.recall(table.id, row.id, { registrationId: renewedInfo.registrationId, version: renewedInfo.version, reason: '有开票不可撤销' }), /开票/);
    await db.invoiceRequest.update({ where: { id: invoice.id }, data: { status: 'REJECTED' } });
    await db.case.update({ where: { id: row.id }, data: { status: 'CLOSED' } });
    assert.equal((await seal.detail(task.id)).canChangeAttachments, false);
    await assert.rejects(seal.changeAttachments(task.id, { ...remove, version: (await seal.detail(task.id)).version, removeIds: [(await seal.detail(task.id)).stampedFiles[0].id] }), /状态/);
    const free = await db.case.create({ data: { caseNo: key(), title: '合成免收费案件', caseType: '合同纠纷',
      branchId: orgId, customerId: customer.id, createdBy: lawyer.userId, registrationRequired: true,
      intakeData: { region: '已审核地区', signedDate: '2026-11-01', caseSource: '门市' },
    } });
    const freeInput = { ...sealInput, reviewerId: manager.userId, version: (await service.detail(table.id, free.id)).version };
    await assert.rejects(service.submit(table.id, free.id, freeInput), /填写并保存约定收费金额/);
    await db.case.update({ where: { id: free.id }, data: { intakeData: {
      region: '已审核地区', signedDate: '2026-11-01', caseSource: '门市', fixedAgencyFee: '0.00',
    } } });
    await assert.rejects(service.submit(table.id, free.id, freeInput), /为零的原因/);
    const freeSubmission = await service.submit(table.id, free.id, { ...freeInput, zeroAmountReason: '测试法律援助' });
    const freeReview = await review.detail(freeSubmission.workflowInstanceId);
    await review.act(freeReview.id, { action: 'APPROVE', version: freeReview.version, confirmedContractAmount: '0' }, key());
    const freeSeal = await db.caseSealRequest.findUniqueOrThrow({ where: { caseId: free.id } });
    await seal.returnText(freeSeal.id,{version:freeSeal.version,reason:'测试文本换版'});
    await assert.rejects(seal.stamp(freeSeal.id,{version:freeSeal.version,attachments:[sealedFile]}));
    await confirmService.confirmContract(freeReview.id,{...confirmInput,amount:'0'});
    const freeDetail = await seal.detail(freeSeal.id);
    assert.ok(!('zeroAmountReason' in freeDetail));
    await seal.stamp(freeSeal.id, { version: freeDetail.version, attachments: [sealedFile] });
    assert.equal((await db.contract.findUniqueOrThrow({ where: { id: freeSeal.contractId } })).amount.toFixed(2), '0.00');
    await db.case.update({ where: { id: row.id }, data: { status: 'ACCEPTED' } });
    const race = await Promise.allSettled([
      recall.recall(table.id, row.id, { registrationId: renewedInfo.registrationId, version: renewedInfo.version, reason: '并发撤销审批测试' }),
      new ReceivableService(db, { actorUserId: admin.userId }, admin).confirmPayment(payment.id, {}),
    ]);
    assert.equal(race.filter(r => r.status === 'fulfilled').length, 1);
    const finalCase = await db.case.findUniqueOrThrow({ where: { id: row.id } });
    const finalPayment = await db.payment.findUniqueOrThrow({ where: { id: payment.id } });
    assert.equal(finalCase.status === 'PENDING', finalPayment.status === 'PENDING');
    assert.equal(finalCase.status === 'ACCEPTED', finalPayment.status === 'CONFIRMED');
    for(const f of await db.caseFile.findMany({where:{caseId:{in:[row.id,free.id]}}})) await fs.rm(path.join(process.cwd(),'var/storage/case-files',f.filePath),{force:true});

  } finally {
    await clearTestApplicationData(db);
    await db.$disconnect();
  }
});
