import { approvalContractAmount, recordedContractAmount, registeredAgencyFee, registrationContractAmount } from './registration-fee';
import { assertNoContractFinancialObligations } from '../contract/contract-amount-correction';
import fs from 'node:fs/promises';
import path from 'node:path';
import { Prisma, PrismaClient, CaseRegistration } from '@prisma/client';
import { AuthorizationContext } from '../authorization/authorization-service';
import { AuthorizationContextLoader } from '../authorization/authorization-context-loader';
import { effectiveUserRoleWhere } from '../authorization/effective-user-role';
import { check } from '../../domain/workflow/schema';
import { assertExactKeys } from '../../domain/master-data/master-data-validation';
import { allocateRegistrationNumber, lockContractNumbers, validateRegistrationNumber } from './registration-number';
import { prepareAttachments, persistAttachments, cleanAttachments } from './case-intake';
import { notifyDeliveryChange } from '../collaboration/delivery-change';

type DB = PrismaClient | Prisma.TransactionClient;
const sealPermissionRole: Prisma.RoleWhereInput = {
  permissions: { some: { permission: { code: 'case.seal.manage', status: 'ENABLED' } } },
};

export async function sealReviewers(db: DB) {
  const active = effectiveUserRoleWhere();
  const users = await db.user.findMany({
    where: { status: 'ENABLED', userRoles: {
      some: { ...active, role: { status: 'ENABLED', ...sealPermissionRole } },
      none: { ...active, role: { status: 'ENABLED', code: { in: ['SYSTEM_ADMIN', 'SYSTEM_SUPER_ADMIN'] } } },
    } },
    select: { id: true, username: true, employee: { select: { name: true } } },
    orderBy: { username: 'asc' },
  });
  return users.map(u => ({ id: u.id, label: `${u.employee?.name || u.username}（${u.username}）` }));
}

export async function createSealRequest(tx: Prisma.TransactionClient, request: CaseRegistration, actorId: string) {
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
  const approvedAmount = approvalContractAmount(workflow.content).amount ?? registrationContractAmount(intake, row.fee);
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
  const snapshot = { registration: workflow.content, intake, caseNo: row.caseNo, title: row.title,
    files: row.files.map(f => ({ id: f.id, fileName: f.fileName, fileSize: f.fileSize, category: f.category })) };
  const existing = await tx.caseSealRequest.findUnique({ where: { caseId: row.id } });
  check(!existing || existing.status === 'RECALLED', '该案件已有有效的盖章待办', 409);
  const data = { registrationId: request.id, assigneeId: request.sealReviewerId, submittedBy: request.submittedBy,
    snapshot: snapshot as Prisma.InputJsonValue, status: 'PENDING' };
  const task = await tx.caseSealRequest.upsert({ where: { caseId: row.id },
    create: { caseId: row.id, contractId: contract.id, ...data },
    update: { ...data, version: { increment: 1 } } });
  if (existing) await tx.operationLog.create({ data: { userId: actorId, action: 'CASE_SEAL_REISSUED', targetType: 'CASE_SEAL', targetId: task.id,
    oldValues: JSON.stringify(existing), newValues: JSON.stringify({ registrationId: request.id, snapshot, status: 'PENDING' }) } });
  await tx.notification.create({ data: { userId: request.sealReviewerId, type: 'TASK', title: '案件合同待核对盖章',
    content: `${row.caseNo} · ${contract.contractNo}`, relatedId: task.id, relatedType: 'CASE_SEAL',
    routeUrl: `/case-seals?request=${task.id}`, deduplicationKey: `case-seal:${task.id}:${request.id}` } });
  await tx.operationLog.create({ data: { userId: actorId, action: 'CASE_CONTRACT_ISSUED', targetType: 'CASE', targetId: row.id,
    newValues: JSON.stringify({ contractId: contract.id, contractNo: contract.contractNo, sealRequestId: task.id }) } });
}

function sealAmounts(snapshot: Prisma.JsonValue) {
  const saved = snapshot && typeof snapshot === 'object' && !Array.isArray(snapshot) ? snapshot : {};
  const approval = approvalContractAmount(saved.registration ?? null);
  return { ...approval, amount: approval.amount ?? registeredAgencyFee(saved.intake) };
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
    const approved = sealAmounts(row.snapshot);
    const changes = await this.db.operationLog.findMany({ where: { targetId: id, targetType: 'CASE_SEAL' }, orderBy: { createdAt: 'asc' }, select: { action: true, oldValues: true, newValues: true, createdAt: true } });
    const retiredFiles = await this.db.caseFile.findMany({
      where: { caseId: row.caseId, category: '合同附件', retiredAt: { not: null } },
      select: { id: true, fileName: true, fileType: true, retiredAt: true },
    });
    const stampedIds = new Set([...(row.stampedFileIds as string[]), ...retiredFiles.map(file => file.id)]);
    const snapshot = row.snapshot as {files?: {id: string; fileName: string; category?: string}[]};
    const originals = (snapshot.files ?? []).filter(file =>
      (!file.category || file.category === '合同附件') && !stampedIds.has(file.id));
    return { id: row.id, caseId: row.caseId, version: row.version, status: row.status, canCorrectNumber: row.status === 'PENDING' && row.contract.status === 'PENDING_SIGN', canChangeAttachments: row.status === 'STAMPED' && ['ACCEPTED','PROCESSING'].includes(row.case.status), contractNo: row.contract.contractNo, snapshot: { ...snapshot, files: originals },
      approvedAmount: approved.amount?.toFixed(2) ?? null, contractAmount: row.contract.amount.toFixed(2), zeroAmountReason: approved.zeroReason,
      retiredFiles,
      stampedAt: row.stampedAt, stampedFiles: await this.db.caseFile.findMany({ where: { caseId: row.caseId, id: { in: row.stampedFileIds as string[] } }, select: { id: true, fileName: true, fileType: true } }), changes };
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
      const used = await tx.contract.findUnique({ where: { contractNo: number } });
      const reserved = await tx.caseContractNumber.findUnique({ where: { number } });
      check(!used && (!reserved || reserved.caseId === row.caseId), '该合同编号已使用或已保留，不能重复使用', 409);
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
  async stamp(id: string, input: { version: number; attachments: unknown; signedAmount?: string; amountReason?: string }) {
    assertExactKeys(input, ['version', 'attachments', 'signedAmount', 'amountReason']);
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
        const amount = recordedContractAmount(input.signedAmount);
        check(amount, '请填写签署合同约定的实际金额');
        const approved = sealAmounts(row.snapshot);
        const amountReason = typeof input.amountReason === 'string' ? input.amountReason.trim() : '';
        check(amountReason.length <= 300, '金额核对说明最多 300 字');
        const differs = !row.contract.amount.eq(amount) || (approved.amount !== null && !approved.amount.eq(amount));
        if (differs || (amount.isZero() && !approved.zeroReason)) {
          check(amountReason, '请填写金额差异或签署金额为零的核对说明');
        }
        if (!row.contract.amount.eq(amount)) {
          check(row.contract.status === 'PENDING_SIGN' && row.contract.receivedAmount.isZero(),
            '请先通过合同金额更正或变更流程处理已签署合同', 409);
          await assertNoContractFinancialObligations(tx, row.contractId);
          await tx.operationLog.create({ data: { userId: this.actor.userId, targetType: 'CONTRACT', targetId: row.contractId,
            action: 'CONTRACT_AMOUNT_VERIFIED_AT_SEAL', oldValues: JSON.stringify({ amount: row.contract.amount.toFixed(2) }),
            newValues: JSON.stringify({ amount: amount.toFixed(2), approvedAmount: approved.amount?.toFixed(2), reason: amountReason, sealId: id }),
          } });
        }
        const ids: string[] = [];
        for (const file of files) {
          const saved = await tx.caseFile.create({ data: { caseId: row.caseId, fileName: file.fileName, fileType: file.fileType,
            fileSize: file.buffer.length, filePath: file.filePath, category: '合同附件', uploadedBy: this.actor.userId } });
          ids.push(saved.id);
        }
        await tx.caseFile.updateMany({ where: { caseId: row.caseId, id: { in: row.stampedFileIds as string[] } }, data: { retiredAt: new Date() } });
        await tx.caseSealRequest.update({ where: { id }, data: { status: 'STAMPED', stampedBy: this.actor.userId, stampedAt: new Date(), stampedFileIds: ids, version: { increment: 1 } } });
        if (row.contract.status === 'PENDING_SIGN') await tx.contract.update({ where: { id: row.contractId }, data: { amount, status: 'SIGNED', version: { increment: 1 }, updatedBy: this.actor.userId } });
        await tx.case.update({ where: { id: row.caseId }, data: { version: { increment: 1 }, updatedBy: this.actor.userId } });
        await tx.operationLog.create({ data: { userId: this.actor.userId, action: 'CASE_CONTRACT_STAMPED', targetType: 'CASE_SEAL', targetId: id,
          newValues: JSON.stringify({ contractNo: row.contract.contractNo, fileIds: ids, signedAmount: amount.toFixed(2),
            approvedAmount: approved.amount?.toFixed(2), amountReason: amountReason || approved.zeroReason }) } });
        await tx.notification.create({ data: { userId: row.submittedBy, type: 'TASK', title: '案件合同已盖章', content: row.contract.contractNo, relatedId: id, relatedType: 'CASE_SEAL', routeUrl: '/cases', deduplicationKey: `case-stamped:${id}:${row.registrationId}` } });
        await notifyDeliveryChange(tx, row.submittedBy, row.caseId);
        return { saved: true };
      });
    } catch (e) { cleanAttachments(files); throw e; }
  }
  async file(id: string, fileId: string) {
    const row = await this.access(id);
    const snapshot = row.snapshot as { files?: { id: string }[] };
    const file = await this.db.caseFile.findFirst({ where: { id: fileId, caseId: row.caseId } });
    check([...(snapshot.files || []).map(f => f.id), ...row.stampedFileIds as string[]].includes(fileId) || !!file?.retiredAt, '文件不属于此盖章待办', 404);
    check(file && path.basename(file.filePath) === file.filePath, '文件不存在', 404);
    const buffer = await fs.readFile(path.join(process.cwd(), 'var/storage/case-files', file.filePath));
    return { fileName: file.fileName, fileType: file.fileType, base64: buffer.toString('base64') };
  }
}
