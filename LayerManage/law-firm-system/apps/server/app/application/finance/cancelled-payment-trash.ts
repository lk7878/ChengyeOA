import { Prisma, PrismaClient } from '@prisma/client';
import { AuthorizationContext, AuthorizationService } from '../authorization/authorization-service';
import { AuthorizationContextLoader } from '../authorization/authorization-context-loader';
import { DataScopeService } from '../authorization/data-scope-service';
import { notifyDeliveryChange } from '../collaboration/delivery-change';
import { assertExactKeys, normalizeRequiredText } from '../../domain/master-data/master-data-validation';
import { check } from '../../domain/workflow/schema';
import { PAYMENT_CONFIRMED, PAYMENT_VOIDED } from '../../domain/events/event-types';
import { paymentSourceActive } from './case-finance-scope';
import { buildFinancialRecordScopeWhere } from './financial-record-scope';

type DB = Prisma.TransactionClient;
export const CANCELLED_PAYMENT_PURGE = 'payment.cancelled.purge';
const pageSize = 20;
const cancelledWithoutFinancialHistory: Prisma.PaymentWhereInput = {
  status: 'CANCELLED', cancelledAt: { not: null },
  confirmedBy: null, confirmedAt: null, voidedBy: null, voidedAt: null,
  invoiceStatus: 'NOT_ISSUED', invoiceNo: null,
  refundRequests: { none: {} }, refundAllocations: { none: {} },
};
const noVouchers: Prisma.PaymentWhereInput = { voucherFiles: { equals: [] }, invoiceFiles: { equals: [] } };
const financeAuditActions = ['PAYMENT_CONFIRM', 'PAYMENT_VOID', 'PAYMENT_INVOICE_RECORDED'];

type Action = 'archive' | 'restore' | 'purge';
const auditAction: Record<Action, string> = {
  archive: 'PAYMENT_CANCELLED_ARCHIVE', restore: 'PAYMENT_CANCELLED_RESTORE', purge: 'PAYMENT_CANCELLED_PURGE',
};

async function ownReadablePayments(db: DB, actor: AuthorizationContext): Promise<Prisma.PaymentWhereInput | null> {
  if (!actor.permissionCodes.includes('payment.create') || !actor.permissionCodes.includes('payment.read')) return null;
  const readScope = await buildFinancialRecordScopeWhere(db, new AuthorizationService(new DataScopeService(db)), actor, 'payment.read', 'payment');
  return { createdBy: actor.userId, AND: [paymentSourceActive, readScope] };
}

async function purgeScope(db: DB, actor: AuthorizationContext): Promise<Prisma.PaymentWhereInput | null> {
  const grants = actor.grants.filter(g => g.permissionCode === CANCELLED_PAYMENT_PURGE && g.sourceType === 'SPECIAL_GRANT');
  if (!grants.length) return null;
  const grantee = { ...actor, grants };
  return buildFinancialRecordScopeWhere(db, new AuthorizationService(new DataScopeService(db)), grantee, CANCELLED_PAYMENT_PURGE, 'payment', true);
}

async function paymentHistoryIds(db: DB, ids: string[]) {
  if (!ids.length) return new Set<string>();
  const [logs, events] = await Promise.all([
    db.operationLog.findMany({
      where: { targetType: 'PAYMENT', targetId: { in: ids }, action: { in: financeAuditActions } },
      select: { targetId: true },
    }),
    db.eventLog.findMany({
      where: { objectType: 'PAYMENT', objectId: { in: ids }, eventType: { in: [PAYMENT_CONFIRMED, PAYMENT_VOIDED] } },
      select: { objectId: true },
    }),
  ]);
  return new Set([...logs.map(row => row.targetId), ...events.map(row => row.objectId)]);
}

async function referencedPaymentIds(db: DB, ids: string[]) {
  if (!ids.length) return new Set<string>();
  const [extensions, comments, events] = await Promise.all([
    db.collabExtension.findMany({ where: { recordId: { in: ids } }, select: { recordId: true } }),
    db.collabComment.findMany({ where: { recordId: { in: ids } }, select: { recordId: true } }),
    db.calendarEvent.findMany({ where: { recordId: { in: ids } }, select: { recordId: true } }),
  ]);
  return new Set([...extensions, ...comments, ...events].map(row => row.recordId));
}

export async function archivableCancelledPaymentVersions(db: DB, actor: AuthorizationContext, ids: string[]) {
  const scope = await ownReadablePayments(db, actor);
  if (!scope || !ids.length) return new Map<string, number>();
  const rows = await db.payment.findMany({
    where: { id: { in: ids }, deletedAt: null, AND: [scope, cancelledWithoutFinancialHistory] },
    select: { id: true, version: true },
  });
  const blocked = await paymentHistoryIds(db, rows.map(r => r.id));
  return new Map(rows.filter(row => !blocked.has(row.id)).map(row => [row.id, row.version]));
}

export class CancelledPaymentTrash {
  constructor(private readonly db: PrismaClient, private readonly actor: AuthorizationContext) {}

  async list(rawPage: unknown) {
    const page = Number(rawPage ?? 1);
    check(Number.isSafeInteger(page) && page > 0 && page <= 100000, '页码无效');
    const fresh = await new AuthorizationContextLoader(this.db).load(this.actor.userId);
    const own = await ownReadablePayments(this.db, fresh);
    if (!own) return { items: [], total: 0 };
    const where: Prisma.PaymentWhereInput = { status: 'CANCELLED', deletedAt: { not: null }, AND: [own] };
    const [items, total, permission] = await Promise.all([
      this.db.payment.findMany({ where, orderBy: [{ deletedAt: 'desc' }, { id: 'desc' }],
        skip: (page - 1) * pageSize, take: pageSize,
        select: { id: true, paymentNo: true, version: true, deletedAt: true },
      }),
      this.db.payment.count({ where }),
      purgeScope(this.db, fresh),
    ]);
    const permitted = permission && items.length ? await this.db.payment.findMany({
      where: { ...where, id: { in: items.map(item => item.id) }, AND: [own, permission, cancelledWithoutFinancialHistory, noVouchers] },
      select: { id: true },
    }) : [];
    const permittedIds = permitted.map(item => item.id);
    const [financeHistory, references] = await Promise.all([
      paymentHistoryIds(this.db, permittedIds), referencedPaymentIds(this.db, permittedIds),
    ]);
    const allowed = new Set(permittedIds.filter(id => !financeHistory.has(id) && !references.has(id)));
    return { items: items.map(item => ({ ...item, canPurge: allowed.has(item.id) })), total };
  }

  async change(id: string, action: Action, raw: unknown) {
    const purge = action === 'purge';
    assertExactKeys(raw, purge ? ['version', 'paymentNo', 'reason'] : ['version']);
    const input = raw as { version: number; paymentNo?: string; reason?: string };
    check(Number.isSafeInteger(input.version) && input.version > 0, '请刷新收款记录后重试');
    const paymentNo = purge ? normalizeRequiredText(input.paymentNo, 1, 100) : undefined;
    const reason = purge ? normalizeRequiredText(input.reason, 1, 500) : undefined;
    return this.db.$transaction(async tx => {
      // Coordinate with revocation of a direct grant while a permanent deletion is being decided.
      if (purge) await tx.$queryRaw`SELECT id FROM user_permission_grant WHERE "userId"=${this.actor.userId} AND "permissionId"=${'permission:' + CANCELLED_PAYMENT_PURGE} FOR SHARE`;
      const fresh = await new AuthorizationContextLoader(tx).load(this.actor.userId);
      const own = await ownReadablePayments(tx, fresh);
      check(own, '需要收款登记及查看权限', 403);
      const permission = purge ? await purgeScope(tx, fresh) : null;
      if (purge) check(permission, '需要「彻底删除本人已取消收款」专项授权', 403);
      const where: Prisma.PaymentWhereInput = { id, AND: permission ? [own, permission] : [own] };
      const probe = await tx.payment.findFirst({ where, select: { contractId: true, financeTaskId: true } });
      check(probe, '收款不存在或不在授权范围内', 404);
      if (probe.contractId) await tx.$queryRaw`SELECT id FROM contract WHERE id=${probe.contractId} FOR UPDATE`;
      if (probe.financeTaskId) await tx.$queryRaw`SELECT id FROM case_finance_task WHERE id=${probe.financeTaskId} FOR UPDATE`;
      await tx.$queryRaw`SELECT id FROM payment WHERE id=${id} FOR UPDATE`;
      const row = await tx.payment.findFirst({ where });
      check(row, '收款不存在或不在授权范围内', 404);
      check(row.contractId === probe.contractId && row.financeTaskId === probe.financeTaskId && row.version === input.version,
        '收款记录已变化，请刷新后重试', 409);
      check(row.status === 'CANCELLED' && Boolean(row.deletedAt) === (action !== 'archive'),
        action === 'archive' ? '仅可移入本人已取消且仍在明细中的收款' : '仅可操作回收站内的已取消收款', 409);
      if (action !== 'restore') {
        check(await tx.payment.count({ where: { id, ...cancelledWithoutFinancialHistory } }) &&
          !(await paymentHistoryIds(tx, [id])).has(id),
        '此收款存在退款、开票或到账历史，或缺少取消记录，请核对后处理', 409);
      }
      if (purge) {
        check(paymentNo === row.paymentNo, '收款编号不匹配，请核对后重试', 422);
        check(await tx.payment.count({ where: { id, ...noVouchers } }), '此收款仍有关联凭据，不能彻底删除', 409);
        check(!(await referencedPaymentIds(tx, [id])).has(id), '此收款仍关联表格资料、评论或日程，不能彻底删除', 409);
        try {
          await tx.payment.delete({ where: { id } });
        } catch (err) {
          if (err instanceof Prisma.PrismaClientKnownRequestError && err.code === 'P2003') {
            check(false, '此收款仍有关联业务，不能彻底删除', 409);
          }
          throw err;
        }
      } else {
        await tx.payment.update({ where: { id }, data: {
          deletedAt: action === 'archive' ? new Date() : null,
          version: { increment: 1 }, updatedBy: fresh.userId,
        } });
      }
      await tx.operationLog.create({ data: {
        userId: fresh.userId, action: auditAction[action], targetType: 'PAYMENT', targetId: id,
        newValues: JSON.stringify({ paymentNo: row.paymentNo, ...(purge ? { reason } : {}) }),
      } });
      await notifyDeliveryChange(tx, fresh.userId, id);
      return { saved: true };
    }, { timeout: 15000 });
  }
}
