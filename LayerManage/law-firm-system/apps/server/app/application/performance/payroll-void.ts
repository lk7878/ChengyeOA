import { Prisma, type PrismaClient } from '@prisma/client';
import { createHash } from 'node:crypto';
import { validateApprovalFile } from '../../domain/approval/approval-file-validation';
import { assertExactKeys, normalizeRequiredText, normalizeVersion } from '../../domain/master-data/master-data-validation';
import { check } from '../../domain/workflow/schema';
import { AuthorizationContextLoader } from '../authorization/authorization-context-loader';
import { AuthorizationService, type AuthorizationContext } from '../authorization/authorization-service';
import { object } from '../collaboration/collaboration-policy';
import { requirePayrollManagement } from './payroll-access';
import { SettlementService } from './settlement-service';

import { lockPayrollBatch, payrollVoidBlocksPayment } from './payroll-batch-lock';

const correctionBatchInclude = {
  attachment: true,
  hrBonuses: true,
  hrBonusImport: true,
  disbursement: { select: { batchId: true } },
  workflow: { select: { id: true, status: true, applicantId: true } },
  instance: { select: { id: true, status: true, applicantId: true } },
  caseSettlements: {
    select: { id: true, status: true, policyId: true, snapshot: true, adjustments: { select: { id: true, status: true } } },
  },
  casePayAdjustments: {
    select: { id: true, status: true, directorId: true, settlementId: true, settlement: { select: { policyId: true } } },
  },
} as const;

type CorrectionBatch = Prisma.PayrollBatchGetPayload<{ include: typeof correctionBatchInclude }>;

async function lockBatchSettlements(tx: Prisma.TransactionClient, batch: CorrectionBatch) {
  const parents = [...new Set([...batch.caseSettlements.map(row => row.id), ...batch.casePayAdjustments.map(row => row.settlementId)])].sort();
  for (const id of parents) await tx.$queryRaw`SELECT id FROM case_settlement WHERE id = ${id} FOR UPDATE`;
  return tx.payrollBatch.findUniqueOrThrow({ where: { id: batch.id }, include: correctionBatchInclude });
}

function verifyApprovalAndPaymentState(batch: CorrectionBatch) {
  const approval = batch.workflow ?? batch.instance;
  check(approval?.status === 'APPROVED' && approval.applicantId === batch.ownerUserId, '仅可作废本人已审批的工资批次', 409);
  check(!batch.disbursement && batch.hrBonuses.every(row => row.status === 'IN_PAYROLL') && batch.caseSettlements.every(row => row.status === 'IN_PAYROLL') &&
    batch.casePayAdjustments.every(row => row.status === 'IN_PAYROLL'),
  '该批次已有发放登记或入薪记录状态已变化', 409);
  const includedAdjustments = new Set(batch.casePayAdjustments.map(row => row.id));
  check(batch.caseSettlements.every(row => row.adjustments.every(item => item.status === 'RETURNED' || includedAdjustments.has(item.id))),
    '该批次的案件另有绩效调整正在办理或已发放，请先核对调整记录', 409);
}

async function verifyFinanceScope(db: PrismaClient, tx: Prisma.TransactionClient, actor: AuthorizationContext, batch: CorrectionBatch) {
  const { finance } = await new SettlementService(db, actor).rights(tx);
  check(batch.hrBonuses.every(row => row.financeUserId === actor.userId) && batch.caseSettlements.every(row => finance.includes(row.policyId)) &&
    batch.casePayAdjustments.every(row => finance.includes(row.settlement.policyId)),
  '需要拥有原批次全部入薪记录的财务授权', 403);
}

async function getReviewers(tx: Prisma.TransactionClient, batch: CorrectionBatch) {
  const directors = [...new Set([
    ...batch.caseSettlements.map(row => object(row.snapshot).directorId),
    ...batch.casePayAdjustments.map(row => row.directorId),
  ])];
  const signed = batch.workflowInstanceId
    ? (await tx.workflowTask.findMany({ where: { instanceId: batch.workflowInstanceId, status: 'APPROVED' },
        select: { assigneeId: true } })).map(task => task.assigneeId)
    : (await tx.approvalTask.findMany({ where: { instanceId: batch.instanceId!, status: 'APPROVED' },
        select: { processedBy: true } })).flatMap(task => task.processedBy ? [task.processedBy] : []);
  const reviewerIds = directors.length
    ? directors.filter((id): id is string => typeof id === 'string' && signed.includes(id))
    : [...new Set(signed.filter(id => id !== batch.ownerUserId))];
  check(reviewerIds.length && (!directors.length || reviewerIds.length === directors.length) && !reviewerIds.includes(batch.ownerUserId),
    '原工资批次缺少独立审核人或既定主任的通过记录', 409);
  const enabled = await tx.user.count({ where: { id: { in: reviewerIds }, status: 'ENABLED' } });
  check(enabled === reviewerIds.length, '原审批人账号已不可用，请联系管理员处理', 409);
  const loader = new AuthorizationContextLoader(tx);
  const contexts = await Promise.all(reviewerIds.map(id => loader.load(id)));
  check(contexts.every(context => context.permissionCodes.includes('approval.read') && context.permissionCodes.includes('approval.process')),
    '原审批人须具备查看及办理审批的权限', 409);
  return reviewerIds;
}

async function cleanWorkbook(tx: Prisma.TransactionClient, batch: CorrectionBatch) {
  let file = batch.attachment;
  if (batch.hrBonusImport && !batch.hrBonusImport.releasedAt) {
    check(batch.hrBonusImport.resultAttachmentId === file.id && batch.hrBonuses.length, '人事奖金入薪快照不一致', 409);
    const source = await tx.approvalAttachment.findFirst({ where: { id: batch.hrBonusImport.sourceAttachmentId, ownerUserId: batch.ownerUserId } });
    check(source, '人事奖金入薪前的工资草稿不可用', 409);
    file = source;
  }
  if (!batch.caseSettlements.length && !batch.casePayAdjustments.length) return file;
  const imported = await tx.operationLog.findFirst({
    where: { targetId: batch.id, targetType: 'CASE_PERFORMANCE', action: 'CASE_PAY_PAYROLL' },
    orderBy: [{ createdAt: 'desc' }, { id: 'desc' }], select: { newValues: true },
  });
  const detail = object(JSON.parse(imported?.newValues ?? '{}'));
  check(file.sourceId && detail.attachmentId === file.id && detail.sourceAttachmentId === file.sourceId,
    '无法核对入薪前的原始工资表，请联系管理员核对', 409);
  const source = await tx.approvalAttachment.findFirst({ where: { id: file.sourceId, ownerUserId: batch.ownerUserId } });
  check(source, '入薪前的原始工资表不可用', 409);
  return source;
}

function voidAudit(tx: Prisma.TransactionClient, actor: AuthorizationContext, batchId: string, action: string, detail: object) {
  return tx.operationLog.create({ data: {
    userId: actor.userId, targetType: 'PAYROLL_BATCH', targetId: batchId, action, newValues: JSON.stringify(detail),
  } });
}

export class PayrollVoidService {
  private readonly auth = new AuthorizationService();
  constructor(private readonly db: PrismaClient, private readonly actor: AuthorizationContext) {}

  async submit(id: string, input: unknown) {
    requirePayrollManagement(this.actor);
    assertExactKeys(input, ['version', 'reason', 'confirmedUnpaid']);
    const version = normalizeVersion(input.version);
    const reason = normalizeRequiredText(input.reason, 1, 300);
    check(input.confirmedUnpaid === true, '请先核对并确认原批次实际未发放');
    return this.db.$transaction(async tx => {
      await lockPayrollBatch(tx, id);
      const actor = await new AuthorizationContextLoader(tx).load(this.actor.userId);
      requirePayrollManagement(actor);
      const batch = await tx.payrollBatch.findFirst({
        where: { id, ownerUserId: actor.userId }, include: correctionBatchInclude,
      });
      check(batch, '工资批次不存在或不可访问', 404);
      check(batch.version === version && !await payrollVoidBlocksPayment(tx, id), '工资批次已有作废流程或版本已变化', 409);
      const locked = await lockBatchSettlements(tx, batch);
      verifyApprovalAndPaymentState(locked);
      await verifyFinanceScope(this.db, tx, actor, locked);
      const reviewerIds = await getReviewers(tx, locked);
      await cleanWorkbook(tx, locked);
      const request = await tx.payrollVoidRequest.create({ data: {
        batchId: id, requesterId: actor.userId, reason, reviewerIds, approvedBy: [],
      } });
      await tx.payrollBatch.update({ where: { id }, data: { version: { increment: 1 } } });
      await voidAudit(tx, actor, id, 'PAYROLL_VOID_REQUEST', { requestId: request.id, reason, reviewerIds, confirmedUnpaid: true });
      return { id: request.id };
    }, { timeout: 30000 });
  }

  async assigned() {
    this.auth.requireAction(this.actor, 'approval.read');
    this.auth.requireAction(this.actor, 'approval.process');
    const rows = await this.db.payrollVoidRequest.findMany({
      where: { reviewerIds: { has: this.actor.userId }, status: 'PENDING' },
      include: { batch: { select: { title: true, period: true, workflowInstanceId: true } } },
      orderBy: { createdAt: 'asc' },
    });
    const users = await this.db.user.findMany({
      where: { id: { in: [...new Set(rows.map(row => row.requesterId))] } },
      select: { id: true, username: true, employee: { select: { name: true } } },
    });
    const names = new Map(users.map(user => [user.id, user.employee?.name ?? user.username]));
    return rows.map(row => ({
      id: row.id, version: row.version, title: row.batch.title, period: row.batch.period, reason: row.reason,
      originalApprovalId: row.batch.workflowInstanceId, requestedBy: names.get(row.requesterId),
      createdAt: row.createdAt, signed: row.approvedBy.length, required: row.reviewerIds.length,
      canReview: !row.approvedBy.includes(this.actor.userId),
    }));
  }

  async decide(id: string, input: unknown) {
    assertExactKeys(input, ['version', 'action', 'reason', 'confirmedUnpaid']);
    const version = normalizeVersion(input.version);
    const action = input.action;
    check(action === 'approve' || action === 'reject' || action === 'withdraw', '未知工资作废操作');
    const reason = action === 'reject' ? normalizeRequiredText(input.reason, 1, 300) : undefined;
    if (action === 'approve') check(input.confirmedUnpaid === true, '请核对并确认原批次实际未发放');
    return this.db.$transaction(async tx => {
      const userId = this.actor.userId;
      const visible = action === 'withdraw' ? { requesterId: userId } : { reviewerIds: { has: userId } };
      const link = await tx.payrollVoidRequest.findFirst({ where: { id, ...visible }, select: { batchId: true } });
      check(link, '作废申请不可访问', 404);
      await lockPayrollBatch(tx, link.batchId);
      const actor = await new AuthorizationContextLoader(tx).load(userId);
      if (action === 'withdraw') requirePayrollManagement(actor);
      else {
        this.auth.requireAction(actor, 'approval.read');
        this.auth.requireAction(actor, 'approval.process');
      }

      const request = await tx.payrollVoidRequest.findUniqueOrThrow({ where: { id } });
      check(request.status === 'PENDING' && request.version === version, '作废申请状态已更新，请刷新', 409);
      const decision = { decidedBy: actor.userId, decidedAt: new Date(), version: { increment: 1 } };
      if (action !== 'approve') {
        const status = action === 'withdraw' ? 'WITHDRAWN' : 'REJECTED';
        await tx.payrollVoidRequest.update({ where: { id }, data: { ...decision, status, decisionReason: reason } });
        await tx.payrollBatch.update({ where: { id: request.batchId }, data: { version: { increment: 1 } } });
        await voidAudit(tx, actor, request.batchId, 'PAYROLL_VOID_' + status, { requestId: id, reason });
        return { status };
      }
      check(request.requesterId !== actor.userId && !request.approvedBy.includes(actor.userId), '仅未签字的指定审批人可批准作废', 403);
      const batch = await tx.payrollBatch.findUniqueOrThrow({ where: { id: request.batchId }, include: correctionBatchInclude });
      const locked = await lockBatchSettlements(tx, batch);
      verifyApprovalAndPaymentState(locked);
      const requester = await new AuthorizationContextLoader(tx).load(request.requesterId);
      requirePayrollManagement(requester);
      await verifyFinanceScope(this.db, tx, requester, locked);

      const approvedBy = [...request.approvedBy, actor.userId];
      if (approvedBy.length < request.reviewerIds.length) {
        await tx.payrollVoidRequest.update({ where: { id }, data: { approvedBy, version: { increment: 1 } } });
        await voidAudit(tx, actor, batch.id, 'PAYROLL_VOID_SIGN', { requestId: id, confirmedUnpaid: true });
        return { status: 'PENDING' };
      }
      const source = await cleanWorkbook(tx, locked);
      check(createHash('sha256').update(source.bytes).digest('hex') === source.sha256, '原始工资表校验失败', 409);
      validateApprovalFile(source.fileName, source.bytes);
      const copy = await tx.approvalAttachment.create({ data: {
        ownerUserId: batch.ownerUserId, fileName: source.fileName, mimeType: source.mimeType,
        bytes: source.bytes, fileSize: source.fileSize, sha256: source.sha256, sourceId: source.id,
      } });
      const replacement = await tx.payrollBatch.create({ data: {
        ownerUserId: batch.ownerUserId, title: batch.title.slice(0, 192) + '（更正）',
        period: batch.period, attachmentId: copy.id,
      } });
      await tx.caseSettlement.updateMany({
        where: { payrollId: batch.id }, data: { payrollId: null, status: 'CONFIRMED', version: { increment: 1 } },
      });
      await tx.casePayAdjustment.updateMany({
        where: { payrollId: batch.id }, data: { payrollId: null, status: 'APPROVED', version: { increment: 1 } },
      });
      await tx.hrPayrollBonus.updateMany({ where: { payrollId: batch.id }, data: { payrollId: null, status: 'CONFIRMED', version: { increment: 1 } } });
      if (batch.hrBonusImport) await tx.payrollHrBonusImport.update({ where: { batchId: batch.id }, data: { releasedAt: new Date() } });
      await tx.payrollVoidRequest.update({
        where: { id }, data: { ...decision, status: 'APPROVED', replacementId: replacement.id, approvedBy },
      });
      await tx.payrollBatch.update({ where: { id: batch.id }, data: { version: { increment: 1 } } });
      await voidAudit(tx, actor, batch.id, 'PAYROLL_VOID_APPROVED', {
        requestId: id, replacementId: replacement.id, confirmedUnpaid: true, sourceAttachmentId: source.id,
        hrBonusIds: locked.hrBonuses.map(row => row.performanceId),
        settlementIds: locked.caseSettlements.map(row => row.id), adjustmentIds: locked.casePayAdjustments.map(row => row.id),
      });
      return { status: 'APPROVED', replacementId: replacement.id };
    }, { timeout: 30000 });
  }
}
