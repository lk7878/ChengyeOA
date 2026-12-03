import type { Prisma } from '@prisma/client';

const activeStatus = ['PENDING', 'APPROVED'];

export async function lockPayrollBatch(tx: Prisma.TransactionClient, id: string) {
  await tx.$queryRaw`SELECT id FROM payroll_batch WHERE id = ${id} FOR UPDATE`;
}

export async function payrollVoidBlocksPayment(tx: Prisma.TransactionClient, id: string) {
  return !!await tx.payrollVoidRequest.findFirst({
    where: { batchId: id, status: { in: activeStatus } }, select: { id: true },
  });
}
