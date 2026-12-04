INSERT INTO "permission" ("id","code","name","type","resource","action","riskLevel","status","createdAt","updatedAt")
VALUES ('permission:analytics.overview.read','analytics.overview.read','查看经营概览','SPECIAL','analytics','read','HIGH','ENABLED',CURRENT_TIMESTAMP,CURRENT_TIMESTAMP)
ON CONFLICT ("code") DO NOTHING;
