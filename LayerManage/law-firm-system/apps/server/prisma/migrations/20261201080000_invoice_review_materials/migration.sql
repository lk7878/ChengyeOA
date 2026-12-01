ALTER TABLE "invoice_request" ADD COLUMN "reviewMaterialSnapshot" JSONB;

INSERT INTO "permission" (
  "id", "code", "name", "type", "resource", "action", "riskLevel", "status", "createdAt", "updatedAt"
) VALUES (
  'permission:invoice.review.materials', 'invoice.review.materials', '查看本人收到的审批材料',
  'ACTION', 'invoice', 'review.materials', 'HIGH', 'ENABLED', CURRENT_TIMESTAMP, CURRENT_TIMESTAMP
)
ON CONFLICT ("code") DO NOTHING;

-- Keep the original assignment, notification, status and version on existing pending invoices.
WITH snapshots AS (
  SELECT i.id, jsonb_build_object(
    'source', 'BACKFILLED',
    'capturedAt', CURRENT_TIMESTAMP,
    'contractNo', c."contractNo",
    'contractAmount', c.amount::text,
    'customerName', customer.name,
    'caseId', k.id,
    'caseNo', k."caseNo",
    'submitterName', COALESCE(e.name, u.username),
    'fileIds', COALESCE((
      SELECT jsonb_agg(f.id ORDER BY f."createdAt", f.id)
      FROM case_file f
      WHERE f."caseId" = k.id AND f."retiredAt" IS NULL
        AND CASE WHEN s.id IS NOT NULL THEN s."stampedFileIds" ? f.id
                 ELSE c.status IN ('SIGNED', 'EFFECTIVE') AND f.category = '合同附件' END
    ), '[]'::jsonb)
  ) AS material
  FROM invoice_request i
  JOIN contract c ON c.id = i."contractId" AND c."deletedAt" IS NULL AND c."customerId" = i."customerId"
  JOIN customer ON customer.id = c."customerId"
  LEFT JOIN "case" k ON k."contractId" = c.id AND k."deletedAt" IS NULL AND (i."caseId" IS NULL OR i."caseId" = k.id)
  LEFT JOIN case_seal_request s ON s."caseId" = k.id AND s."contractId" = c.id AND s.status = 'STAMPED'
  LEFT JOIN "user" u ON u.id = i."createdBy"
  LEFT JOIN employee e ON e.id = u."employeeId"
  WHERE i.status = 'PENDING' AND i."reviewerId" IS NOT NULL AND i."reviewMaterialSnapshot" IS NULL
)
UPDATE invoice_request i SET "reviewMaterialSnapshot" = snapshots.material
FROM snapshots WHERE snapshots.id = i.id;
