CREATE TABLE "case_source_policy" (
  "id" TEXT PRIMARY KEY CHECK ("id" = 'default'),
  "requiredForNewCases" BOOLEAN NOT NULL DEFAULT false,
  "version" INTEGER NOT NULL DEFAULT 1
);
