ALTER TABLE "case_finance_task"
  ADD COLUMN "collectionNotRequiredReason" TEXT,
  ADD COLUMN "invoiceNotRequiredReason" TEXT,
  ADD COLUMN "invoiceNotRequiredThrough" DECIMAL(18,2);
