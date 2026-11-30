-- AlterTable
ALTER TABLE "cost_entry" ADD COLUMN     "organizationId" TEXT,
ADD COLUMN     "organizationPath" TEXT,
ADD COLUMN     "sourceWorkflowId" TEXT;

-- AlterTable
ALTER TABLE "collab_record" ADD COLUMN     "officeRequestId" TEXT;

-- CreateTable
CREATE TABLE "office_policy" (
    "id" TEXT NOT NULL,
    "organizationId" TEXT NOT NULL,
    "reviewerId" TEXT NOT NULL,
    "suppliesBaseId" TEXT,
    "expenseTableId" TEXT,
    "version" INTEGER NOT NULL DEFAULT 1,
    "enabled" BOOLEAN NOT NULL DEFAULT true,
    "updatedBy" TEXT NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "office_policy_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "office_request" (
    "id" TEXT NOT NULL,
    "workflowId" TEXT NOT NULL,
    "kind" TEXT NOT NULL,
    "applicantId" TEXT NOT NULL,
    "employeeId" TEXT NOT NULL,
    "applicantName" TEXT NOT NULL,
    "organizationId" TEXT NOT NULL,
    "organizationName" TEXT NOT NULL,
    "organizationPath" TEXT NOT NULL,
    "policySnapshot" JSONB NOT NULL,
    "content" JSONB NOT NULL,
    "status" TEXT NOT NULL DEFAULT 'PENDING',
    "requestedAmount" DECIMAL(18,2) NOT NULL DEFAULT 0,
    "approvedAmount" DECIMAL(18,2) NOT NULL DEFAULT 0,
    "paidAmount" DECIMAL(18,2) NOT NULL DEFAULT 0,
    "fulfilled" JSONB NOT NULL DEFAULT '{}',
    "costEntryId" TEXT,
    "ledgerRecordId" TEXT,
    "version" INTEGER NOT NULL DEFAULT 1,
    "approvedAt" TIMESTAMP(3),
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "office_request_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "office_execution" (
    "id" TEXT NOT NULL,
    "requestId" TEXT NOT NULL,
    "kind" TEXT NOT NULL,
    "requestKey" TEXT NOT NULL,
    "requestHash" TEXT NOT NULL,
    "payload" JSONB NOT NULL,
    "amount" DECIMAL(18,2) NOT NULL DEFAULT 0,
    "occurredAt" TIMESTAMP(3) NOT NULL,
    "actorId" TEXT NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "office_execution_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "office_policy_organizationId_key" ON "office_policy"("organizationId");

-- CreateIndex
CREATE UNIQUE INDEX "office_request_workflowId_key" ON "office_request"("workflowId");

-- CreateIndex
CREATE UNIQUE INDEX "office_request_costEntryId_key" ON "office_request"("costEntryId");

-- CreateIndex
CREATE UNIQUE INDEX "office_request_ledgerRecordId_key" ON "office_request"("ledgerRecordId");

-- CreateIndex
CREATE INDEX "office_request_applicantId_createdAt_idx" ON "office_request"("applicantId", "createdAt");

-- CreateIndex
CREATE INDEX "office_request_organizationId_status_idx" ON "office_request"("organizationId", "status");

-- CreateIndex
CREATE UNIQUE INDEX "office_execution_requestKey_key" ON "office_execution"("requestKey");

-- CreateIndex
CREATE INDEX "office_execution_requestId_occurredAt_idx" ON "office_execution"("requestId", "occurredAt");

-- CreateIndex
CREATE UNIQUE INDEX "cost_entry_sourceWorkflowId_key" ON "cost_entry"("sourceWorkflowId");

-- AddForeignKey
ALTER TABLE "cost_entry" ADD CONSTRAINT "cost_entry_sourceWorkflowId_fkey" FOREIGN KEY ("sourceWorkflowId") REFERENCES "workflow_instance"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "collab_record" ADD CONSTRAINT "collab_record_officeRequestId_fkey" FOREIGN KEY ("officeRequestId") REFERENCES "office_request"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "office_request" ADD CONSTRAINT "office_request_workflowId_fkey" FOREIGN KEY ("workflowId") REFERENCES "workflow_instance"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "office_execution" ADD CONSTRAINT "office_execution_requestId_fkey" FOREIGN KEY ("requestId") REFERENCES "office_request"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
