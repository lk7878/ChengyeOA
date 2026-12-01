ALTER TABLE "invoice_request" ADD COLUMN "reviewerId" TEXT;
ALTER TABLE "invoice_request" ADD CONSTRAINT "invoice_request_reviewerId_fkey"
  FOREIGN KEY ("reviewerId") REFERENCES "user"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
CREATE INDEX "invoice_request_reviewerId_status_idx" ON "invoice_request"("reviewerId", "status");

INSERT INTO "permission" (
  "id", "code", "name", "type", "resource", "action", "riskLevel", "status", "createdAt", "updatedAt"
) VALUES (
  'permission:invoice.review.assigned', 'invoice.review.assigned', '担任开票指定审核人',
  'ACTION', 'invoice', 'review.assigned', 'HIGH', 'ENABLED', CURRENT_TIMESTAMP, CURRENT_TIMESTAMP
)
ON CONFLICT ("code") DO NOTHING;
