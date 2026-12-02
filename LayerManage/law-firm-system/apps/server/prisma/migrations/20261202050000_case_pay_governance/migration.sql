INSERT INTO "permission" ("id","code","name","parentId","type","resource","action","riskLevel","path","sort","status","version","createdAt","updatedAt")
VALUES ('permission:performance.casePolicy.manage','performance.casePolicy.manage','维护律所案件绩效基础规则',NULL,'ACTION','performance','casePolicy.manage','HIGH',NULL,0,'ENABLED',1,CURRENT_TIMESTAMP,CURRENT_TIMESTAMP)
ON CONFLICT ("code") DO NOTHING;

ALTER TABLE "case_pay_policy"
  ALTER COLUMN "directorId" DROP NOT NULL,
  ADD COLUMN "routingInherited" BOOLEAN NOT NULL DEFAULT false,
  ADD COLUMN "routingVersion" INTEGER NOT NULL DEFAULT 1,
  ADD COLUMN "exceptionReviewerId" TEXT,
  ADD COLUMN "configuration" JSONB;

ALTER TABLE "case_settlement" ADD COLUMN "responsibleEmployeeId" TEXT;
ALTER TABLE "case_settlement" ADD CONSTRAINT "case_settlement_responsibleEmployeeId_fkey"
  FOREIGN KEY ("responsibleEmployeeId") REFERENCES "employee"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "case_pay_share" ADD COLUMN "canEdit" BOOLEAN NOT NULL DEFAULT false;

CREATE TABLE "case_pay_adjustment" (
  "id" TEXT PRIMARY KEY,
  "settlementId" TEXT NOT NULL REFERENCES "case_settlement"("id") ON DELETE RESTRICT ON UPDATE CASCADE,
  "period" TEXT NOT NULL,
  "changes" JSONB NOT NULL,
  "reason" TEXT NOT NULL,
  "status" TEXT NOT NULL DEFAULT 'SUBMITTED',
  "version" INTEGER NOT NULL DEFAULT 1,
  "createdBy" TEXT NOT NULL,
  "reviewerId" TEXT NOT NULL,
  "directorId" TEXT NOT NULL,
  "financeCheckedBy" TEXT,
  "netAmount" DECIMAL(18,2) NOT NULL,
  "payrollId" TEXT REFERENCES "payroll_batch"("id") ON DELETE RESTRICT ON UPDATE CASCADE,
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updatedAt" TIMESTAMP(3) NOT NULL
);
CREATE INDEX "case_pay_adjustment_settlementId_status_idx" ON "case_pay_adjustment"("settlementId", "status");
CREATE INDEX "case_pay_adjustment_payrollId_idx" ON "case_pay_adjustment"("payrollId");
CREATE UNIQUE INDEX "case_pay_adjustment_one_open" ON "case_pay_adjustment"("settlementId") WHERE "status" IN ('SUBMITTED', 'REVIEW', 'APPROVED', 'IN_PAYROLL');
