import { Prisma } from '@prisma/client';

type Tx = Prisma.TransactionClient;

export function caseReceiptFilter(caseId: Prisma.Sql, contractId: Prisma.Sql) {
  return Prisma.sql`(p."contractId"=${contractId} OR p."financeTaskId" IN (
    SELECT t.id FROM case_finance_task t WHERE t."caseId"=${caseId}
  )) AND p."deletedAt" IS NULL AND p.status IN ('CONFIRMED','REFUNDED')`;
}

export const paymentRefunds = Prisma.sql`
  SELECT f."requestNo",a.amount,f."paidAt" AS "refundedAt"
  FROM refund_allocation a JOIN refund_request f ON f.id=a."refundId"
  WHERE a."paymentId"=p.id AND f.type='REFUND' AND f.status='EXECUTED'
  UNION ALL
  SELECT f."requestNo",COALESCE(f."actualAmount",f.amount),COALESCE(f."paidAt",f."executedAt")
  FROM refund_request f
  WHERE f."paymentId"=p.id AND f.type='REFUND' AND f.status='EXECUTED'
    AND NOT EXISTS (SELECT 1 FROM refund_allocation a WHERE a."refundId"=f.id)`;

// Both finance tasks and reminders use the agreed fee less executed waivers.
// Refunds affect net performance income, not the amount already collected.
export function caseCollectionTarget(contractId: Prisma.Sql, contractAmount: Prisma.Sql, fallback: Prisma.Sql) {
  return Prisma.sql`
    SELECT GREATEST(0, COALESCE(NULLIF(${contractAmount}, 0), ${fallback}, 0) - waived) AS target, waived
    FROM (
      SELECT COALESCE(sum(r.amount), 0) AS waived FROM refund_request r
      WHERE r."contractId" = ${contractId} AND r.type = 'WAIVER' AND r.status = 'EXECUTED'
    ) discounts`;
}

export function caseReceiptRollup(caseId: Prisma.Sql, contractId: Prisma.Sql) {
  return Prisma.sql`
    SELECT COALESCE(sum(p.amount),0) AS gross, COALESCE(sum(r.refunded),0) AS refunded,
      GREATEST(0,COALESCE(sum(p.amount-r.refunded),0)) AS net
    FROM payment p
    CROSS JOIN LATERAL (SELECT COALESCE(sum(x.amount),0) AS refunded FROM (${paymentRefunds}) x) r
    WHERE ${caseReceiptFilter(caseId, contractId)}`;
}

export type CaseReceiptTotals = { caseId: string; gross: Prisma.Decimal; refunded: Prisma.Decimal; net: Prisma.Decimal };

export async function readCaseReceiptTotals(tx: Tx, ids: string[]) {
  if (!ids.length) return new Map<string, CaseReceiptTotals>();
  const rows = await tx.$queryRaw<CaseReceiptTotals[]>`
    SELECT c.id AS "caseId", t.gross, t.refunded, t.net
    FROM "case" c CROSS JOIN LATERAL (${caseReceiptRollup(Prisma.sql`c.id`, Prisma.sql`c."contractId"`)}) t
    WHERE c.id IN (${Prisma.join(ids)}) AND c."deletedAt" IS NULL`;
  return new Map(rows.map(row => [row.caseId, row]));
}

export async function lockCaseReceiptLedger(tx: Tx, ids: string[]) {
  if (!ids.length) return;
  await tx.$queryRaw`
    SELECT k.id FROM contract k WHERE k.id IN (
      SELECT c."contractId" FROM "case" c WHERE c.id IN (${Prisma.join(ids)})
    ) ORDER BY k.id FOR UPDATE`;
  await tx.$queryRaw`
    SELECT t.id FROM case_finance_task t WHERE t."caseId" IN (${Prisma.join(ids)})
    ORDER BY t.id FOR UPDATE`;
}
