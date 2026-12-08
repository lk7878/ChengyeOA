-- CreateTable
CREATE TABLE "hr_payroll_bonus" (
    "performanceId" TEXT NOT NULL,
    "employeeId" TEXT NOT NULL,
    "employeeNo" TEXT NOT NULL,
    "employeeName" TEXT NOT NULL,
    "amount" DECIMAL(18,2) NOT NULL,
    "payPeriod" TEXT NOT NULL,
    "financeUserId" TEXT NOT NULL,
    "confirmedBy" TEXT NOT NULL,
    "confirmedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "status" TEXT NOT NULL DEFAULT 'CONFIRMED',
    "payrollId" TEXT,
    "version" INTEGER NOT NULL DEFAULT 1,

    CONSTRAINT "hr_payroll_bonus_pkey" PRIMARY KEY ("performanceId")
);

-- CreateTable
CREATE TABLE "payroll_hr_bonus_import" (
    "batchId" TEXT NOT NULL,
    "sourceAttachmentId" TEXT NOT NULL,
    "resultAttachmentId" TEXT NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "releasedAt" TIMESTAMP(3),

    CONSTRAINT "payroll_hr_bonus_import_pkey" PRIMARY KEY ("batchId")
);

-- CreateIndex
CREATE INDEX "hr_payroll_bonus_financeUserId_payPeriod_status_idx" ON "hr_payroll_bonus"("financeUserId", "payPeriod", "status");

-- CreateIndex
CREATE INDEX "hr_payroll_bonus_payrollId_idx" ON "hr_payroll_bonus"("payrollId");

-- AddForeignKey
ALTER TABLE "hr_payroll_bonus" ADD CONSTRAINT "hr_payroll_bonus_performanceId_fkey" FOREIGN KEY ("performanceId") REFERENCES "performance"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "hr_payroll_bonus" ADD CONSTRAINT "hr_payroll_bonus_payrollId_fkey" FOREIGN KEY ("payrollId") REFERENCES "payroll_batch"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "payroll_hr_bonus_import" ADD CONSTRAINT "payroll_hr_bonus_import_batchId_fkey" FOREIGN KEY ("batchId") REFERENCES "payroll_batch"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "payroll_hr_bonus_import" ADD CONSTRAINT "payroll_hr_bonus_import_sourceAttachmentId_fkey" FOREIGN KEY ("sourceAttachmentId") REFERENCES "approval_attachment"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "payroll_hr_bonus_import" ADD CONSTRAINT "payroll_hr_bonus_import_resultAttachmentId_fkey" FOREIGN KEY ("resultAttachmentId") REFERENCES "approval_attachment"("id") ON DELETE RESTRICT ON UPDATE CASCADE;


ALTER TABLE "hr_payroll_bonus" ADD CONSTRAINT "hr_bonus_positive_amount" CHECK ("amount" > 0);
ALTER TABLE "hr_payroll_bonus" ADD CONSTRAINT "hr_bonus_state_link" CHECK (
  ("status" = 'CONFIRMED' AND "payrollId" IS NULL) OR
  ("status" IN ('IN_PAYROLL', 'PAID') AND "payrollId" IS NOT NULL)
);
