-- Additive identifiers; never rewrite a case number, historical serial or contract number.
CREATE TABLE "case_number_rule" ("version" INTEGER PRIMARY KEY, "prefix" TEXT NOT NULL, "digits" INTEGER NOT NULL CHECK ("digits" BETWEEN 4 AND 9), "effectiveAt" TIMESTAMP(3) NOT NULL, "branches" JSONB NOT NULL, "createdBy" TEXT, "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP);
CREATE TABLE "case_number_counter" ("organizationId" TEXT NOT NULL, "year" INTEGER NOT NULL, "lastSerial" INTEGER NOT NULL DEFAULT 0, PRIMARY KEY ("organizationId", "year"));
CREATE TABLE "case_number_reservation" ("number" TEXT PRIMARY KEY, "caseId" TEXT NOT NULL UNIQUE, "organizationId" TEXT NOT NULL, "organizationCode" TEXT NOT NULL, "year" INTEGER NOT NULL, "serial" INTEGER NOT NULL, "ruleVersion" INTEGER NOT NULL, "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP, UNIQUE ("organizationId", "year", "serial"));
-- Explicit initial organization mapping. Other organizations use their existing stable codes.
INSERT INTO "case_number_rule" ("version","prefix","digits","effectiveAt","branches")
SELECT 1,'CY',6,CURRENT_TIMESTAMP,COALESCE(jsonb_agg(jsonb_build_object('organizationId',id,'code',CASE name
 WHEN '重庆承业律师事务所（总所）' THEN 'CQHQ' WHEN '重庆承业（贵阳）律师事务所' THEN 'GY'
 WHEN '重庆承业（万州）律师事务所' THEN 'WZ' WHEN '重庆承业（成都）律师事务所' THEN 'CD'
 WHEN '重庆承业（绵阳）律师事务所' THEN 'MY' WHEN '重庆承业（铜梁）律师事务所' THEN 'TL'
 WHEN '重庆承业（黔江）律师事务所' THEN 'QJ' ELSE code END)), '[]'::jsonb)
FROM organization WHERE status='ENABLED' AND (type='BRANCH' OR name='重庆承业（黔江）律师事务所');
ALTER TABLE payment ADD COLUMN "caseId" TEXT REFERENCES "case"(id) ON DELETE RESTRICT;
ALTER TABLE invoice_request ADD COLUMN "caseId" TEXT REFERENCES "case"(id) ON DELETE RESTRICT;
CREATE INDEX payment_caseId_idx ON payment("caseId");
CREATE INDEX invoice_request_caseId_idx ON invoice_request("caseId");
-- Only unambiguous existing ID chains are backfilled, including historical records.
UPDATE payment p SET "caseId"=c.id FROM "case" c WHERE p."contractId"=c."contractId";
UPDATE payment p SET "caseId"=t."caseId" FROM case_finance_task t WHERE p."contractId" IS NULL AND p."financeTaskId"=t.id;
UPDATE invoice_request i SET "caseId"=c.id FROM "case" c WHERE i."contractId"=c."contractId";
-- Preserve field IDs and dependency bindings. Only presentation changes.
UPDATE collab_field f SET options=f.options || '{"displayName":"历史序号","displayHelp":"原案件编号ID，保留用于历史查询"}'::jsonb
FROM collab_table t WHERE t.id=f."tableId" AND t.source='CASES' AND f.options->>'businessKey'='contractDisplayId';
UPDATE collab_field f SET archived=false, options=(f.options - 'presentationDisabled') || '{"displayName":"案件编号"}'::jsonb
FROM collab_table t WHERE t.id=f."tableId" AND t.source='CASES' AND f.options->>'businessKey'='caseNo';
-- Include the canonical number first in views with explicit column lists, keeping every old column.
UPDATE collab_view v SET config=jsonb_set(v.config,'{visibleFields}',jsonb_build_array(f.id) || COALESCE((SELECT jsonb_agg(x) FROM jsonb_array_elements(v.config->'visibleFields') x WHERE x <> to_jsonb(f.id)), '[]'::jsonb)),version=v.version+1
FROM collab_field f,collab_table t WHERE v."tableId"=t.id AND f."tableId"=t.id AND t.source='CASES' AND f.options->>'businessKey'='caseNo' AND jsonb_typeof(v.config->'visibleFields')='array';
INSERT INTO collab_field (id,"tableId",name,type,options,required,position,archived)
SELECT 'admin-case:'||t.id,t.id,'关联案件','RELATION','{"inventoryKey":"关联案件","targetSource":"CASES"}'::jsonb,false,7,false
FROM collab_table t WHERE t."inventoryKind"='ADMIN_SEAL' AND NOT EXISTS(SELECT 1 FROM collab_field f WHERE f."tableId"=t.id AND f.options->>'targetSource'='CASES');
UPDATE collab_table SET "schemaVersion"="schemaVersion"+1 WHERE source='CASES' OR "inventoryKind"='ADMIN_SEAL';
-- Surface the new optional association in existing seal views without dropping any custom columns.
UPDATE collab_view v SET config=jsonb_set(v.config,'{visibleFields}',v.config->'visibleFields' || jsonb_build_array(f.id)),version=v.version+1
FROM collab_field f,collab_table t WHERE v."tableId"=t.id AND f."tableId"=t.id AND t."inventoryKind"='ADMIN_SEAL'
AND f.options->>'targetSource'='CASES' AND jsonb_typeof(v.config->'visibleFields')='array' AND NOT (v.config->'visibleFields' ? f.id);
