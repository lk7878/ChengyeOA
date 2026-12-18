import { registrationRiskFields, registrationRiskValue, usesRiskAgency } from './registration-agency';
import { prepareAttachments, persistAttachments, cleanAttachments } from './case-intake';
import { createFinanceHandoff } from '../finance/case-finance-service';
import { registrationRecallInfo } from './registration-recall';
import { assertNoCaseBusinessReferences } from './case-business-references';
import { createSealRequest, sealPrintContracts, sealReviewers } from './seal-service';
import { numberingOptions, numberPrefix } from './registration-number';
import { PrismaClient, Prisma } from '@prisma/client';
import { AuthorizationContext } from '../authorization/authorization-service';
import { AuthorizationContextLoader } from '../authorization/authorization-context-loader';
import { CollaborationService } from '../collaboration/collaboration-service';
import { worksheetContext } from '../collaboration/worksheet-business-grants';
import { WorkflowService } from '../workflow/workflow-service';
import { check } from '../../domain/workflow/schema';
import { requireCaseAccess } from './case-scope';
import { guardRegistration, lockRegistration, isCaseRegistrar } from './registration-policy';
import { notifyDeliveryChange } from '../collaboration/delivery-change';
import { ownRegistrationDraftWhere } from './own-registration-draft';
import { caseRegistrationAmount, recordedContractAmount } from './registration-fee';

export class CaseRegistrationService {
  constructor(readonly db: PrismaClient, readonly actor: AuthorizationContext) {}
  private async access(tableId: string, caseId: string, write = false, tx: Prisma.TransactionClient = this.db, requireApproval = true) {
    const actor = await worksheetContext(tx, await new AuthorizationContextLoader(tx).load(this.actor.userId), tableId);
    const table = await new CollaborationService(this.db, actor).tableAccess(tableId, tx, write ? 2 : 1);
    check(table.table.source === 'CASES', '请选择案件管理表', 400);
    const row = await requireCaseAccess(this.db, actor, caseId, write ? 'case.update' : 'case.read', tx, { includeWorksheetLead: true });
    // Table-level and record-level authorization both apply.
    const record = await new CollaborationService(this.db, actor).record(tableId, caseId);
    if (write) {
      check(record.record.writable !== false, '没有此案件的登记编辑权限', 403);
      if (requireApproval) check(actor.permissionCodes.includes('approval.apply') && actor.permissionCodes.includes('approval.read'), '没有提交审批权限', 403);
    }
    return { actor, row, record, fields: table.fields };
  }
  private async reviewers(submitter: string, tableId: string, caseId: string) {
    const now = new Date();
    const users = await this.db.user.findMany({ where: {
      id: { not: submitter }, status: 'ENABLED',
      userRoles: { some: { revokedAt: null, validFrom: { lte: now }, OR: [{ validUntil: null }, { validUntil: { gt: now } }], role: { OR:[{code:'MANAGER'},{id:{startsWith:'branch:',endsWith:':director'}}], status: 'ENABLED' } } },
    }, select: { id: true, username: true, employee: { select: { name: true } } }, orderBy: { username: 'asc' } });
    const result: { id: string; label: string }[] = [];
    for (const u of users) {
      const actor = await new AuthorizationContextLoader(this.db).load(u.id).catch((): null => null);
      if (actor && actor.permissionCodes.includes('approval.read') && await isCaseRegistrar(this.db, actor)) {
        try {
          const scoped = await worksheetContext(this.db, actor, tableId);
          await requireCaseAccess(this.db, scoped, caseId, 'case.read', this.db, { includeWorksheetLead: true });
          await new CollaborationService(this.db, scoped).record(tableId, caseId);
          result.push({ id: u.id, label: `${u.employee?.name || u.username}（${u.username}）` });
        } catch (error) {
          if (![403, 404].includes((error as { status?: number }).status ?? (error as {httpStatus?:number}).httpStatus ?? 0)) throw error;
        }
      }
    }
    return result;
  }
  async detail(tableId: string, caseId: string) {
    const { actor, row, record } = await this.access(tableId, caseId);
    const history = await this.db.caseRegistration.findMany({ where: { caseId }, orderBy: [{ createdAt: 'desc' }, { id: 'desc' }], take: 20 });
    const pending = history.some(r => r.status === 'PENDING');
    return { caseId, caseNo: row.caseNo, title: row.title, version: record.record.version,
      recall: history[0]?.workflowInstanceId ? await registrationRecallInfo(this.db, this.actor, history[0].workflowInstanceId) : null,
      canSubmit: row.status === 'PENDING' && !pending && record.record.writable !== false && actor.permissionCodes.includes('case.update') && actor.permissionCodes.includes('approval.apply'),
      history: history.map(r => ({ id: r.id, status: r.status, createdAt: r.createdAt, workflowInstanceId: r.workflowInstanceId })),
      reviewers: await this.reviewers(actor.userId, tableId, caseId),
      signing: (row.intakeData as Prisma.JsonObject)?.contractSigning ?? null, needsNumber: !row.contractId, numberingOptions, sealReviewers: await sealReviewers(this.db,row.branchId),
      contractAmount: (await caseRegistrationAmount(this.db, row))?.toFixed(2) ?? null,
    };
  }
  async submittedFile(id:string,fileId:string) {
    await guardRegistration(this.db,this.actor,id,'READ');
    const registration=await this.db.caseRegistration.findUniqueOrThrow({where:{workflowInstanceId:id}});
    check(Array.isArray(registration.submittedContractFiles) && (registration.submittedContractFiles as {id:string}[]).some(f=>f.id===fileId),'文件不在本次送审清单',404);
    return this.db.caseFile.findFirstOrThrow({where:{id:fileId,caseId:registration.caseId}});
  }
  async confirmContract(id: string, input: {amount: string; fileIds: string[]; attachments?: unknown}) {
    check(input && Object.keys(input).every(k=>['amount','fileIds','attachments'].includes(k)) && Array.isArray(input.fileIds) &&
      input.fileIds.every(f=>typeof f==='string') && new Set(input.fileIds).size===input.fileIds.length, '审定文本参数无效');
    const amount = recordedContractAmount(input.amount);
    check(amount, '请填写确认合同金额');
    const uploads = prepareAttachments(input.attachments);
    check(uploads.every(f=>f.category==='合同附件'), '请选择合同附件');
    try {
      return await this.db.$transaction(async tx => {
        await lockRegistration(tx,id);
        await guardRegistration(tx,this.actor,id,'READ');
        const request = await tx.caseRegistration.findUniqueOrThrow({where:{workflowInstanceId:id},include:{workflow:true,case:true}});
        const fresh = await new AuthorizationContextLoader(tx).load(this.actor.userId);
        check(request.reviewerId===fresh.userId && await isCaseRegistrar(tx,fresh), '仅指定案件管理员可以确认合同',403);
        check(request.status==='APPROVED' && request.contractRequired && Array.isArray(request.submittedContractFiles) &&
          ['ACCEPTED','PROCESSING'].includes(request.case.status), '登记状态不允许发起用章',409);
        const files = await tx.caseFile.findMany({where:{caseId:request.caseId,id:{in:input.fileIds},category:'合同附件',retiredAt:null},select:{id:true,fileName:true}});
        const submitted = request.submittedContractFiles as {id:string}[];
        check(files.length===input.fileIds.length && files.every(f=>submitted.some(s=>s.id===f.id)), '合同文本版本已变化，请重新核对',409);
        const returned=await tx.caseSealRequest.findFirst({where:{registrationId:request.id,status:'TEXT_RETURNED'}});
        check(!returned || uploads.length>0,'换版后请上传本次审定的最终合同文本');
        const submittedAmount=recordedContractAmount((request.workflow?.content as Prisma.JsonObject)?.contractAmount);
        const registered = await caseRegistrationAmount(tx, request.case);
        check(registered && amount.eq(registered) && (!submittedAmount || amount.eq(submittedAmount)), '金额不一致，请重新核对登记约定金额', 409);
        const printed = returned ? [] : await sealPrintContracts(tx, request.tableId, request.caseId);
        check(printed.length + files.length + uploads.length > 0, '请核对或补传最终合同文本');
        persistAttachments(uploads);
        for(const f of uploads) files.push(await tx.caseFile.create({data:{caseId:request.caseId,fileName:f.fileName,filePath:f.filePath,fileType:f.fileType,fileSize:f.buffer.length,category:'审定合同',uploadedBy:fresh.userId},select:{id:true,fileName:true}}));
        await createSealRequest(tx,request,fresh.userId,{amount,files:[...files, ...printed]});
        await createFinanceHandoff(tx,request.caseId,request.id,request.submittedBy);
        await tx.operationLog.create({data:{targetType:'CASE',targetId:request.caseId,userId:fresh.userId,action:'CASE_CONTRACT_TEXT_CONFIRMED',
          newValues:JSON.stringify({registrationId:request.id,fileIds:[...files, ...printed].map(f=>f.id),amount:amount.toFixed(2)})}});
        return {saved:true};
      },{timeout:30000});
    } catch(error) { cleanAttachments(uploads); throw error; }
  }
  async deleteOwnDraft(tableId: string, caseId: string, input: { version: number }) {
    check(input && Object.keys(input).every(k => k === 'version') && Number.isInteger(input.version), '删除草稿参数无效');
    return this.db.$transaction(async tx => {
      // Registration submission takes this same lock, so delete cannot race with submission.
      await tx.$queryRaw`SELECT id FROM "case" WHERE id=${caseId} FOR UPDATE`;
      const { actor, row, record } = await this.access(tableId, caseId, true, tx, false);
      await new CollaborationService(this.db, actor).assertRecordEdit(tableId, caseId, tx);
      check(record.record.version === input.version, '案件已变化，请刷新后再操作', 409);
      check(await tx.case.findFirst({ where: { AND: [{ id: caseId }, ownRegistrationDraftWhere(actor.userId)] }, select: { id: true } }),
        '仅可删除本人未提交、已撤回或已退回且没有关联业务的登记草稿', 409);
      await assertNoCaseBusinessReferences(tx, caseId);
      await tx.case.update({ where: { id: caseId }, data: { deletedAt: new Date(), updatedBy: actor.userId, version: { increment: 1 } } });
      await tx.operationLog.create({ data: { userId: actor.userId, action: 'CASE_DELETE', targetType: 'CASE', targetId: caseId,
        oldValues: JSON.stringify({ caseNo: row.caseNo, version: row.version }), newValues: JSON.stringify({ reason: 'OWN_REGISTRATION_DRAFT' }) } });
      await notifyDeliveryChange(tx, actor.userId, caseId);
      return { id: caseId };
    });
  }
  async submit(tableId: string, caseId: string, input: { version: number; reviewerId: string; numberCode?: string; sealReviewerId?: string; contractRequired?: boolean; zeroAmountReason?: string }) {
    check(input && Object.keys(input).every(k => ['version', 'reviewerId', 'numberCode', 'sealReviewerId', 'contractRequired', 'zeroAmountReason'].includes(k)) && Number.isInteger(input.version), '登记提交参数无效');
    check(input.contractRequired === undefined || typeof input.contractRequired === 'boolean', '合同办理方式无效');

    return this.db.$transaction(async tx => {
      await tx.$queryRaw`SELECT id FROM "case" WHERE id=${caseId} FOR UPDATE`;
      const { actor, row, record, fields } = await this.access(tableId, caseId, true, tx);
      check(record.record.version === input.version, '案件已被修改，请刷新后核对再提交', 409);
      check(row.status === 'PENDING', '仅待受理案件可提交登记审批', 409);
      check(!await tx.caseRegistration.count({ where: { caseId, status: 'PENDING' } }), '该案件已有登记申请待审批，请勿重复提交', 409);
      check((await this.reviewers(actor.userId, tableId, caseId)).some(u => u.id === input.reviewerId), '请选择有效的案件管理员', 403);
      const signing = (row.intakeData as Prisma.JsonObject)?.contractSigning;
      const contractRequired = signing === '需要签署' ? true : signing === '无需签署' ? false : input.contractRequired;
      check(typeof contractRequired === 'boolean', '请明确选择是否需要签署合同');
      check(input.contractRequired === undefined || input.contractRequired === contractRequired, '请按建案时保存的合同办理方式提交');
      check(contractRequired || !row.contractId, '已关联合同的案件不能选择无需合同', 409);
      check(contractRequired || (!input.numberCode && !input.sealReviewerId), '无需合同不应指定编号或印章管理员');
      if (contractRequired) check((await sealReviewers(tx,row.branchId)).some(u => u.id === input.sealReviewerId), '请选择有效的印章管理员', 403);
      if (contractRequired && !row.contractId) numberPrefix(input.numberCode || '', new Date().getFullYear());
      const amount = contractRequired ? await caseRegistrationAmount(tx, row) : null;
      const zeroReason = typeof input.zeroAmountReason === 'string' ? input.zeroAmountReason.trim() : '';
      if (contractRequired) {
        check(amount, '请先在案件管理表填写并保存约定收费金额');
        if (amount.isZero()) check(zeroReason && zeroReason.length <= 300, '请说明合同约定金额为零的原因');
      }
      const values = record.record.values as Record<string, unknown>;
      const findField = (key: string) => fields.find(f => (f.options as Prisma.JsonObject)?.businessKey === key);
      const projected = (key: string) => {
        const field = findField(key);
        return field && typeof values[field.id] === 'string' ? String(values[field.id]) : '—';
      };
      const agency = projected('intake.feeCollectionMethod');
      const riskFields: ReadonlyArray<typeof registrationRiskFields[number]> = usesRiskAgency(agency) ? registrationRiskFields : [];
      const riskContent = Object.fromEntries(riskFields.map(({ key, intakeKey }) => {
        const field = findField('intake.' + intakeKey);
        const value = field ? values[field.id] : undefined;
        return [key, !field || value === undefined || value === '******' ? null : registrationRiskValue(key, value)];
      }));
      const customer = await tx.customer.findUniqueOrThrow({where:{id:row.customerId},select:{name:true}});
      const submittedContractFiles = await tx.caseFile.findMany({where:{caseId,category:'合同附件',retiredAt:null},orderBy:{id:'asc'},select:{id:true,fileName:true}});
      for (const field of fields.filter(f => f.required && f.id in values)) {
        const value = values[field.id];
        check(value !== null && value !== undefined && value !== '' && (!Array.isArray(value) || value.length > 0), `请先填写${field.name}`);
      }
      await tx.case.update({ where: { id: caseId }, data: { registrationRequired: true } });
      const request = await tx.caseRegistration.create({ data: { submittedContractFiles, contractRequired, caseId, tableId, caseVersion: row.version, recordVersion: record.record.version, submittedBy: actor.userId, reviewerId: input.reviewerId, numberCode: row.contractId ? null : input.numberCode, sealReviewerId: input.sealReviewerId } });
      const workflowInstanceId = await new WorkflowService(this.db, actor).startManaged(tx, {
        businessType: 'CASE_REGISTRATION', sourceId: request.id,
        title: `案件登记审批 · ${row.caseNo}`, reviewerId: input.reviewerId,
        content: { party: customer.name, cause: row.caseType, contact: projected('intake.customerPhone'),
          region: projected('intake.region'), agency, ...riskContent, signing: contractRequired ? '需要签署' : '无需签署',
          ...(amount ? { contractAmount: amount.toFixed(2) } : {}), ...(amount?.isZero() ? {zeroAmountReason:zeroReason} : {}) },
        fields: [{key:'party',label:'当事人',type:'text'}, {key:'cause',label:'案由',type:'text'},
          {key:'contact',label:'联系方式',type:'text'}, {key:'region',label:'案件地',type:'text'},
          {key:'agency',label:'代理方式',type:'text'},
          ...riskFields.map(({ key, label, type }) => ({ key, label, type })),
          {key:'signing',label:'是否需要签署合同',type:'text'},
          ...(amount ? [{key:'contractAmount',label:'登记约定金额（元）',type:'text' as const}] : []),
          ...(amount?.isZero() ? [{key:'zeroAmountReason',label:'零元合同说明',type:'text' as const}] : [])],
      });
      await notifyDeliveryChange(tx, actor.userId, caseId);
      return { workflowInstanceId };
    }, { timeout: 30000 });
  }
}
