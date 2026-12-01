import { Prisma, PrismaClient } from '@prisma/client';
import { AuthorizationContext, AuthorizationService } from '../authorization/authorization-service';
import { AuthorizationContextLoader } from '../authorization/authorization-context-loader';
import { DataScopeService } from '../authorization/data-scope-service';
import { buildFinancialRecordScopeWhere } from './financial-record-scope';
import { paymentSourceActive } from './case-finance-scope';
import { projectPayment } from '../contract/payment-projection';
import { assertExactKeys, normalizeRequiredText } from '../../domain/master-data/master-data-validation';
import { check } from '../../domain/workflow/schema';
import { notifyDeliveryChange } from '../collaboration/delivery-change';

/** Same scoped finance authority as receipt confirmation; never changes monetary balances. */
export class PaymentCancellationService {
  constructor(readonly db: PrismaClient, readonly actor: AuthorizationContext) {}
  async cancel(id: string, input: { reason: string; version: number }) {
    assertExactKeys(input, ['reason', 'version']);
    const reason = normalizeRequiredText(input.reason, 1, 500);
    check(Number.isSafeInteger(input.version) && input.version > 0, '请刷新收款记录后重试');
    return this.db.$transaction(async tx => {
      const fresh = await new AuthorizationContextLoader(tx).load(this.actor.userId);
      const scope = await buildFinancialRecordScopeWhere(tx as PrismaClient, new AuthorizationService(new DataScopeService(tx)), fresh, 'payment.confirm', 'payment', true);
      const where: Prisma.PaymentWhereInput = { id, deletedAt: null, AND: [scope, paymentSourceActive] };
      const before = await tx.payment.findFirst({ where });
      check(before, '收款记录不存在或无权操作', 404);
      // Same coordinator order as confirmation and registration recall.
      if (before.contractId) await tx.$queryRaw`SELECT id FROM contract WHERE id=${before.contractId} FOR UPDATE`;
      if (before.financeTaskId) await tx.$queryRaw`SELECT id FROM case_finance_task WHERE id=${before.financeTaskId} FOR UPDATE`;
      await tx.$queryRaw`SELECT id FROM payment WHERE id=${id} FOR UPDATE`;
      const row = await tx.payment.findFirst({ where });
      check(row, '收款记录不存在或无权操作', 404);
      check(row.contractId === before.contractId && row.financeTaskId === before.financeTaskId, '收款关联已变化，请刷新后重试', 409);
      if (row.status === 'CANCELLED') return projectPayment(row);
      check(row.status === 'PENDING' && !row.confirmedAt && !row.voidedAt && row.invoiceStatus === 'NOT_ISSUED', '仅可取消尚未确认到账的收款，请刷新后核对状态', 409);
      check(row.version === input.version, '收款记录已变化，请刷新后重试', 409);
      check(!await tx.refundRequest.count({ where: { paymentId: id, OR: [{ status: { notIn: ['REJECTED', 'CANCELLED'] } }, { executedAt: { not: null } }] } }), '收款已有退款业务，请先处理关联业务', 409);
      const changed = await tx.payment.updateMany({ where: { id, version: input.version, status: 'PENDING' }, data: {
        status: 'CANCELLED', cancelledBy: fresh.userId, cancelledAt: new Date(), cancelReason: reason, updatedBy: fresh.userId, version: { increment: 1 },
      } });
      check(changed.count === 1, '收款记录已变化，请刷新后重试', 409);
      await tx.operationLog.create({ data: { userId: fresh.userId, action: 'PAYMENT_CANCEL', targetType: 'PAYMENT', targetId: id,
        oldValues: JSON.stringify({ status: 'PENDING' }), newValues: JSON.stringify({ status: 'CANCELLED', hasReason: true, contractId: row.contractId, financeTaskId: row.financeTaskId }) } });
      await notifyDeliveryChange(tx, fresh.userId, id);
      return projectPayment(await tx.payment.findUniqueOrThrow({ where: { id } }));
    }, { timeout: 30000 });
  }
}
