import { Prisma } from '@prisma/client';
import { caseRefundMissingFields, caseRefundRequiredFields } from '../../domain/workflow/case-refund-fields';
import { check, type Values } from '../../domain/workflow/schema';
import { notifyDeliveryChange } from '../collaboration/delivery-change';
import { isCaseRefundApproved } from './case-refund-review';

type Tx = Prisma.TransactionClient;
type WritableField = { id: string; writable: boolean; options: unknown };
type RefundRow = { values: Record<string, unknown>; readonlyFields?: string[]; refundCorrectionWritable?: boolean };

export function prepareRefundChanges(fields: WritableField[], record: RefundRow, raw: unknown): Values {
  check(record.refundCorrectionWritable, '无权更正这条退费记录', 403);
  check(raw && typeof raw === 'object' && !Array.isArray(raw), '请填写需要更正的退费资料');
  const changes: Values = {};
  for (const [id, value] of Object.entries(raw)) {
    const field = fields.find(item => item.id === id);
    const key = (field?.options as { lifecycleKey?: string; worksheetMasked?: boolean } | undefined)?.lifecycleKey;
    check(key && Object.hasOwn(caseRefundRequiredFields, key) && field?.writable &&
      !(field.options as { worksheetMasked?: boolean }).worksheetMasked && !record.readonlyFields?.includes(id),
    '当前字段不可更正', 403);
    check(typeof value === 'string' && value.length <= 2000, '更正内容无效或过长');
    const next = value.trim();
    const previous = String(record.values[id] ?? '').trim();
    if (key === 'amount' && /^\d{1,16}(\.\d{1,2})?$/.test(next)) {
      const amount = new Prisma.Decimal(next).toFixed(2);
      if (!previous || !new Prisma.Decimal(previous).equals(amount)) changes[id] = amount;
    } else if (previous !== next) changes[id] = next;
  }
  check(Object.keys(changes).length, '请填写需要更正的退费资料');
  const missing = caseRefundMissingFields(fields, { ...record.values, ...changes });
  check(!missing.length, '请补齐退费资料：' + missing.join('、'));
  return changes;
}

export async function correctableRefund(tx: Tx, recordId: string, version: number) {
  check(await isCaseRefundApproved(tx, recordId, version), '原退费审批已不是当前版本', 409);
  const refund = await tx.refundRequest.findUnique({ where: { sourceRecordId: recordId } });
  check(refund && ['PENDING', 'REJECTED'].includes(refund.status) && !refund.executedAt && !refund.paidAt && !refund.actualAmount,
    '财务已核准或已开始执行，请联系财务核对退费单', 409);
  return refund;
}

/** Applies only the approved changes while holding the linked contract lock. */
export async function applyRefundChanges(tx: Tx, input: {
  recordId: string; version: number; workflowId: string; actorId: string; changes: Values;
  fields: WritableField[];
}) {
  const { recordId, version, workflowId, actorId, changes, fields } = input;
  const refund = await correctableRefund(tx, recordId, version);
  const record = await tx.collabRecord.findUniqueOrThrow({ where: { id: recordId }, include: { table: true } });
  check(!record.archived && record.version === version && record.table.lifecycleKind === 'CASE_REFUNDS', '退费记录已变化', 409);
  const previous = record.values as Values;
  const merged = { ...previous, ...changes };
  const value = (key: string) => String(merged[fields.find(f =>
    (f.options as { lifecycleKey?: string }).lifecycleKey === key)!.id]).trim();
  const updated = await tx.collabRecord.updateMany({
    where: { id: recordId, version, archived: false },
    data: { values: merged as Prisma.InputJsonValue, version: { increment: 1 }, updatedBy: actorId },
  });
  check(updated.count, '退费记录已变化', 409);
  await tx.refundRequest.update({ where: { id: refund.id }, data: {
    amount: new Prisma.Decimal(value('amount')), reason: value('content'), recipientName: value('recipientName'),
    recipientBank: value('recipientBank'), recipientAccount: value('recipientAccount'),
    status: 'PENDING', approvedAt: null, approvedBy: null, approvalComment: null,
    version: { increment: 1 }, updatedBy: actorId,
  } });
  await tx.collabRevision.create({ data: {
    recordId, version: version + 1, actorId,
    changes: Object.fromEntries(Object.entries(changes).map(([id, after]) =>
      [id, { before: previous[id] ?? null, after }])) as Prisma.InputJsonValue,
  } });
  await tx.operationLog.create({ data: {
    userId: actorId, targetType: 'REFUND_REQUEST', targetId: refund.id, action: 'CASE_REFUND_CORRECTION_APPLIED',
    newValues: JSON.stringify({ workflowId, recordId, version: version + 1, fields: Object.keys(changes) }),
  } });
  await notifyDeliveryChange(tx, actorId, refund.id);
  return version + 1;
}
