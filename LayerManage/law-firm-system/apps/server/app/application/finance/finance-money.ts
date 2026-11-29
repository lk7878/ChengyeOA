import { Prisma } from '@prisma/client';
import { fail } from '../collaboration/collaboration-policy';
export function financeMoney(raw: unknown) {
  if (!/^[0-9]+(?:\.[0-9]{1,2})?$/.test(String(raw))) fail('COLLAB_INVALID_VALUE', 422);
  const value = new Prisma.Decimal(String(raw));
  if (!value.greaterThan(0) || value.greaterThan('9999999999999999.99')) fail('COLLAB_INVALID_VALUE', 422);
  return value;
}
