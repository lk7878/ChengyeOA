ALTER TABLE "collab_base" ADD COLUMN "inventoryManaged" BOOLEAN NOT NULL DEFAULT false;
ALTER TABLE "inventory_item" ADD COLUMN "baseId" TEXT REFERENCES "collab_base"("id") ON DELETE RESTRICT;
CREATE INDEX "inventory_item_baseId_idx" ON "inventory_item"("baseId");
CREATE UNIQUE INDEX "inventory_item_baseId_name_specification_unit_key" ON "inventory_item"("baseId","name","specification","unit");
ALTER TABLE "inventory_movement" ADD COLUMN "sourceRecordId" TEXT REFERENCES "collab_record"("id") ON DELETE RESTRICT, ADD COLUMN "stockDocumentId" TEXT;
CREATE UNIQUE INDEX "inventory_movement_sourceRecordId_key" ON "inventory_movement"("sourceRecordId");
CREATE INDEX "inventory_movement_stockDocumentId_idx" ON "inventory_movement"("stockDocumentId");
CREATE TABLE "stock_document" (
 "id" TEXT PRIMARY KEY, "baseId" TEXT NOT NULL REFERENCES "collab_base"("id") ON DELETE RESTRICT,
 "kind" TEXT NOT NULL, "status" TEXT NOT NULL, "number" TEXT NOT NULL UNIQUE, "requestKey" TEXT NOT NULL UNIQUE, "requestHash" TEXT NOT NULL,
 "lines" JSONB NOT NULL, "amount" DECIMAL(18,2) NOT NULL DEFAULT 0, "reason" TEXT NOT NULL, "supplier" TEXT,
 "claimantId" TEXT REFERENCES "user"("id"),
 "createdBy" TEXT NOT NULL REFERENCES "user"("id"), "reviewerId" TEXT REFERENCES "user"("id"), "reviewedBy" TEXT REFERENCES "user"("id"),
 "reviewNote" TEXT, "workflowId" TEXT UNIQUE REFERENCES "workflow_instance"("id"), "version" INTEGER NOT NULL DEFAULT 1,
 "occurredAt" TIMESTAMP(3) NOT NULL, "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP, "reviewedAt" TIMESTAMP(3)
);
CREATE INDEX "stock_document_baseId_kind_status_idx" ON "stock_document"("baseId","kind","status");
ALTER TABLE "inventory_movement" ADD CONSTRAINT "inventory_movement_stock_document_fk" FOREIGN KEY ("stockDocumentId") REFERENCES "stock_document"("id");
ALTER TABLE "collab_record" ADD COLUMN "stockItemId" TEXT REFERENCES "inventory_item"("id"), ADD COLUMN "stockDocumentId" TEXT REFERENCES "stock_document"("id");

ALTER TABLE "collab_table" ADD COLUMN "inventoryManaged" BOOLEAN NOT NULL DEFAULT false;
