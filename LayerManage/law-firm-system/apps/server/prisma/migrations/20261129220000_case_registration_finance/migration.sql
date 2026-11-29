-- DropForeignKey
ALTER TABLE "payment" DROP CONSTRAINT "payment_contractId_fkey";

-- AlterTable
ALTER TABLE "payment" ADD COLUMN     "financeTaskId" TEXT,
ADD COLUMN     "invoiceFiles" JSONB NOT NULL DEFAULT '[]',
ADD COLUMN     "payerName" TEXT,
ALTER COLUMN "contractId" DROP NOT NULL;

-- AlterTable
ALTER TABLE "case_registration" ADD COLUMN     "contractRequired" BOOLEAN NOT NULL DEFAULT true;

-- CreateTable
CREATE TABLE "case_finance_task" (
    "id" TEXT NOT NULL,
    "caseId" TEXT NOT NULL,
    "registrationId" TEXT NOT NULL,
    "caseNo" TEXT NOT NULL,
    "customerName" TEXT NOT NULL,
    "customerId" TEXT NOT NULL,
    "branchId" TEXT,
    "professionalTeamId" TEXT,
    "createdBy" TEXT NOT NULL,
    "amount" DECIMAL(18,2) NOT NULL,
    "snapshot" JSONB NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "case_finance_task_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "case_finance_task_caseId_key" ON "case_finance_task"("caseId");

-- CreateIndex
CREATE UNIQUE INDEX "case_finance_task_registrationId_key" ON "case_finance_task"("registrationId");

-- CreateIndex
CREATE INDEX "case_finance_task_branchId_idx" ON "case_finance_task"("branchId");

-- AddForeignKey
ALTER TABLE "payment" ADD CONSTRAINT "payment_financeTaskId_fkey" FOREIGN KEY ("financeTaskId") REFERENCES "case_finance_task"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "payment" ADD CONSTRAINT "payment_contractId_fkey" FOREIGN KEY ("contractId") REFERENCES "contract"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "case_finance_task" ADD CONSTRAINT "case_finance_task_caseId_fkey" FOREIGN KEY ("caseId") REFERENCES "case"("id") ON DELETE RESTRICT ON UPDATE CASCADE;


ALTER TABLE "case_finance_task" ADD CONSTRAINT "case_finance_task_registrationId_fkey" FOREIGN KEY ("registrationId") REFERENCES "case_registration"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "payment" ADD CONSTRAINT "payment_source_exclusive" CHECK (("contractId" IS NOT NULL) <> ("financeTaskId" IS NOT NULL));
ALTER TABLE "payment" ADD CONSTRAINT "payment_plan_contract_required" CHECK ("paymentPlanId" IS NULL OR "contractId" IS NOT NULL);
