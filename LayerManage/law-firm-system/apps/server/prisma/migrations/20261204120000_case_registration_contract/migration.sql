ALTER TABLE case_registration ADD COLUMN "submittedContractFiles" JSONB;
-- Keep legacy intake JSON and approval snapshots intact. Existing field IDs preserve view layout and field grants.
UPDATE collab_field f SET name='是否需要签署合同', type='SINGLE_SELECT', options=f.options || '{"businessKey":"intake.contractSigning","choices":[{"id":"需要签署","name":"需要签署"},{"id":"无需签署","name":"无需签署"}]}'::jsonb
FROM collab_table t WHERE f."tableId"=t.id AND t.source='CASES' AND f.options->>'businessKey'='intake.contractMissing';
UPDATE collab_table SET "schemaVersion"="schemaVersion"+1 WHERE source='CASES';
