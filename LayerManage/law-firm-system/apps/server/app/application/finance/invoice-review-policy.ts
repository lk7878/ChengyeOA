import type { Prisma } from '@prisma/client';
import { effectiveUserRoleWhere } from '../authorization/effective-user-role';

export const invoiceReviewerSelect = {
  id: true,
  username: true,
  employee: { select: { name: true } },
} satisfies Prisma.UserSelect;

type Reviewer = Prisma.UserGetPayload<{ select: typeof invoiceReviewerSelect }>;

export function invoiceReviewerLabel(user: Reviewer): string {
  return user.employee ? `${user.employee.name}（${user.username}）` : user.username;
}

export function activeEmployeeAccountWhere(now = new Date()): Prisma.UserWhereInput {
  return {
    status: 'ENABLED',
    OR: [{ lockedUntil: null }, { lockedUntil: { lte: now } }],
    employee: { deletedAt: null, status: { not: 'LEAVED' } },
  };
}

export function eligibleInvoiceReviewerWhere(submitterId?: string): Prisma.UserWhereInput {
  const now = new Date();
  const activeRole = effectiveUserRoleWhere(now);
  return {
    ...(submitterId ? { id: { not: submitterId } } : {}),
    AND: [activeEmployeeAccountWhere(now)],
    userRoles: {
      none: {
        ...activeRole,
        role: { status: 'ENABLED', code: { in: ['SYSTEM_ADMIN', 'SYSTEM_SUPER_ADMIN'] } },
      },
    },
    OR: [
      { employee: { type: 'PARTNER' } },
      { userRoles: { some: {
        ...activeRole,
        role: {
          status: 'ENABLED',
          type: 'BUSINESS',
          permissions: { some: { permission: { code: 'invoice.review.assigned', status: 'ENABLED' } } },
        },
      } } },
    ],
  };
}
