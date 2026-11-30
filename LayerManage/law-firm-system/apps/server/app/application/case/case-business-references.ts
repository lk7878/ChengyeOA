import { Prisma } from '@prisma/client';
import { check } from '../../domain/workflow/schema';

/** Caller holds the case row lock; relation writers take a shared lock before validating. */
export async function assertNoCaseBusinessReferences(tx: Prisma.TransactionClient, caseId: string) {
  const rows = await tx.$queryRaw<{ found: boolean }[]>`SELECT EXISTS (
    SELECT 1 FROM collab_record r JOIN collab_field f ON f."tableId"=r."tableId"
    WHERE f.type='RELATION' AND f.options->>'targetSource'='CASES' AND (r.values->f.id) ? ${caseId}
  ) AS found`;
  check(!rows[0].found, '案件已被用印等业务记录关联，不能删除；请先处理关联业务', 409);
}
