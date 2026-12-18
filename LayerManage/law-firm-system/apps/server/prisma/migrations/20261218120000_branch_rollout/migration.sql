CREATE TABLE "branch_profile" (
  "organizationId" TEXT PRIMARY KEY, "revision" INTEGER NOT NULL DEFAULT 1,
  "template" INTEGER NOT NULL, "structure" JSONB NOT NULL, "settings" JSONB NOT NULL,
  "updatedBy" TEXT NOT NULL, "updatedAt" TIMESTAMP(3) NOT NULL
);
CREATE TABLE "branch_statement" (
  "organizationId" TEXT NOT NULL, "month" TEXT NOT NULL, "digest" TEXT NOT NULL,
  "amount" DECIMAL(18,2) NOT NULL, "pending" INTEGER NOT NULL, "usage" JSONB NOT NULL,
  "importedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP, "costId" TEXT,
  PRIMARY KEY ("organizationId","month")
);
CREATE UNIQUE INDEX "branch_statement_costId_key" ON "branch_statement"("costId");
