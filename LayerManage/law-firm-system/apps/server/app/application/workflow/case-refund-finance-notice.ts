import { PrismaClient } from '@prisma/client';
import { AuthorizationContextLoader } from '../authorization/authorization-context-loader';
import { AuthorizationService } from '../authorization/authorization-service';
import { DataScopeService } from '../authorization/data-scope-service';
import { buildFinancialRecordScopeWhere } from '../finance/financial-record-scope';

export async function notifyApprovedCaseRefunds(db: PrismaClient) {
  const pending = await db.$queryRaw<{ id: string }[]>`
    SELECT i.id FROM workflow_instance i
    JOIN collab_record r ON r.id=i."caseRefundRecordId" AND r.version=i."caseRefundVersion" AND NOT r.archived
    JOIN refund_request f ON f."sourceRecordId"=r.id AND f.status='PENDING'
    WHERE i.status='APPROVED' AND i."syncStatus"='NONE'
      AND NOT EXISTS (SELECT 1 FROM workflow_instance x WHERE x."caseRefundRecordId"=r.id AND x.status='PENDING')
    ORDER BY i."finishedAt" LIMIT 20`;
  if (!pending.length) return;
  const candidates = await db.user.findMany({
    where: { status: 'ENABLED', OR: [{ lockedUntil: null }, { lockedUntil: { lte: new Date() } }], employee: { type: 'FINANCE', deletedAt: null, status: { not: 'LEAVED' } } },
    select: { id: true },
  });
  if (!candidates.length) return;
  for (const item of pending) {
    await db.$transaction(async tx => {
      await tx.$queryRaw`SELECT id FROM workflow_instance WHERE id=${item.id} FOR UPDATE`;
      const approval = await tx.workflowInstance.findFirst({
        where: { id: item.id, status: 'APPROVED', syncStatus: 'NONE' },
        select: { caseRefundRecordId: true, caseRefundVersion: true },
      });
      if (!approval?.caseRefundRecordId) return;
      const refund = await tx.refundRequest.findUnique({ where: { sourceRecordId: approval.caseRefundRecordId } });
      if (!refund || refund.status !== 'PENDING') return;
      await tx.$queryRaw`SELECT id FROM contract WHERE id=${refund.contractId} AND "deletedAt" IS NULL FOR UPDATE`;
      if (!await tx.refundRequest.count({ where: { id: refund.id, status: 'PENDING',
        contract: { deletedAt: null }, sourceRecord: {
          archived: false, version: approval.caseRefundVersion ?? undefined,
          table: { archived: false }, lifecycleLink: { kind: 'CASE_REFUNDS', status: 'OPEN', case: { deletedAt: null, contractId: refund.contractId },
            parent: { archived: false, lifecycleLink: { status: 'REFUND_REQUIRED' } } },
        } } }) || await tx.workflowInstance.count({ where: { caseRefundRecordId: approval.caseRefundRecordId, status: 'PENDING' } })) return;
      let delivered = false;
      const authorization = new AuthorizationService(new DataScopeService(tx));
      for (const user of candidates) {
        const context = await new AuthorizationContextLoader(tx).load(user.id);
        if (!context.permissionCodes.includes('refund.read')) continue;
        const readScope = await buildFinancialRecordScopeWhere(tx, authorization, context, 'refund.read', 'refund');
        const actions = (['refund.approve', 'refund.execute'] as const).filter(code => context.permissionCodes.includes(code));
        const actionScopes = await Promise.all(actions.map(code => buildFinancialRecordScopeWhere(tx, authorization, context, code, 'refund')));
        if (!actionScopes.length) continue;
        const actionScope = actionScopes.some(scope => Object.keys(scope).length === 0) ? {} : { OR: actionScopes };
        if (!await tx.refundRequest.count({ where: { id: refund.id, AND: [readScope, actionScope] } })) continue;
        const deduplicationKey = `case-refund-finance:${item.id}:${user.id}`;
        await tx.notification.upsert({ where: { deduplicationKey }, update: {}, create: {
          deduplicationKey, userId: user.id, type: 'TASK', relatedId: refund.id, relatedType: 'CASE_REFUND_FINANCE',
          title: '案件退费审批已通过，请办理财务退费', content: refund.requestNo,
          routeUrl: `/refunds/${encodeURIComponent(refund.id)}`,
        } });
        delivered = true;
      }
      if (delivered) await tx.workflowInstance.update({ where: { id: item.id }, data: { syncStatus: 'SYNCED' } });
    }, { timeout: 30000 });
  }
}
