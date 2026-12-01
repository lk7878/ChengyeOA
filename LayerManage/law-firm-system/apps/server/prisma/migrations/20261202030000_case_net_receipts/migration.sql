BEGIN;

CREATE TEMP TABLE case_receipt_worksheets ON COMMIT DROP AS
SELECT t.id AS table_id, f.id AS gross_id, f.position AS gross_position
FROM collab_table t JOIN collab_field f ON f."tableId"=t.id
WHERE t.source='CASES' AND NOT t.archived AND NOT f.archived AND f.options->>'businessKey'='receiptTotal';

UPDATE collab_field f SET name='累计确认到账'
FROM case_receipt_worksheets t
WHERE f.id=t.gross_id AND f.name='累计收款总额'
  AND NOT EXISTS (SELECT 1 FROM collab_field x WHERE x."tableId"=t.table_id AND x.name='累计确认到账' AND NOT x.archived);

-- Reuse the original ID of the synchronized contract column when it was stopped.
WITH contract_columns AS (
  SELECT DISTINCT ON (f."tableId") f.id, f."tableId", f.name
  FROM collab_field f JOIN case_receipt_worksheets t ON t.table_id=f."tableId"
  WHERE f.options->>'businessKey'='contractAmount'
  ORDER BY f."tableId", f.archived, f.position, f.id
)
UPDATE collab_field f SET archived=false
FROM contract_columns c
WHERE f.id=c.id AND f.archived AND NOT EXISTS (
  SELECT 1 FROM collab_field x WHERE x."tableId"=c."tableId" AND x.name=c.name AND NOT x.archived
);

INSERT INTO collab_field (id,"tableId",name,type,position,options)
SELECT gen_random_uuid()::text,t.table_id,k.name,'CURRENCY',t.gross_position,
  jsonb_build_object('businessKey', k.key, 'businessSource', 'CASES')
FROM case_receipt_worksheets t
CROSS JOIN (VALUES ('contractAmount','合同金额（同步）'),('refundTotal','累计已退费'),('netReceiptTotal','累计净到账')) k(key,name)
WHERE NOT EXISTS (
  SELECT 1 FROM collab_field f WHERE f."tableId"=t.table_id AND NOT f.archived AND f.options->>'businessKey'=k.key
)
ON CONFLICT DO NOTHING;

CREATE TEMP TABLE case_receipt_columns ON COMMIT DROP AS
SELECT t.table_id,t.gross_position,k.sort,f.id
FROM case_receipt_worksheets t
CROSS JOIN (VALUES ('contractAmount',0),('receiptTotal',1),('refundTotal',2),('netReceiptTotal',3)) k(key,sort)
JOIN LATERAL (
  SELECT id FROM collab_field f
  WHERE f."tableId"=t.table_id AND NOT f.archived AND f.options->>'businessKey'=k.key
  ORDER BY f.position,f.id LIMIT 1
) f ON true;

UPDATE collab_field f SET position=f.position+4
FROM case_receipt_worksheets t
WHERE f."tableId"=t.table_id AND f.position>=t.gross_position AND NOT EXISTS (
  SELECT 1 FROM case_receipt_columns c WHERE c.id=f.id
);

UPDATE collab_field f SET position=c.gross_position+c.sort
FROM case_receipt_columns c WHERE f.id=c.id;

-- Open the four columns together in shared default views while preserving personal views.
WITH editable_views AS (
  SELECT v.id,v."tableId",t.gross_id,
    CASE WHEN jsonb_typeof(v.config->'visibleFields')='array'
      THEN v.config->'visibleFields'
      ELSE COALESCE((SELECT jsonb_agg(f.id ORDER BY f.position,f.id)
        FROM collab_field f WHERE f."tableId"=v."tableId" AND NOT f.archived),'[]'::jsonb)
    END AS fields
  FROM collab_view v JOIN case_receipt_worksheets t ON t.table_id=v."tableId"
  WHERE v.shared AND v."isDefault"
), next_views AS (
  SELECT v.id,(
    SELECT jsonb_agg(x.id ORDER BY x.slot,x.sort)
    FROM (
      SELECT a.id,a.nr AS slot,0 AS sort FROM jsonb_array_elements_text(v.fields) WITH ORDINALITY a(id,nr)
      WHERE NOT EXISTS (SELECT 1 FROM case_receipt_columns c WHERE c.table_id=v."tableId" AND c.id=a.id)
      UNION ALL
      SELECT c.id,COALESCE((SELECT min(a.nr) FROM jsonb_array_elements_text(v.fields) WITH ORDINALITY a(id,nr)
        WHERE a.id=v.gross_id),jsonb_array_length(v.fields)+1),c.sort
      FROM case_receipt_columns c WHERE c.table_id=v."tableId"
    ) x
  ) AS fields FROM editable_views v
)
UPDATE collab_view v SET config=jsonb_set(v.config,'{visibleFields}',n.fields,true),version=v.version+1
FROM next_views n WHERE v.id=n.id;

UPDATE collab_table t SET "schemaVersion"=t."schemaVersion"+1 FROM case_receipt_worksheets m WHERE t.id=m.table_id;

COMMIT;
