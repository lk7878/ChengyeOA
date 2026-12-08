-- AlterTable
ALTER TABLE "collab_table" ADD COLUMN     "hrLinked" BOOLEAN NOT NULL DEFAULT false;

-- AlterTable
ALTER TABLE "collab_record" ADD COLUMN     "hrEmployeeId" TEXT;

-- CreateTable
CREATE TABLE "hr_recruitment_conversion" (
    "id" TEXT NOT NULL,
    "recordId" TEXT NOT NULL,
    "employeeId" TEXT NOT NULL,
    "actorId" TEXT NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "hr_recruitment_conversion_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "hr_appointment_plan" (
    "id" TEXT NOT NULL,
    "employeeId" TEXT NOT NULL,
    "employeeVersion" INTEGER NOT NULL,
    "actorId" TEXT NOT NULL,
    "organizationId" TEXT NOT NULL,
    "positionId" TEXT NOT NULL,
    "kind" TEXT NOT NULL,
    "effectiveAt" TIMESTAMP(3) NOT NULL,
    "status" TEXT NOT NULL DEFAULT 'PENDING',
    "errorCode" TEXT,
    "completedAt" TIMESTAMP(3),
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "hr_appointment_plan_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "hr_recruitment_conversion_recordId_key" ON "hr_recruitment_conversion"("recordId");

-- CreateIndex
CREATE INDEX "hr_appointment_plan_status_effectiveAt_idx" ON "hr_appointment_plan"("status", "effectiveAt");

-- CreateIndex
CREATE UNIQUE INDEX "collab_record_tableId_hrEmployeeId_key" ON "collab_record"("tableId", "hrEmployeeId");

-- AddForeignKey
ALTER TABLE "collab_record" ADD CONSTRAINT "collab_record_hrEmployeeId_fkey" FOREIGN KEY ("hrEmployeeId") REFERENCES "employee"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "hr_recruitment_conversion" ADD CONSTRAINT "hr_recruitment_conversion_recordId_fkey" FOREIGN KEY ("recordId") REFERENCES "collab_record"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "hr_recruitment_conversion" ADD CONSTRAINT "hr_recruitment_conversion_employeeId_fkey" FOREIGN KEY ("employeeId") REFERENCES "employee"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "hr_appointment_plan" ADD CONSTRAINT "hr_appointment_plan_employeeId_fkey" FOREIGN KEY ("employeeId") REFERENCES "employee"("id") ON DELETE RESTRICT ON UPDATE CASCADE;


UPDATE "collab_table" SET "hrLinked"=true WHERE "inventoryKind" IN ('HR_ROSTER','HR_INTERNS','HR_CONTACTS','HR_HQ_LAWYERS','HR_BRANCH_LAWYERS','HR_LEAVERS','HR_NEW_HIRES');
