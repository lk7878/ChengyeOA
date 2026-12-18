import { Prisma, PrismaClient } from '@prisma/client';
import { AuthorizationContextLoader } from '../authorization/authorization-context-loader';
import { caseFinanceScope } from '../finance/case-finance-scope';
import { caseReceiptRollup, lockCaseReceiptLedger, readCaseReceiptTotals } from '../finance/case-net-receipts';
import { CollaborationService } from '../collaboration/collaboration-service';
import { worksheetContext } from '../collaboration/worksheet-business-grants';

const week = 7 * 24 * 60 * 60 * 1000;
type DueCase = {
  id: string; lawyerUser: string | null; taskId: string | null; caseNo: string;
  tableId: string; baseId: string; signedAt: Date;
};

export function dueCollections(now: Date) {
  // Prisma stores UTC wall times in timestamp columns. Never use the session timezone for the cutoff.
  const cutoff = new Date(now.getTime() - week).toISOString();
  // Match the worksheet's signed date (including date-only values in Beijing) and gross receipts.
  return Prisma.sql`
    SELECT c.id, c."caseNo", u.id AS "lawyerUser", ft.id AS "taskId",
           t.id AS "tableId", t."baseId", dates.signed AS "signedAt"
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
    WHERE c."deletedAt" IS NULL AND c.status IN ('ACCEPTED','PROCESSING')
      AND c."intakeData"->>'feeCollectionMethod'='常规代理'
      AND (c."contractId" IS NULL OR (k."deletedAt" IS NULL AND k.status NOT IN ('VOID','TERMINATED')))
      AND ft."collectionNotRequiredReason" IS NULL AND ledger.gross=0
      AND dates.signed<=${cutoff}::timestamptz
      AND NOT EXISTS (SELECT 1 FROM notification n
        WHERE n."relatedType"='CASE_COLLECTION' AND n."relatedId"=c.id
          AND n."createdAt">${cutoff}::timestamp)`;
}

export async function collectionNotices(tx: Prisma.TransactionClient, now: Date) {
  const due = await tx.$queryRaw<DueCase[]>(dueCollections(now));
  if (!due.length) return [];
  const notices = new Map<string, Prisma.NotificationCreateManyInput>();
  const add = (row: DueCase, userId: string, routeUrl: string) => {
    const period = Math.floor((now.getTime()-row.signedAt.getTime()) / week);
    const deduplicationKey = ['case-collection',row.id,row.signedAt.getTime(),period,userId].join(':');
    notices.set(deduplicationKey, {
      userId, type:'REMINDER', title:'常规代理案件收款提醒',
      content:'案件 ' + row.caseNo + ' 自签约起累计确认到账仍为 0 元，请及时跟进收款。',
      relatedType:'CASE_COLLECTION', relatedId:row.id, createdAt:now, routeUrl, deduplicationKey,
    });
  };
  const loader = new AuthorizationContextLoader(tx);
  const finance = await tx.user.findMany({where:{status:'ENABLED',employee:{
    deletedAt:null,status:{not:'LEAVED'},type:'FINANCE',
  }},select:{id:true}});
  const tasks = new Map(due.filter(row=>row.taskId).map(row=>[row.taskId!,row]));
  for (const user of finance) {
    if (!tasks.size) break;
    const actor = await loader.load(user.id);
    if (!actor.permissionCodes.includes('payment.read')) continue;
    const allowed = await tx.caseFinanceTask.findMany({where:{AND:[
      {id:{in:[...tasks.keys()]}},await caseFinanceScope(tx,actor,'payment.read'),
    ]},select:{id:true}});
    for (const task of allowed) add(tasks.get(task.id)!,user.id,'/payments?caseFinance=1&task='+encodeURIComponent(task.id));
  }
  // Worksheet roles can grant case access independently of the account's global data scope.
  for (const row of due) {
    if (!row.lawyerUser) continue;
    try {
      const actor = await worksheetContext(tx,await loader.load(row.lawyerUser),row.tableId);
      if (!actor.permissionCodes.includes('case.read')) continue;
      await new CollaborationService(tx as PrismaClient,actor).record(row.tableId,row.id);
      add(row,row.lawyerUser,'/cases?'+new URLSearchParams({base:row.baseId,table:row.tableId,record:row.id}));
    } catch (error) {
      if (!['COLLAB_FORBIDDEN','COLLAB_NOT_FOUND'].includes((error as {code:string}).code)) throw error;
    }
  }
  return [...notices.values()];
}

export async function deliverCollectionReminders(db: PrismaClient, now = new Date()) {
  return db.$transaction(async tx => {
    const [lock] = await tx.$queryRaw<{ acquired: boolean }[]>`
      SELECT pg_try_advisory_xact_lock(hashtextextended('case-collection-reminders',0)) AS acquired`;
    if (!lock.acquired) return 0;
    const data = await collectionNotices(tx,now);
    if (!data.length) return 0;
    // A finance user may have confirmed a receipt during the permission checks.
    const ids = [...new Set(data.map(n=>n.relatedId!))];
    await lockCaseReceiptLedger(tx,ids);
    const totals = await readCaseReceiptTotals(tx,ids);
    const unpaid = data.filter(n=>totals.get(n.relatedId!)?.gross.isZero());
    if (!unpaid.length) return 0;
    // Catch up once after downtime. The unique key also protects retries within a period.
    return (await tx.notification.createMany({skipDuplicates:true,data:unpaid})).count;
  }, { timeout: 30000 });
}
