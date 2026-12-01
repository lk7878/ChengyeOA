-- NULL is an unbounded upper endpoint in the existing tstzrange exclusion constraint.
ALTER TABLE "user_permission_grant"
  ALTER COLUMN "validUntil" DROP NOT NULL,
  ADD CONSTRAINT "user_permission_grant_permanent_permission_check" CHECK (
    "validUntil" IS NOT NULL OR "permissionId" = 'permission:payment.cancelled.purge'
  );
