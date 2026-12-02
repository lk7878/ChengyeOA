import { Prisma } from '@prisma/client';
import { caseReceiptRollup } from './case-net-receipts';

export type CaseFinanceProgress = {
  collectionTarget: string;
  confirmed: string;
  invoiceTarget: string;
  issued: string;
  pendingReceipt: boolean;
  needsCollection: boolean;
  pendingInvoice: boolean;
  needsInvoice: boolean;
  missingInvoiceFiles: boolean;
  collectionReason: string | null;
  invoiceReason: string | null;
  completed: boolean;
};
type Row = {
  id: string; caseId: string; caseNo: string; customerName: string;
  contractNo: string | null; amount: string; createdAt: string; progress: CaseFinanceProgress;
};

export async function caseFinancePage(
  tx: Prisma.TransactionClient,
  ids: string[],
  filter: 'pending' | 'completed' | 'all',
  offset = 0,
) {
  if (!ids.length) return { total: 0, items: [] as Row[] };
  const completed = filter === 'all' ? Prisma.empty : Prisma.sql`WHERE completed = ${filter === 'completed'}`;
  const [page] = await tx.$queryRaw<{ total: number; items: Row[] }[]>`
    WITH totals AS (
      SELECT t.id, t."caseId", c."caseNo", t."customerName", t."createdAt", k."contractNo", t.amount,
        GREATEST(0, COALESCE(NULLIF(k.amount, 0), t.amount) - COALESCE(discounts.waived, 0)) AS collection_target,
        ledger.gross, ledger.net,
        COALESCE(invoices.issued, receipts.issued, 0) AS issued,
        COALESCE(receipts.pending, false) AS pending_receipt,
        COALESCE(invoices.pending, false) AS pending_invoice,
        COALESCE(invoices.missing_files, receipts.missing_files, false) AS missing_files,
        t."collectionNotRequiredReason" AS collection_reason,
        t."invoiceNotRequiredReason" AS invoice_reason,
        t."invoiceNotRequiredThrough" AS invoice_through
      FROM jsonb_array_elements_text(${JSON.stringify(ids)}::jsonb) scope(id)
      JOIN case_finance_task t USING (id)
      JOIN "case" c ON c.id = t."caseId"
      LEFT JOIN contract k ON k.id = c."contractId"
      CROSS JOIN LATERAL (${caseReceiptRollup(Prisma.sql`c.id`, Prisma.sql`c."contractId"`)}) ledger
      LEFT JOIN LATERAL (
        SELECT sum(r.amount) AS waived
        FROM refund_request r
        WHERE r."contractId" = k.id AND r.type = 'WAIVER' AND r.status = 'EXECUTED'
      ) discounts ON true
      LEFT JOIN LATERAL (
        SELECT bool_or(p.status = 'PENDING') AS pending,
          sum(p.amount) FILTER (WHERE p.status IN ('CONFIRMED', 'REFUNDED')
            AND p."invoiceStatus" = 'ISSUED' AND NULLIF(btrim(p."invoiceNo"), '') IS NOT NULL) AS issued,
          bool_or(p.status IN ('CONFIRMED', 'REFUNDED') AND p."invoiceStatus" = 'ISSUED'
            AND NOT EXISTS (
              SELECT 1 FROM jsonb_array_elements(CASE WHEN jsonb_typeof(p."invoiceFiles") = 'array'
                THEN p."invoiceFiles" ELSE '[]'::jsonb END) AS attachment(file)
              WHERE jsonb_typeof(file->'filePath') = 'string' AND file->>'filePath' <> ''
                AND jsonb_typeof(file->'fileName') = 'string' AND file->>'fileName' <> ''
            )) AS missing_files
        FROM payment p
        WHERE p."deletedAt" IS NULL AND
          (p."contractId" = c."contractId" OR p."financeTaskId" = t.id)
      ) receipts ON true
      LEFT JOIN LATERAL (
        SELECT COALESCE(sum(i.amount) FILTER (WHERE i.status = 'COMPLETED'), 0) AS issued,
          bool_or(i.status IN ('PENDING', 'APPROVED')) AS pending,
          bool_or(i.status = 'COMPLETED' AND NOT EXISTS (
            SELECT 1 FROM invoice_file f WHERE f."invoiceRequestId" = i.id
          )) AS missing_files
        FROM invoice_request i
        WHERE i."contractId" = k.id AND (i."caseId" = c.id OR i."caseId" IS NULL)
      ) invoices ON k.id IS NOT NULL
      WHERE c."deletedAt" IS NULL AND c.status IN ('ACCEPTED', 'PROCESSING', 'CLOSED', 'ARCHIVED')
    ), requirements AS (
      SELECT *,
        (gross < collection_target OR (gross = 0 AND collection_target = 0 AND collection_reason IS NULL)) AS needs_collection,
        ((issued < net OR (net = 0 AND issued = 0)) AND
          (invoice_through IS NULL OR invoice_through < net)) AS needs_invoice
      FROM totals
    ), state AS (
      SELECT *, NOT (pending_receipt OR needs_collection OR pending_invoice OR needs_invoice OR missing_files) AS completed
      FROM requirements
    ), filtered AS (
      SELECT * FROM state ${completed}
    )
    SELECT (SELECT count(*)::int FROM filtered) AS total,
      COALESCE(jsonb_agg(to_jsonb(page) ORDER BY page."createdAt" DESC, page.id DESC), '[]'::jsonb) AS items
    FROM (
      SELECT id, "caseId", "caseNo", "customerName", "contractNo", round(amount, 2)::text AS amount, "createdAt",
        jsonb_build_object(
          'collectionTarget', round(collection_target, 2)::text, 'confirmed', round(gross, 2)::text,
          'invoiceTarget', round(net, 2)::text, 'issued', round(issued, 2)::text,
          'pendingReceipt', pending_receipt, 'needsCollection', needs_collection,
          'pendingInvoice', pending_invoice, 'needsInvoice', needs_invoice,
          'missingInvoiceFiles', missing_files, 'completed', completed,
          'collectionReason', collection_reason, 'invoiceReason', invoice_reason
        ) AS progress
      FROM filtered
      ORDER BY "createdAt" DESC, id DESC LIMIT 20 OFFSET ${offset}
    ) page
  `;
  return page;
}
