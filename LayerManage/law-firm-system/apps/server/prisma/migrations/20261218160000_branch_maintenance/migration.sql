-- Protect existing installations. Only newly provisioned offices explicitly enter trial.
ALTER TABLE "branch_profile" ADD COLUMN "mode" TEXT NOT NULL DEFAULT 'LIVE'
  CHECK ("mode" IN ('TRIAL','LIVE'));
CREATE TABLE "branch_backup" (
  "id" TEXT PRIMARY KEY, "organizationId" TEXT NOT NULL, "revision" INTEGER NOT NULL,
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP, "createdBy" TEXT NOT NULL,
  "ciphertext" BYTEA NOT NULL
);
CREATE UNIQUE INDEX "branch_backup_organizationId_revision_key" ON "branch_backup"("organizationId","revision");
