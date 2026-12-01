-- Retire only the worksheet projection. Preserve case rows, serial values, field IDs and audit references.
UPDATE collab_field f SET archived=true, options=f.options || '{"presentationDisabled":true}'::jsonb
FROM collab_table t WHERE t.id=f."tableId" AND t.source='CASES' AND f.options->>'businessKey'='contractDisplayId';

UPDATE collab_view v SET config=(v.config - 'widths') ||
  CASE WHEN v.config ? 'widths' THEN jsonb_build_object('widths',(v.config->'widths') - f.id) ELSE '{}'::jsonb END ||
  CASE WHEN jsonb_typeof(v.config->'visibleFields')='array' THEN jsonb_build_object('visibleFields',
    COALESCE((SELECT jsonb_agg(x ORDER BY n) FROM jsonb_array_elements(v.config->'visibleFields') WITH ORDINALITY a(x,n) WHERE x <> to_jsonb(f.id)), '[]'::jsonb)) ELSE '{}'::jsonb END,
  version=v.version+1
FROM collab_field f,collab_table t WHERE v."tableId"=t.id AND f."tableId"=t.id AND t.source='CASES' AND f.options->>'businessKey'='contractDisplayId';

UPDATE collab_table SET "schemaVersion"="schemaVersion"+1 WHERE source='CASES';
