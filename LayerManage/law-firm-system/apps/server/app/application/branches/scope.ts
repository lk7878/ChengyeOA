import type { Prisma } from '@prisma/client';

export const lawyerTypes = ['LAWYER', 'PARTNER', 'SENIOR_LAWYER', 'JUNIOR_LAWYER'];
type Tx = Prisma.TransactionClient;
export async function primaryOffice(db: Tx, employeeId?: string | null, at = new Date()) {
  if (!employeeId) return null;
  const active = await db.employeeAssignment.findMany({
    where: {
      employeeId,
      assignmentType: 'PRIMARY',
      startedAt: { lte: at },
      OR: [{ endedAt: null }, { endedAt: { gt: at } }],
      employee: { status: { not: 'LEAVED' }, deletedAt: null },
      organization: { status: 'ENABLED' },
    },
    select: { organization: { select: { path: true } } },
  });
  if (active.length !== 1) return null;
  const ids = active[0].organization.path.split('/').filter(Boolean);
  const offices = await db.organization.findMany({
    where: { id: { in: ids }, type: 'BRANCH', status: 'ENABLED' },
    select: { id: true, name: true, isHeadquarters: true },
  });
  return offices.length === 1 ? offices[0] : null;
}
export async function localRoles<T>(
  db: Tx,
  employeeId: string | null,
  rows: T[],
  id: (row: T) => string,
  at = new Date(),
) {
  if (!rows.some((r) => id(r).startsWith('branch:'))) return rows;
  const office = await primaryOffice(db, employeeId, at);
  return rows.filter(
    (r) =>
      !id(r).startsWith('branch:') ||
      (office && !office.isHeadquarters && id(r).startsWith('branch:' + office.id + ':')),
  );
}
export async function billingIdentity(db: Tx, employeeId?: string | null) {
  const office = await primaryOffice(db, employeeId);
  if (!office) return null;
  const profile = await db.branchProfile.findUnique({ where: { organizationId: office.id } });
  const s = (profile?.settings ?? {}) as Prisma.JsonObject;
  return {
    ...office,
    monthlyLimit: s.monthlyLimit ?? null,
    personalLimit: s.personalLimit ?? null,
    libraries: Array.isArray(s.libraries) ? s.libraries : [],
  };
}
