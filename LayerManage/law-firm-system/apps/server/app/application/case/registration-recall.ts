import { registrationLifecycleBlockers } from './registration-lifecycle-blockers';
import { Prisma, PrismaClient } from '@prisma/client';
import { AuthorizationContext } from '../authorization/authorization-service';
import { AuthorizationContextLoader } from '../authorization/authorization-context-loader';
import { CollaborationService } from '../collaboration/collaboration-service';
import { worksheetContext } from '../collaboration/worksheet-business-grants';
import { notifyDeliveryChange } from '../collaboration/delivery-change';
import { isCaseRegistrar } from './registration-policy';
import { check } from '../../domain/workflow/schema';
import { assertExactKeys } from '../../domain/master-data/master-data-validation';

type DB = PrismaClient | Prisma.TransactionClient;

export async function registrationRecallBlock(db: DB, caseId: string) {
  const row = await db.case.findUniqueOrThrow({ where: { id: caseId }, include: { contract: true } });
  if (row.deletedAt || !['ACCEPTED', 'PROCESSING'].includes(row.status)) return '仅可撤销已受理或办理中的案件登记审批。';
  if (row.contract && !['PENDING_SIGN', 'SIGNED', 'EFFECTIVE'].includes(row.contract.status)) return '关联合同已作废或终止，请先核对合同处理记录。';
  const links: Prisma.PaymentWhereInput[] = [{ caseId }, { financeTask: { caseId } }, ...(row.contractId ? [{ contractId: row.contractId }] : [])];
  if (row.contract?.receivedAmount.gt(0) || await db.payment.count({ where: { AND: [{ OR: links }, { OR: [{ confirmedAt: { not: null } }, { status: { in: ['CONFIRMED', 'REFUNDED', 'VOIDED'] } }, { invoiceStatus: 'ISSUED' }] }] } }))
    return '已有确认到账、冲销或开票历史，不能直接撤销登记审批；请先由财务核对后续处理。';
  if (row.contractId && await db.invoiceRequest.count({ where: { contractId: row.contractId, OR: [{ status: { in: ['APPROVED', 'COMPLETED'] } }, { completedAt: { not: null } }] } }))
    return '已有批准或完成的开票申请，不能直接撤销登记审批。';
  if (row.contractId && await db.refundRequest.count({ where: { contractId: row.contractId, OR: [{ status: { notIn: ['REJECTED', 'CANCELLED'] } }, { executedAt: { not: null } }, { paidAt: { not: null } }, { actualAmount: { gt: 0 } }] } }))
    return '已有退费业务，不能直接撤销登记审批。';
  if (await db.caseSettlement.count({ where: { caseId } }) || await db.costEntry.count({ where: { caseId, deletedAt: null } }))
    return '已有案件结算或费用，请先处理关联业务后再撤销审批。';
  const references = await registrationLifecycleBlockers(db, caseId);
  if (references.length) return references.map(r => `「${r.tableName}」：${r.reason}（记录 ${r.recordId}）`).join('；');
  return null;
}

/** Capabilities are recomputed from the designated reviewer's current roles and row scope. */
export async function registrationRecallInfo(db: PrismaClient, actor: AuthorizationContext, workflowId: string) {
  const request = await db.caseRegistration.findUnique({ where: { workflowInstanceId: workflowId }, include: { workflow: true } });
  if (!request || request.status !== 'APPROVED' || request.workflow?.status !== 'APPROVED') return null;
  const fresh = await new AuthorizationContextLoader(db).load(actor.userId);
  if (request.submittedBy === fresh.userId || request.reviewerId !== fresh.userId || !fresh.permissionCodes.includes('approval.read') || !await isCaseRegistrar(db, fresh)) return null;
  try {
    const scoped = await worksheetContext(db, fresh, request.tableId);
    await new CollaborationService(db, scoped).record(request.tableId, request.caseId);
  } catch (error) {
    if ([403, 404].includes((error as { status?: number }).status ?? 0)) return null;
    throw error;
  }
  return { tableId: request.tableId, caseId: request.caseId, registrationId: request.id, version: request.workflow.version,
    blockedReason: await registrationRecallBlock(db, request.caseId), relatedRecords: await registrationLifecycleBlockers(db, request.caseId) };
}

export class RegistrationRecallService {
  constructor(readonly db: PrismaClient, readonly actor: AuthorizationContext) {}
  async recall(tableId: string, caseId: string, input: { registrationId: string; version: number; reason: string }) {
    assertExactKeys(input, ['registrationId', 'version', 'reason']);
    check(typeof input.registrationId === 'string' && Number.isInteger(input.version) && typeof input.reason === 'string' && input.reason.trim().length > 0 && input.reason.length <= 500, '请填写撤销审批原因，并刷新后重试');
    return this.db.$transaction(async tx => {
      const initial = await tx.case.findUnique({ where: { id: caseId }, include: { financeTask: { select: { id: true } } } });
      check(initial, '案件不存在', 404);
      // Finance writers serialize on contract/task before touching receipt rows and case FKs.
      if (initial.contractId) await tx.$queryRaw`SELECT id FROM contract WHERE id=${initial.contractId} FOR UPDATE`;
      if (initial.financeTask) await tx.$queryRaw`SELECT id FROM case_finance_task WHERE id=${initial.financeTask.id} FOR UPDATE`;
      await tx.$queryRaw`SELECT id FROM "case" WHERE id=${caseId} FOR UPDATE`;
      const row = await tx.case.findUniqueOrThrow({ where: { id: caseId } });
      check(row.contractId === initial.contractId, '案件关联合同已变化，请刷新后重试', 409);
      const request = await tx.caseRegistration.findFirst({ where: { id: input.registrationId, caseId, tableId }, include: { workflow: true } });
      check(request?.workflow, '登记审批记录不存在', 404);
      const fresh = await new AuthorizationContextLoader(tx).load(this.actor.userId);
      check(request.reviewerId === fresh.userId && request.submittedBy !== fresh.userId && fresh.permissionCodes.includes('approval.read') && await isCaseRegistrar(tx, fresh), '仅本次登记审批的案件管理员可以撤销通过', 403);
      const scoped = await worksheetContext(tx, fresh, tableId);
      await new CollaborationService(this.db, scoped).record(tableId, caseId);
      // A replay is harmless only while this exact registration remains the latest one.
      const latest = await tx.caseRegistration.findFirst({ where: { caseId }, orderBy: [{ createdAt: 'desc' }, { id: 'desc' }] });
      check(latest?.id === request.id, '案件已有新的登记申请，请刷新后核对', 409);
      if (request.status === 'REVOKED' && request.workflow.status === 'REVOKED') return { saved: true };
      check(request.status === 'APPROVED' && request.workflow.status === 'APPROVED' && request.workflow.version === input.version, '审批状态已变化，请刷新后操作', 409);
      const blocked = await registrationRecallBlock(tx, caseId);
      check(!blocked, blocked || '', 409);
      const seal = await tx.caseSealRequest.findUnique({ where: { caseId } });
      if (seal) {
        await tx.caseSealRequest.update({ where: { id: seal.id }, data: { status: 'RECALLED', version: { increment: 1 } } });
        await tx.operationLog.create({ data: { userId: fresh.userId, targetType: 'CASE_SEAL', targetId: seal.id, action: 'CASE_REGISTRATION_RECALLED',
          oldValues: JSON.stringify(seal), newValues: JSON.stringify({ status: 'RECALLED', reason: input.reason.trim(), registrationId: request.id }) } });
      }
      await tx.caseRegistration.update({ where: { id: request.id }, data: { status: 'REVOKED' } });
      await tx.workflowInstance.update({ where: { id: request.workflow.id }, data: { status: 'REVOKED', version: { increment: 1 }, syncStatus: 'SYNCED' } });
      await tx.workflowLog.create({ data: { instanceId: request.workflow.id, nodeId: request.workflow.currentNode, actorId: fresh.userId,
        action: 'REVOKE_APPROVAL', remark: input.reason.trim(), changes: { fromStatus: 'APPROVED', toStatus: 'REVOKED' } } });
      await tx.case.update({ where: { id: caseId }, data: { status: 'PENDING', version: { increment: 1 }, updatedBy: fresh.userId } });
      await tx.operationLog.create({ data: { userId: fresh.userId, action: 'CASE_REGISTRATION_RECALLED', targetType: 'CASE', targetId: caseId,
        oldValues: JSON.stringify({ status: row.status, registrationId: request.id, caseNo: row.caseNo }),
        newValues: JSON.stringify({ status: 'PENDING', reason: input.reason.trim(), financeTaskId: initial.financeTask?.id ?? null }) } });
      // Notifications remain historical but cannot lead to a live finance/seal task.
      await tx.notification.updateMany({ where: { OR: [
        ...(initial.financeTask ? [{ relatedType: 'CASE_FINANCE', relatedId: initial.financeTask.id }] : []),
        ...(seal ? [{ relatedType: 'CASE_SEAL', relatedId: seal.id }] : []),
      ] }, data: { isRead: true } });
      await tx.notification.create({ data: { userId: request.submittedBy, type: 'TASK', title: '案件登记审批已撤销，请修改后重新提交', content: `${row.caseNo}：${input.reason.trim()}`,
        relatedId: caseId, relatedType: 'CASE', routeUrl: `/cases?table=${encodeURIComponent(tableId)}&record=${encodeURIComponent(caseId)}`, deduplicationKey: `case-recall:${request.id}` } });
      await notifyDeliveryChange(tx, fresh.userId, caseId);
      return { saved: true };
    }, { timeout: 30000 });
  }
}
