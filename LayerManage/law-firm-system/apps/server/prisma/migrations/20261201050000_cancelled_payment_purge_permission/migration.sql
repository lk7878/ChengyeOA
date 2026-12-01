INSERT INTO "permission" (
  "id", "code", "name", "type", "resource", "action", "riskLevel", "status", "createdAt", "updatedAt"
) VALUES (
  'permission:payment.cancelled.purge', 'payment.cancelled.purge', '彻底删除本人已取消收款',
  'SPECIAL', 'payment', 'purge', 'CRITICAL', 'ENABLED', CURRENT_TIMESTAMP, CURRENT_TIMESTAMP
)
ON CONFLICT ("code") DO NOTHING;
