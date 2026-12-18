ALTER TABLE inventory_item ADD COLUMN "customVersion" TEXT, ADD COLUMN manufacturer TEXT, ADD COLUMN "designReference" TEXT;
CREATE UNIQUE INDEX "inventory_item_baseId_kind_name_specification_unit_key"
  ON inventory_item("baseId", kind, name, specification, unit);
DROP INDEX "inventory_item_baseId_name_specification_unit_key";

ALTER TABLE inventory_movement DROP CONSTRAINT inventory_movement_direction,
  ADD CONSTRAINT inventory_movement_direction CHECK (
    (action = 'INBOUND' AND quantity > 0 AND "employeeId" IS NULL) OR
    (action = 'OUTBOUND' AND quantity < 0 AND "employeeId" IS NOT NULL) OR
    (action = 'ADJUST' AND quantity <> 0) OR
    (action = 'OPENING' AND quantity >= 0 AND "beforeStock" = 0 AND "employeeId" IS NULL AND "stockDocumentId" IS NOT NULL));
CREATE UNIQUE INDEX inventory_one_opening_per_item ON inventory_movement("itemId") WHERE action = 'OPENING';

ALTER TABLE office_request ADD COLUMN "officeCost" DECIMAL(18,2), ADD COLUMN "customizedCost" DECIMAL(18,2),
  ADD CONSTRAINT office_cost_breakdown CHECK (
    ("officeCost" IS NULL AND "customizedCost" IS NULL) OR
    ("officeCost" IS NOT NULL AND "customizedCost" IS NOT NULL AND "officeCost" >= 0 AND "customizedCost" >= 0
     AND "officeCost" + "customizedCost" = "approvedAmount"));
-- Before classification every linked purchase was an office purchase.
UPDATE office_request r SET "officeCost" = r."approvedAmount", "customizedCost" = 0
WHERE r."approvedAt" IS NOT NULL AND EXISTS
  (SELECT 1 FROM stock_document d WHERE d."workflowId" = r."workflowId" AND d.kind = 'RECEIPT');
