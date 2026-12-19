CREATE TABLE "branch_template_release" (
  "version" INTEGER PRIMARY KEY CHECK ("version" > 2),
  "title" TEXT NOT NULL,
  "digest" TEXT NOT NULL,
  "manifest" JSONB NOT NULL,
  "changes" JSONB NOT NULL,
  "publishedBy" TEXT NOT NULL,
  "publishedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP
);
