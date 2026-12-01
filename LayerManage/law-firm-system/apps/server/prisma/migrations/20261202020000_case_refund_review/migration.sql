ALTER TABLE "workflow_instance" ADD COLUMN "caseRefundRecordId" TEXT, ADD COLUMN "caseRefundVersion" INTEGER;
CREATE INDEX "workflow_instance_caseRefundRecordId_status_idx" ON "workflow_instance"("caseRefundRecordId", "status");
