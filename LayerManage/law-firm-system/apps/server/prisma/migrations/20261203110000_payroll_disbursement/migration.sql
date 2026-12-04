CREATE TABLE "payroll_disbursement" (
  "batchId" TEXT NOT NULL,
  "attachmentId" TEXT NOT NULL,
  "paidOn" DATE NOT NULL,
  "registeredBy" TEXT NOT NULL,
  "registeredAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "payroll_disbursement_pkey" PRIMARY KEY ("batchId"),
  CONSTRAINT "payroll_disbursement_batchId_fkey" FOREIGN KEY ("batchId") REFERENCES "payroll_batch"("id") ON DELETE RESTRICT ON UPDATE CASCADE,
  CONSTRAINT "payroll_disbursement_attachmentId_fkey" FOREIGN KEY ("attachmentId") REFERENCES "approval_attachment"("id") ON DELETE RESTRICT ON UPDATE CASCADE
);
CREATE UNIQUE INDEX "payroll_disbursement_attachmentId_key" ON "payroll_disbursement"("attachmentId");
