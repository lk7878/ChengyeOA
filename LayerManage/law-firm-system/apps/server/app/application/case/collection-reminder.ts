import { Prisma, PrismaClient } from '@prisma/client';
import { AuthorizationContextLoader } from '../authorization/authorization-context-loader';
import { caseFinanceScope } from '../finance/case-finance-scope';
import { caseCollectionTarget, caseReceiptRollup, lockCaseReceiptLedger } from '../finance/case-net-receipts';
import { CollaborationService } from '../collaboration/collaboration-service';
import { worksheetContext } from '../collaboration/worksheet-business-grants';

const week = 7 * 24 * 60 * 60 * 1000;
type DueCase = {
  id: string; lawyerUser: string | null; taskId: string | null; caseNo: string;
  tableId: string; baseId: string; signedAt: Date; partial: boolean;
};

export function dueCollections(now: Date, caseId?: string) {
  // Prisma stores UTC wall times in timestamp columns. Never use the session timezone for the cutoff.
  const cutoff = new Date(now.getTime() - week).toISOString();
  // Match the worksheet's signed date (including date-only values in Beijing) and gross receipts.
  return Prisma.sql`
    SELECT c.id, c."caseNo", u.id AS "lawyerUser", ft.id AS "taskId",
           t.id AS "tableId", t."baseId", dates.signed AS "signedAt", ledger.gross > 0 AS partial
    FROM "case" c
    JOIN LATERAL (
      SELECT id, "tableId", status FROM case_registration
      WHERE "caseId"=c.id ORDER BY "createdAt" DESC, id DESC LIMIT 1
    ) r ON r.status='APPROVED'
    JOIN collab_table t ON t.id=r."tableId" AND NOT t.archived AND t.source='CASES'
    LEFT JOIN employee e ON e.id=c."lawyerId" AND e."deletedAt" IS NULL AND e.status<>'LEAVED'
    LEFT JOIN "user" u ON u."employeeId"=e.id AND u.status='ENABLED'
    LEFT JOIN case_finance_task ft ON ft."caseId"=c.id AND ft."registrationId"=r.id
    LEFT JOIN contract k ON k.id=c."contractId"
    CROSS JOIN LATERAL (SELECT NULLIF(c."intakeData"->>'signedDate','') AS value) d
    CROSS JOIN LATERAL (SELECT CASE
      WHEN k.id IS NOT NULL AND NOT EXISTS(SELECT 1 FROM case_seal_request s WHERE s."caseId"=c.id)
        THEN k."signDate" AT TIME ZONE 'UTC'
      WHEN d.value IS NULL OR NOT pg_input_is_valid(d.value, 'timestamptz') THEN NULL
      WHEN length(d.value)=10 THEN d.value::timestamp AT TIME ZONE 'Asia/Shanghai'
      ELSE d.value::timestamptz END AS signed) dates
    CROSS JOIN LATERAL (${caseReceiptRollup(Prisma.sql`c.id`, Prisma.sql`c."contractId"`)}) ledger
    CROSS JOIN LATERAL (${caseCollectionTarget(
      Prisma.sql`k.id`, Prisma.sql`k.amount`, Prisma.sql`COALESCE(ft.amount, c.fee)`,
    )}) fees
    WHERE ${caseId === undefined ? Prisma.sql`TRUE` : Prisma.sql`c.id=${caseId}`}
      AND c."deletedAt" IS NULL AND c.status IN ('ACCEPTED','PROCESSING')
      AND c."intakeData"->>'feeCollectionMethod'='常规代理'
      AND (c."contractId" IS NULL OR (k."deletedAt" IS NULL AND k.status NOT IN ('VOID','TERMINATED')))
      AND ft."collectionNotRequiredReason" IS NULL
      AND (ledger.gross < fees.target OR (ledger.gross = 0 AND fees.target = 0 AND fees.waived = 0))
      AND isfinite(dates.signed) AND dates.signed<=${cutoff}::timestamptz
      AND NOT EXISTS (SELECT 1 FROM notification n
        WHERE n."relatedType"='CASE_COLLECTION' AND n."relatedId"=c.id
          AND n."createdAt">${cutoff}::timestamp)`;
}

async function recipients(tx: Prisma.TransactionClient, row: DueCase) {
  const routes = new Map<string, string>();
  const loader = new AuthorizationContextLoader(tx);
  if (row.taskId) {
    const finance = await tx.user.findMany({
      where: { status: 'ENABLED', employee: { deletedAt: null, status: { not: 'LEAVED' }, type: 'FINANCE' } },
      select: { id: true },
    });
    for (const user of finance) {
      const actor = await loader.load(user.id);
      if (!actor.permissionCodes.includes('payment.read')) continue;
      const allowed = await tx.caseFinanceTask.findFirst({
        where: { id: row.taskId, AND: [await caseFinanceScope(tx, actor, 'payment.read')] },
        select: { id: true },
      });
      if (allowed) routes.set(user.id, '/payments?caseFinance=1&task=' + encodeURIComponent(allowed.id));
    }
  }
  // Worksheet access can differ from the lawyer's global data scope.
  if (row.lawyerUser) {
    try {
      const actor = await worksheetContext(tx, await loader.load(row.lawyerUser), row.tableId);
      if (actor.permissionCodes.includes('case.read')) {
        await new CollaborationService(tx as PrismaClient, actor).record(row.tableId, row.id);
        routes.set(row.lawyerUser, '/cases?' + new URLSearchParams({
          base: row.baseId, table: row.tableId, record: row.id,
        }));
      }
    } catch (error) {
      if (!['COLLAB_FORBIDDEN', 'COLLAB_NOT_FOUND'].includes((error as { code?: string }).code ?? '')) throw error;
    }
  }
  return routes;
}

async function deliverCase(tx: Prisma.TransactionClient, candidate: DueCase, now: Date) {
  const [lock] = await tx.$queryRaw<{ acquired: boolean }[]>`
    SELECT pg_try_advisory_xact_lock(hashtextextended(${'case-collection:' + candidate.id}, 0)) AS acquired`;
  if (!lock.acquired) return 0;
  const routes = await recipients(tx, candidate);
  if (!routes.size) return 0;
  // Payments, waivers and other scans can complete while access is being checked.
  await lockCaseReceiptLedger(tx, [candidate.id]);
  const [row] = await tx.$queryRaw<DueCase[]>(dueCollections(now, candidate.id));
  if (!row || row.lawyerUser !== candidate.lawyerUser || row.taskId !== candidate.taskId ||
      row.tableId !== candidate.tableId || row.baseId !== candidate.baseId) return 0;
  const period = Math.floor((now.getTime() - row.signedAt.getTime()) / week);
  const data = Array.from(routes, ([userId, routeUrl]) => ({
    userId, type: 'REMINDER', title: row.partial ? '常规代理案件尾款提醒' : '常规代理案件收款提醒',
    content: '案件 ' + row.caseNo + (row.partial
      ? ' 已部分到账，仍有尾款未收齐，请及时跟进。'
      : ' 自签约起累计确认到账仍为 0 元，请及时跟进收款。'),
    relatedType: 'CASE_COLLECTION', relatedId: row.id, createdAt: now, routeUrl,
    deduplicationKey: ['case-collection', row.id, row.signedAt.getTime(), period, userId].join(':'),
  }));
  return (await tx.notification.createMany({ skipDuplicates: true, data })).count;
}

export async function deliverCollectionReminders(
  db: PrismaClient,
  now = new Date(),
  onFailure: (caseId: string, code: string) => void = (id, code) => console.error('CASE_COLLECTION failed', id, code),
) {
  const due = await db.$queryRaw<DueCase[]>(dueCollections(now));
  let sent = 0;
  // A failed SQL statement aborts its transaction. Keep other cases independently retryable.
  for (const row of due) {
    try {
      sent += await db.$transaction(tx => deliverCase(tx, row, now), { timeout: 30000 });
    } catch (error) {
      const code = error instanceof Prisma.PrismaClientKnownRequestError ? error.code :
        error instanceof Error ? error.name : 'UNKNOWN';
      onFailure(row.id, code);
    }
  }
  return sent;
}
