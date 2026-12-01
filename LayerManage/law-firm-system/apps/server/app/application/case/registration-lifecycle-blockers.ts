import { Prisma, PrismaClient } from '@prisma/client';
import { object } from '../collaboration/collaboration-policy';
export async function registrationLifecycleBlockers(db: PrismaClient | Prisma.TransactionClient, caseId: string) {
  const links = await db.collabLifecycleLink.findMany({ where: { caseId }, include: { record: { include: { table: { select: { name: true, fields: true } } } } }, orderBy: { recordId: 'asc' } });
  return links.flatMap(link => {
    const field = link.record.table.fields.find(f => object(f.options).lifecycleKey === 'status');
    const value = field ? object(link.record.values)[field.id] : undefined;
    // Archiving alone is never a business completion. Unknown or inconsistent states fail closed.
    const resolved = link.kind === 'AFTER_SALES' && link.status === 'RESOLVED' && value === 'RESOLVED';
    const cancelled = link.kind === 'CASE_REFUNDS' && link.status === 'CANCELLED' && value === 'CANCELLED';
    const withdrawn = link.kind === 'CASE_REFUNDS' && link.status === 'AUTO_WITHDRAWN' && link.record.archived;
    if (resolved || cancelled || withdrawn) return [];
    const reason = ({ OPEN: link.kind === 'AFTER_SALES' ? '售后仍在协商中' : '退费仍待办理', REFUND_REQUIRED: '售后标记为需退款', AUTO_PENDING: '自动生成的退费待办尚未处理' } as Record<string,string>)[link.status] || '关联业务状态尚未结束或不一致';
    return [{ tableId: link.tableId, recordId: link.recordId, tableName: link.record.table.name, status: link.status, reason }];
  });
}
