import { appendCollaborationChange } from '../collaboration/collaboration-change';
import { Prisma } from '@prisma/client';
import { check, type FormField, type WorkflowSchema } from '../../domain/workflow/schema';

type Tx = Prisma.TransactionClient;

export async function caseRefundField(tx: Tx, schema: Pick<WorkflowSchema, 'fields'>): Promise<FormField | undefined> {
  const relations = schema.fields.filter(field => field.type === 'relation' && field.tableId);
  if (!relations.length) return;
  const tables = await tx.collabTable.findMany({
    where: { id: { in: relations.map(field => field.tableId!) }, lifecycleKind: 'CASE_REFUNDS' },
    select: { id: true },
  });
  const fields = relations.filter(field => tables.some(table => table.id === field.tableId));
  check(fields.length <= 1, '一份案件退费审批只能关联一条退费记录');
  return fields[0];
}

/** Published definitions remain authoritative when disabled to stop intake. */
async function usesCaseRefundReview(tx: Tx, tableId: string) {
  const [result] = await tx.$queryRaw<{ required: boolean }[]>`
    SELECT EXISTS(
      SELECT 1 FROM workflow_definition d
      WHERE d."managedType" IS NULL AND d.published->'fields' @>
        ${JSON.stringify([{ type: 'relation', tableId }])}::jsonb
    ) AS required`;
  return result.required;
}

/** Worksheet writes also take the contract lock before changing the source row or finance request. */
export async function lockCaseRefundRecord(tx: Tx, tableId: string, recordId: string) {
  const link = await tx.collabLifecycleLink.findFirst({
    where: { recordId, tableId, kind: 'CASE_REFUNDS' },
    select: { case: { select: { contractId: true } } },
  });
  const contractId = link?.case.contractId;
  check(contractId, '退费记录或关联合同已不可用', 409);
  await tx.$queryRaw`SELECT id FROM contract WHERE id=${contractId} AND "deletedAt" IS NULL FOR UPDATE`;
  const record = await tx.collabRecord.findFirst({
    where: {
      id: recordId, tableId, archived: false, table: { archived: false, lifecycleKind: 'CASE_REFUNDS' },
      lifecycleLink: { kind: 'CASE_REFUNDS', status: 'OPEN',
        case: { deletedAt: null, contractId, contract: { deletedAt: null } },
        parent: { archived: false, lifecycleLink: { status: 'REFUND_REQUIRED' } } },
    },
    select: { id: true, version: true },
  });
  check(record, '请在退费管理表补齐并保存资料，确认原售后仍为需退款', 409);
  check(await tx.refundRequest.count({ where: { sourceRecordId: recordId, contractId, status: { in: ['PENDING', 'APPROVED'] } } }),
    '退费申请未同步或已结束，请刷新退费记录核对', 409);
  return record.version;
}

/** Caller holds the refund contract lock. Legacy unconfigured worksheets retain their financial flow. */
export async function requireCaseRefundReview(tx: Tx, sourceRecordId: string | null) {
  if (!sourceRecordId) return;
  const record = await tx.collabRecord.findUnique({
    where: { id: sourceRecordId },
    select: { tableId: true, version: true, archived: true, table: { select: { archived: true } },
      lifecycleLink: { select: { kind: true, status: true, parent: {
        select: { archived: true, lifecycleLink: { select: { status: true } } },
      } } } },
  });
  check(record, '退费来源记录已不可用', 409);
  const link = record.lifecycleLink;
  if (link?.kind !== 'CASE_REFUNDS') return;
  if (!await usesCaseRefundReview(tx, record.tableId) &&
    !await tx.workflowInstance.count({ where: { caseRefundRecordId: sourceRecordId } })) return;
  check(!record.archived && !record.table.archived && link.status === 'OPEN' &&
    link.parent && !link.parent.archived && link.parent.lifecycleLink?.status === 'REFUND_REQUIRED',
  '退费来源记录已取消或撤回', 409);
  check(!await tx.workflowInstance.count({ where: { caseRefundRecordId: sourceRecordId, status: 'PENDING' } }),
    '案件退费更正或审批进行中，财务办理已暂停', 409);
  check(await isCaseRefundApproved(tx, sourceRecordId, record.version), '请先完成当前版本的案件退费审批，再办理财务退费', 409);
}

export async function isCaseRefundApproved(tx: Tx, recordId: string, version: number) {
  return Boolean(await tx.workflowInstance.count({
    where: { caseRefundRecordId: recordId, caseRefundVersion: version, status: 'APPROVED' },
  }));
}

export async function refreshCaseRefundRecord(tx: Tx, recordId: string, actorId: string) {
  const record = await tx.collabRecord.findUnique({
    where: { id: recordId }, select: { table: { select: { baseId: true } } },
  });
  if (record) await appendCollaborationChange(tx, actorId, record.table.baseId, 'refund.review.changed', recordId);
}
