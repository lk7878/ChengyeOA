import { Prisma } from '@prisma/client';

// One row per item, independent of the console's limit on recent movements.
export function stockTotalsSql(baseId: string) {
  return Prisma.sql`SELECT i.id AS "itemId",
    COALESCE(sum(m.quantity) FILTER (WHERE m.action='OPENING'),0) AS opening,
    COALESCE(sum(m.quantity) FILTER (WHERE m.action='INBOUND'),0) AS received,
    COALESCE(-sum(m.quantity) FILTER (WHERE m.action='OUTBOUND'),0) AS issued,
    COALESCE(sum(m.quantity) FILTER (WHERE m.action='ADJUST' AND m.quantity>0),0) AS surplus,
    COALESCE(-sum(m.quantity) FILTER (WHERE m.action='ADJUST' AND m.quantity<0),0) AS shortage
    FROM inventory_item i LEFT JOIN inventory_movement m ON m."itemId"=i.id
    WHERE i."baseId"=${baseId} GROUP BY i.id`;
}
export type StockTotals = { itemId: string; opening: Prisma.Decimal; received: Prisma.Decimal; issued: Prisma.Decimal;
  surplus: Prisma.Decimal; shortage: Prisma.Decimal };
