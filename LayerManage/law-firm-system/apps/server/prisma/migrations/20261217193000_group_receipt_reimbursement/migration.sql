-- A receipt retains one workflow FK. Several receipts may now share a reimbursement.
BEGIN;
CREATE INDEX "stock_document_workflowId_idx" ON "stock_document" ("workflowId");
ALTER TABLE "stock_document" DROP CONSTRAINT "stock_document_workflowId_key";
COMMIT;
