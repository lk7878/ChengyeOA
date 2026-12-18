import { primaryOffice } from '../branches/scope';
import { approvalContractAmount, registrationContractAmount } from './registration-fee';
import fs from 'node:fs/promises';
import path from 'node:path';
import { Prisma, PrismaClient, CaseRegistration } from '@prisma/client';
import { AuthorizationContext } from '../authorization/authorization-service';
import { AuthorizationContextLoader } from '../authorization/authorization-context-loader';
import { effectiveUserRoleWhere } from '../authorization/effective-user-role';
import { check } from '../../domain/workflow/schema';
import { assertExactKeys } from '../../domain/master-data/master-data-validation';
import { allocateRegistrationNumber, numberConflicts, lockContractNumbers, validateRegistrationNumber } from './registration-number';
import { prepareAttachments, persistAttachments, cleanAttachments } from './case-intake';
import { notifyDeliveryChange } from '../collaboration/delivery-change';

type DB = PrismaClient | Prisma.TransactionClient;
const sealPermissionRole: Prisma.RoleWhereInput = {
  permissions: { some: { permission: { code: 'case.seal.manage', status: 'ENABLED' } } },
};

export async function sealReviewers(db: DB, organizationId?:string|null) {
  const active = effectiveUserRoleWhere();
  const users = await db.user.findMany({
    where: { status: 'ENABLED', userRoles: {
      some: { ...active, role: { status: 'ENABLED', ...sealPermissionRole } },
      none: { ...active, role: { status: 'ENABLED', code: { in: ['SYSTEM_ADMIN', 'SYSTEM_SUPER_ADMIN'] } } },
    } },
    select: { id: true, username: true, employee: { select: { name: true } } },
    orderBy: { username: 'asc' },
  });
  const org=organizationId?await db.organization.findUnique({where:{id:organizationId}}):null;
  const profile=org?await db.branchProfile.findFirst({where:{organizationId:{in:org.path.split('/').filter(Boolean)}}}):null;
  const filtered=[];
  for(const u of users){
    const ctx=await new AuthorizationContextLoader(db).load(u.id).catch(():null=>null);
    if(!ctx?.permissionCodes.includes('case.seal.manage'))continue;
    if(profile){
      if((await primaryOffice(db,ctx.employeeId))?.id!==profile.organizationId)continue;
    }else if(ctx.activeRoleIds?.some(k=>k.startsWith('branch:')&&k.endsWith(':seal')))continue;
    filtered.push(u);
  }
  return filtered.map(u => ({ id: u.id, label: `${u.employee?.name || u.username}（${u.username}）` }));
}

type SealOriginal = { id: string; fileName: string; category?: string; worksheetId?: string };

export function isPrintContractField(field: { name: string; type: string; archived: boolean }) {
  return !field.archived && field.type === 'FILE' && field.name.normalize('NFKC').trim() === '合同附件(打印)';
}

export async function sealPrintContracts(db: DB, tableId: string, caseId: string): Promise<SealOriginal[]> {
  const table = await db.collabTable.findFirst({
    where: { id: tableId, source: 'CASES', archived: false }, include: { fields: true },
  });
  const field = table?.fields.find(isPrintContractField);
  if (!field) return [];
  const extension = await db.collabExtension.findUnique({ where: { tableId_recordId: { tableId, recordId: caseId } } });
  const value = (extension?.values as Prisma.JsonObject | undefined)?.[field.id];
  const ids = Array.isArray(value) ? value.filter((id): id is string => typeof id === 'string') : [];
  if (!ids.length) return [];
  const files = await db.collabAttachment.findMany({ where: { tableId, id: { in: ids } }, select: { id: true, name: true } });
  return files.map(file => ({ id: file.id, fileName: file.name, worksheetId: tableId }));
}

export async function createSealRequest(tx: Prisma.TransactionClient, request: CaseRegistration, actorId: string, review?: {amount: Prisma.Decimal; files?: SealOriginal[]}) {
  const row = await tx.case.findUniqueOrThrow({ where: { id: request.caseId }, include: { files: { where: { retiredAt: null } }, contract: true } });
  // Historical pending approvals created before this workflow retain their previous behavior.
  if (!request.sealReviewerId) return;
  // Check an existing assignment against its original authorization rules. New submissions use sealReviewers.
  const assignee = await tx.user.findFirst({
    where: { id: request.sealReviewerId, status: 'ENABLED', userRoles: { some: {
      ...effectiveUserRoleWhere(),
      role: { status: 'ENABLED', OR: [{ code: 'SYSTEM_SUPER_ADMIN' }, sealPermissionRole] },
    } } },
    select: { id: true },
  });
  check(assignee, '印章管理员已停用或权限已撤销，请退回后重新选择', 409);
  const intake = (row.intakeData ?? {}) as Record<string, string>;
  const workflow = await tx.workflowInstance.findUniqueOrThrow({ where: { id: request.workflowInstanceId! } });
  const approvedAmount = review?.amount ?? approvalContractAmount(workflow.content).amount ?? registrationContractAmount(intake, row.fee);
  let contract = row.contract;
  if (!contract) {
    const contractNo = await allocateRegistrationNumber(tx, row.id, request.numberCode || '');
    contract = await tx.contract.create({ data: { contractNo, contractType: 'FORMAL', title: row.title,
      customerId: row.customerId, sourceType: 'CASE', sourceId: row.id, branchId: row.branchId,
      amount: approvedAmount ?? row.fee, status: 'PENDING_SIGN',
      createdBy: request.submittedBy, approvedBy: actorId, approvedAt: new Date(), submittedBy: request.submittedBy,
      submittedAt: request.createdAt, terms: JSON.stringify(intake),
      signDate: intake.signedDate ? new Date(intake.signedDate) : null,
    } });
    await tx.case.update({ where: { id: row.id }, data: { contractId: contract.id,
      intakeData: { ...intake, contractNumber: contractNo } } });
    // The applicant receives access only to the contract generated from this registration.
    await tx.contractReadGrant.create({ data: { userId: request.submittedBy, contractId: contract.id } });
  }
  if (review) check(contract.amount.eq(review.amount), '确认金额与已关联合同不一致，请先完成合同金额更正',409);
  const snapshot = { registration: workflow.content, intake, caseNo: row.caseNo, title: row.title,
    confirmedAmount: review?.amount.toFixed(2) ?? approvedAmount?.toFixed(2) ?? null, files: review?.files ?? row.files.map(f => ({ id: f.id, fileName: f.fileName, fileSize: f.fileSize, category: f.category })) };
  const existing = await tx.caseSealRequest.findUnique({ where: { caseId: row.id } });
  check(!existing || existing.status === 'RECALLED' || (existing.registrationId===request.id && existing.status==='TEXT_RETURNED'), '该案件已有有效的盖章待办', 409);
  const data = { registrationId: request.id, assigneeId: request.sealReviewerId, submittedBy: request.submittedBy,
    snapshot: snapshot as Prisma.InputJsonValue, status: 'PENDING' };
  const task = await tx.caseSealRequest.upsert({ where: { caseId: row.id },
    create: { caseId: row.id, contractId: contract.id, ...data },
    update: { ...data, version: { increment: 1 } } });
  if (existing) await tx.operationLog.create({ data: { userId: actorId, action: 'CASE_SEAL_REISSUED', targetType: 'CASE_SEAL', targetId: task.id,
    oldValues: JSON.stringify(existing), newValues: JSON.stringify({ registrationId: request.id, snapshot, status: 'PENDING' }) } });
  await tx.notification.create({ data: { userId: request.sealReviewerId, type: 'TASK', title: '案件合同待核对盖章',
    content: `${row.caseNo} · ${contract.contractNo}`, relatedId: task.id, relatedType: 'CASE_SEAL',
    routeUrl: `/case-seals?request=${task.id}`, deduplicationKey: `case-seal:${task.id}:${request.id}:${task.version}` } });
  await tx.operationLog.create({ data: { userId: actorId, action: 'CASE_CONTRACT_ISSUED', targetType: 'CASE', targetId: row.id,
    newValues: JSON.stringify({ contractId: contract.id, contractNo: contract.contractNo, sealRequestId: task.id }) } });
}

export class CaseSealService {
  constructor(readonly db: PrismaClient, readonly actor: AuthorizationContext) {}
  private async auth(db: DB = this.db) {
    const fresh = await new AuthorizationContextLoader(db).load(this.actor.userId);
    check(fresh.isSystemSuperAdmin || fresh.permissionCodes.includes('case.seal.manage'), '没有合同核对盖章权限', 403);
    return fresh;
  }
  private async access(id: string, db: DB = this.db) {
    const actor = await this.auth(db);
    const row = await db.caseSealRequest.findFirst({ where: { id, case: { deletedAt: null }, contract: { deletedAt: null },
      ...(actor.isSystemSuperAdmin ? {} : { assigneeId: actor.userId }) }, include: { case: true, contract: true } });
    check(row, '盖章待办不存在或无权访问', 404);
    return row;
  }
  async list(query: { page?: unknown; keyword?: unknown }) {
    const actor = await this.auth();
    const page = Number(query.page ?? 1);
    check(Number.isSafeInteger(page) && page > 0, '页码无效');
    const keyword = String(query.keyword || '').slice(0, 100);
    const where: Prisma.CaseSealRequestWhereInput = { status: { not: 'RECALLED' }, case: { deletedAt: null }, contract: { deletedAt: null },
      ...(actor.isSystemSuperAdmin ? {} : { assigneeId: actor.userId }),
      ...(keyword ? { OR: [{ case: { caseNo: { contains: keyword } } }, { case: { title: { contains: keyword } } }, { contract: { contractNo: { contains: keyword } } }] } : {}) };
    const [total, items] = await Promise.all([this.db.caseSealRequest.count({ where }), this.db.caseSealRequest.findMany({ where, orderBy: [{ createdAt: 'desc' }, { id: 'desc' }], skip: (page - 1) * 20, take: 20,
      select: { id: true, status: true, createdAt: true, case: { select: { caseNo: true, title: true } }, contract: { select: { contractNo: true } } } })]);
    return { items, total };
  }
  async detail(id: string) {
    const row = await this.access(id);
    const snapshot = row.snapshot as {caseNo:string;title:string;files?:{id:string;fileName:string;category?:string}[]};
    const changes = await this.db.operationLog.findMany({ where: { targetId: id, targetType: 'CASE_SEAL' }, orderBy: { createdAt: 'asc' }, select: { action: true, oldValues: true, newValues: true, createdAt: true } });
    const retiredFiles = await this.db.caseFile.findMany({
      where: { caseId: row.caseId, category: '合同附件', retiredAt: { not: null } },
      select: { id: true, fileName: true, fileType: true, retiredAt: true },
    });
    const stampedIds = new Set([...(row.stampedFileIds as string[]), ...retiredFiles.map(file => file.id)]);
    const originals = (snapshot.files ?? [])
      .filter(file => (!file.category || file.category === '合同附件') && !stampedIds.has(file.id))
      .map(({ id, fileName }) => ({ id, fileName }));
    return { id: row.id, caseId: row.caseId, version: row.version, status: row.status, canReturnText: row.status==='PENDING' && Array.isArray((await this.db.caseRegistration.findUniqueOrThrow({where:{id:row.registrationId},select:{submittedContractFiles:true}})).submittedContractFiles), canCorrectNumber: row.status === 'PENDING' && row.contract.status === 'PENDING_SIGN', canChangeAttachments: row.status === 'STAMPED' && ['ACCEPTED','PROCESSING'].includes(row.case.status), contractNo: row.contract.contractNo, snapshot: {caseNo:snapshot.caseNo,title:snapshot.title,files:originals},
      retiredFiles,
      stampedAt: row.stampedAt, stampedFiles: await this.db.caseFile.findMany({ where: { caseId: row.caseId, id: { in: row.stampedFileIds as string[] } }, select: { id: true, fileName: true, fileType: true } }), changes: changes.map(c => ({action:c.action,createdAt:c.createdAt,
        oldValues:c.action==='CASE_CONTRACT_NUMBER_CORRECT'?JSON.stringify({number:JSON.parse(c.oldValues||'{}').number}):null,
        newValues:['CASE_CONTRACT_NUMBER_CORRECT','CASE_SEAL_ATTACHMENTS_CHANGED'].includes(c.action)?JSON.stringify({number:JSON.parse(c.newValues||'{}').number,reason:JSON.parse(c.newValues||'{}').reason}):null})) };
  }
  async forCase(caseId: string) {
    const actor = await this.auth();
    const row = await this.db.caseSealRequest.findFirst({ where: { caseId,
      ...(actor.isSystemSuperAdmin ? {} : { assigneeId: actor.userId }) }, select: { id: true } });
    check(row, '盖章待办不存在或无权访问', 404);
    return this.detail(row.id);
  }

  /** Remove current attachments without destroying the original seal evidence. */
  async changeAttachments(id: string, input: { version: number; removeIds: string[]; attachments: unknown; reason: string }) {
    assertExactKeys(input, ['version', 'removeIds', 'attachments', 'reason']);
    await this.access(id);
    check(Number.isInteger(input.version) && Array.isArray(input.removeIds) && input.removeIds.length <= 100 &&
      input.removeIds.every(v => typeof v === 'string' && v.length > 0) && new Set(input.removeIds).size === input.removeIds.length,
      '附件或版本无效');
    check(typeof input.reason === 'string' && input.reason.trim().length > 0 && input.reason.length <= 500, '请填写附件变更原因');
    const files = prepareAttachments(input.attachments);
    check(files.every(f => f.category === '合同附件') && (files.length > 0 || input.removeIds.length > 0), '请选择需要移除或上传的合同附件');
    try {
      persistAttachments(files);
      return await this.db.$transaction(async tx => {
        const initial = await this.access(id, tx);
        await tx.$queryRaw`SELECT id FROM contract WHERE id=${initial.contractId} FOR UPDATE`;
        await tx.$queryRaw`SELECT id FROM "case" WHERE id=${initial.caseId} FOR UPDATE`;
        const row = await this.access(id, tx);
        check(row.status === 'STAMPED' && row.version === input.version, '附件已变化，请刷新后操作', 409);
        check(['ACCEPTED','PROCESSING'].includes(row.case.status), '当前案件状态不允许修改附件', 409);
        const current = row.stampedFileIds as string[];
        check(input.removeIds.every(fileId => current.includes(fileId)), '文件不属于当前盖章附件', 409);
        const removed = await tx.caseFile.findMany({ where: { caseId: row.caseId, id: { in: input.removeIds }, retiredAt: null } });
        check(removed.length === input.removeIds.length, '附件已变化，请刷新后操作', 409);
        // Referenced SOP evidence stays active until its business references are handled.
        check(!await tx.satisfactionAssessment.count({where:{evidenceFileId:{in:input.removeIds}}}) &&
          !await tx.issueAttachment.count({where:{fileId:{in:input.removeIds}}}) &&
          !await tx.submissionAttachment.count({where:{fileId:{in:input.removeIds}}}), '附件已被业务材料引用，不能移除', 409);
        await tx.caseFile.updateMany({ where: { id: { in: input.removeIds }, caseId: row.caseId }, data: { retiredAt: new Date() } });
        const ids = current.filter(fileId => !input.removeIds.includes(fileId));
        for (const file of files) {
          const saved = await tx.caseFile.create({ data: { caseId: row.caseId, fileName: file.fileName, fileType: file.fileType,
            fileSize: file.buffer.length, filePath: file.filePath, category: '合同附件', uploadedBy: this.actor.userId } });
          ids.push(saved.id);
        }
        await tx.caseSealRequest.update({ where: { id }, data: { stampedFileIds: ids, version: { increment: 1 } } });
        await tx.case.update({ where: { id: row.caseId }, data: { version: { increment: 1 }, updatedBy: this.actor.userId } });
        await tx.operationLog.create({ data: { userId: this.actor.userId, action: 'CASE_SEAL_ATTACHMENTS_CHANGED', targetType: 'CASE_SEAL', targetId: id,
          oldValues: JSON.stringify({ fileIds: current }), newValues: JSON.stringify({ fileIds: ids, removedIds: input.removeIds, reason: input.reason.trim() }) } });
        await notifyDeliveryChange(tx, row.submittedBy, row.caseId);
        return { saved: true };
      });
    } catch (error) { cleanAttachments(files); throw error; }
  }
  async returnText(id:string,input:{version:number;reason:string}) {
    assertExactKeys(input,['version','reason']);
    check(typeof input.reason==='string' && input.reason.trim().length>0 && input.reason.length<=500,'请填写换版原因');
    return this.db.$transaction(async tx=>{
      const row=await this.access(id,tx);
      await tx.$queryRaw`SELECT id FROM contract WHERE id=${row.contractId} FOR UPDATE`;
      await tx.$queryRaw`SELECT id FROM "case" WHERE id=${row.caseId} FOR UPDATE`;
      const registration=await tx.caseRegistration.findUniqueOrThrow({where:{id:row.registrationId}});
      check(registration.status==='APPROVED' && Array.isArray(registration.submittedContractFiles),'历史登记请由原审批人撤销后重新送审',409);
      const changed=await tx.caseSealRequest.updateMany({where:{id,status:'PENDING',version:input.version},data:{status:'TEXT_RETURNED',version:{increment:1}}});
      check(changed.count===1,'待办已变化，请刷新',409);
      await tx.operationLog.create({data:{userId:this.actor.userId,targetType:'CASE_SEAL',targetId:id,action:'CASE_SEAL_TEXT_RETURNED',newValues:JSON.stringify({reason:input.reason.trim(),registrationId:registration.id})}});
      await tx.notification.create({data:{userId:registration.reviewerId,type:'TASK',title:'合同文本需重新审定',content:input.reason.trim(),relatedId:id,relatedType:'CASE_SEAL',routeUrl:'/approvals?instance='+registration.workflowInstanceId}});
      return {saved:true};
    });
  }
  async correctNumber(id: string, input: { version: number; number: string; reason: string }) {
    assertExactKeys(input, ['version', 'number', 'reason']);
    const number = validateRegistrationNumber(input.number);
    check(Number.isInteger(input.version) && typeof input.reason === 'string' && input.reason.trim().length > 0 && input.reason.length <= 500, '请填写编号更正原因');
    return this.db.$transaction(async tx => {
      const initial = await this.access(id, tx);
      await tx.$queryRaw`SELECT id FROM contract WHERE id=${initial.contractId} FOR UPDATE`;
      await tx.$queryRaw`SELECT id FROM "case" WHERE id=${initial.caseId} FOR UPDATE`;
      const row = await this.access(id, tx);
      check(row.status === 'PENDING' && row.version === input.version, '待办已变化或已盖章，请刷新后核对', 409);
      check(row.contract.status === 'PENDING_SIGN', '已签署合同不能通过重新登记审批修改合同编号', 409);
      check(number !== row.contract.contractNo, '编号未发生变化');
      await lockContractNumbers(tx);
      const conflicts = await numberConflicts(tx, number, row.caseId);
      check(conflicts.every(c => c.kind === 'reserved' && c.id === row.caseId), '该合同编号已使用或已保留，不能重复使用', 409);
      // Preserve both old and corrected numbers so a correction cannot silently recycle a number.
      for (const value of [row.contract.contractNo, number]) await tx.caseContractNumber.upsert({ where: { number: value }, create: { number: value, caseId: row.caseId }, update: {} });
      await tx.contract.update({ where: { id: row.contractId }, data: { contractNo: number, version: { increment: 1 }, updatedBy: this.actor.userId } });
      await tx.case.update({ where: { id: row.caseId }, data: { intakeData: { ...(row.case.intakeData as Prisma.JsonObject), contractNumber: number }, version: { increment: 1 }, updatedBy: this.actor.userId } });
      await tx.caseSealRequest.update({ where: { id }, data: { version: { increment: 1 } } });
      await tx.operationLog.create({ data: { userId: this.actor.userId, targetType: 'CASE_SEAL', targetId: id, action: 'CASE_CONTRACT_NUMBER_CORRECT',
        oldValues: JSON.stringify({ number: row.contract.contractNo }), newValues: JSON.stringify({ number, reason: input.reason.trim() }) } });
      await notifyDeliveryChange(tx, row.submittedBy, row.caseId);
      return { saved: true };
    });
  }
  async stamp(id: string, input: { version: number; attachments: unknown }) {
    assertExactKeys(input, ['version', 'attachments']);
    await this.access(id);
    check(Number.isInteger(input.version), '版本无效');
    const files = prepareAttachments(input.attachments);
    check(files.length > 0 && files.every(f => f.category === '合同附件'), '确认已盖章前必须上传盖章合同');
    try {
      persistAttachments(files);
      return await this.db.$transaction(async tx => {
        const initial = await this.access(id, tx);
        await tx.$queryRaw`SELECT id FROM contract WHERE id=${initial.contractId} FOR UPDATE`;
        await tx.$queryRaw`SELECT id FROM "case" WHERE id=${initial.caseId} FOR UPDATE`;
        const row = await this.access(id, tx);
        check(row.status === 'PENDING' && row.version === input.version, '待办已变化或已盖章，请刷新', 409);
        check(['ACCEPTED','PROCESSING'].includes(row.case.status), '当前案件状态不允许盖章', 409);
        const approval = row.snapshot as {confirmedAmount?:string;registration?:Prisma.JsonValue};
        const confirmed = approval.confirmedAmount ?? approvalContractAmount(approval.registration ?? null).amount?.toFixed(2);
        check(!confirmed || row.contract.amount.eq(confirmed),'审定金额已变化，请交案件管理员重新确认',409);
        const ids: string[] = [];
        for (const file of files) {
          const saved = await tx.caseFile.create({ data: { caseId: row.caseId, fileName: file.fileName, fileType: file.fileType,
            fileSize: file.buffer.length, filePath: file.filePath, category: '合同附件', uploadedBy: this.actor.userId } });
          ids.push(saved.id);
        }
        await tx.caseFile.updateMany({ where: { caseId: row.caseId, id: { in: row.stampedFileIds as string[] } }, data: { retiredAt: new Date() } });
        await tx.caseSealRequest.update({ where: { id }, data: { status: 'STAMPED', stampedBy: this.actor.userId, stampedAt: new Date(), stampedFileIds: ids, version: { increment: 1 } } });
        if (row.contract.status === 'PENDING_SIGN') await tx.contract.update({ where: { id: row.contractId }, data: { status: 'SIGNED', version: { increment: 1 }, updatedBy: this.actor.userId } });
        await tx.case.update({ where: { id: row.caseId }, data: { version: { increment: 1 }, updatedBy: this.actor.userId } });
        await tx.operationLog.create({ data: { userId: this.actor.userId, action: 'CASE_CONTRACT_STAMPED', targetType: 'CASE_SEAL', targetId: id,
          newValues: JSON.stringify({ contractNo: row.contract.contractNo, fileIds: ids, signedAmount: row.contract.amount.toFixed(2) }) } });
        await tx.notification.create({ data: { userId: row.submittedBy, type: 'TASK', title: '案件合同已盖章', content: row.contract.contractNo, relatedId: id, relatedType: 'CASE_SEAL', routeUrl: '/cases', deduplicationKey: `case-stamped:${id}:${row.registrationId}` } });
        await notifyDeliveryChange(tx, row.submittedBy, row.caseId);
        return { saved: true };
      });
    } catch (e) { cleanAttachments(files); throw e; }
  }
  async file(id: string, fileId: string) {
    const row = await this.access(id);
    const snapshot = row.snapshot as { files?: SealOriginal[] };
    const print = snapshot.files?.find(file => file.id === fileId && file.worksheetId);
    if (print) {
      const attachment = await this.db.collabAttachment.findFirst({ where: { id: fileId, tableId: print.worksheetId } });
      check(attachment && path.basename(attachment.storageKey) === attachment.storageKey, '打印版合同不存在', 404);
      const buffer = await fs.readFile(path.join(process.cwd(), 'var/storage/collaboration', attachment.storageKey));
      return { fileName: attachment.name, fileType: attachment.mimeType, base64: buffer.toString('base64') };
    }
    const file = await this.db.caseFile.findFirst({ where: { id: fileId, caseId: row.caseId } });
    check(file && ['合同附件', '审定合同'].includes(file.category ?? '') && ([...(snapshot.files || []).map(f => f.id), ...row.stampedFileIds as string[]].includes(fileId) || !!file.retiredAt), '文件不属于此盖章待办', 404);
    check(file && path.basename(file.filePath) === file.filePath, '文件不存在', 404);
    const buffer = await fs.readFile(path.join(process.cwd(), 'var/storage/case-files', file.filePath));
    return { fileName: file.fileName, fileType: file.fileType, base64: buffer.toString('base64') };
  }
}
