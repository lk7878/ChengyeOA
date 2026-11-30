-- Stable financial case link projection. No business amounts, statuses, custom values or IDs are rewritten.
INSERT INTO collab_field(id,"tableId",name,type,options,required,position,archived)
SELECT 'finance-case:'||t.id,t.id,'案件编号','TEXT',jsonb_build_object('businessKey','caseId','businessSource',t.source,'helpText','按案件 UUID 关联展示业务编号，由关联合同或案件财务待办自动确定'),false,
       COALESCE((SELECT max(f.position)+1 FROM collab_field f WHERE f."tableId"=t.id),0),false
FROM collab_table t WHERE t.source IN ('PAYMENTS','INVOICES')
AND NOT EXISTS(SELECT 1 FROM collab_field f WHERE f."tableId"=t.id AND f.options->>'businessKey'='caseId');
UPDATE collab_view v SET config=jsonb_set(v.config,'{visibleFields}',v.config->'visibleFields'||jsonb_build_array(f.id)),version=v.version+1
FROM collab_field f,collab_table t WHERE t.id=v."tableId" AND t.id=f."tableId" AND t.source IN ('PAYMENTS','INVOICES')
AND f.id='finance-case:'||t.id AND jsonb_typeof(v.config->'visibleFields')='array' AND NOT(v.config->'visibleFields' ? f.id);
UPDATE collab_table SET "schemaVersion"="schemaVersion"+1 WHERE source IN ('PAYMENTS','INVOICES');
