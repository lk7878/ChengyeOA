CREATE TABLE "payroll_void_request" (
  "id" TEXT NOT NULL,
  "batchId" TEXT NOT NULL,
  "replacementId" TEXT,
  "requesterId" TEXT NOT NULL,
  "reviewerIds" TEXT[] NOT NULL,
  "approvedBy" TEXT[] NOT NULL,
  "reason" TEXT NOT NULL,
  "status" TEXT NOT NULL DEFAULT 'PENDING',
  "decisionReason" TEXT,
  "decidedBy" TEXT,
  "decidedAt" TIMESTAMP(3),
  "version" INTEGER NOT NULL DEFAULT 1,
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "payroll_void_request_pkey" PRIMARY KEY ("id"),
  CONSTRAINT "payroll_void_request_status_check" CHECK (
    ("status" = 'APPROVED' AND "replacementId" IS NOT NULL)
    OR ("status" IN ('PENDING', 'REJECTED', 'WITHDRAWN') AND "replacementId" IS NULL)
  )
);
CREATE UNIQUE INDEX "payroll_void_request_replacementId_key" ON "payroll_void_request" ("replacementId");
CREATE UNIQUE INDEX "payroll_void_request_active_batch_key" ON "payroll_void_request" ("batchId")
  WHERE "status" IN ('PENDING', 'APPROVED');
CREATE INDEX "payroll_void_request_batchId_createdAt_idx" ON "payroll_void_request" ("batchId", "createdAt");
CREATE INDEX "payroll_void_request_status_idx" ON "payroll_void_request" ("status");
ALTER TABLE "payroll_void_request" ADD CONSTRAINT "payroll_void_request_batchId_fkey"
  FOREIGN KEY ("batchId") REFERENCES "payroll_batch"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "payroll_void_request" ADD CONSTRAINT "payroll_void_request_replacementId_fkey"
  FOREIGN KEY ("replacementId") REFERENCES "payroll_batch"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
