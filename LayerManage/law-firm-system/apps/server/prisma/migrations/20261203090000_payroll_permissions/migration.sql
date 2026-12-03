INSERT INTO "permission" (
  "id", "code", "name", "type", "resource", "action", "riskLevel", "status", "createdAt", "updatedAt"
) VALUES
  ('permission:payroll.read', 'payroll.read', '查看工资表与审批', 'ACTION', 'payroll', 'read', 'HIGH', 'ENABLED', CURRENT_TIMESTAMP, CURRENT_TIMESTAMP),
  ('permission:payroll.create', 'payroll.create', '上传并创建工资草稿', 'ACTION', 'payroll', 'create', 'HIGH', 'ENABLED', CURRENT_TIMESTAMP, CURRENT_TIMESTAMP),
  ('permission:payroll.update', 'payroll.update', '编辑工资草稿及导入案件绩效', 'ACTION', 'payroll', 'update', 'HIGH', 'ENABLED', CURRENT_TIMESTAMP, CURRENT_TIMESTAMP)
ON CONFLICT ("code") DO NOTHING;
