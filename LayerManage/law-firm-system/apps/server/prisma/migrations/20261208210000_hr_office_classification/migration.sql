ALTER TABLE "organization" ADD COLUMN "isHeadquarters" BOOLEAN NOT NULL DEFAULT false;
ALTER TABLE "organization" ADD CONSTRAINT "organization_headquarters_type_check" CHECK (NOT "isHeadquarters" OR type = 'BRANCH');
