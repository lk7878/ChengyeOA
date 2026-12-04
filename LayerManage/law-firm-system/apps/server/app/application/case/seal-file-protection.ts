import type { Prisma } from '@prisma/client';
import { check } from '../../domain/workflow/schema';

export async function assertNoSealFileDeletion(db: Prisma.TransactionClient, caseId: string, ids: string[]) {
  if (!ids.length) return;
  const used = await db.caseRegistration.findFirst({where:{caseId,OR:ids.map(id=>({submittedContractFiles:{array_contains:[{id}]}}))},select:{id:true}});
  check(!used,'送审合同文本需保留历史，请上传新版本',409);
  const task = await db.caseSealRequest.findUnique({ where: { caseId } });
  if (!task) return;
  const snapshot = task.snapshot as { files?: { id: string }[] };
  const protectedIds = new Set([...(task.stampedFileIds as string[]), ...(snapshot.files || []).map(f => f.id)]);
  const retired = await db.caseFile.count({ where: { caseId, id: { in: ids }, OR: [{ retiredAt: { not: null } }, { category: '审定合同' }] } });
  check(!retired && !ids.some(id => protectedIds.has(id)), '盖章材料需保留历史，请由该案盖章审核人在附件旁执行移除', 409);
}
