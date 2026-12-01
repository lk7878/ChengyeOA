import { randomUUID } from 'node:crypto';
import type { PrismaClient } from '@prisma/client';

export function createInvoiceEmployeeFixture(db: PrismaClient, type: string) {
  return db.employee.create({ data: {
    employeeNo: `INVOICE-${randomUUID()}`,
    name: '测试开票人员',
    phone: '13900000000',
    type,
    entryDate: new Date('2025-01-01'),
    status: 'FORMAL',
  } });
}

export async function createInvoiceReviewerFixture(db: PrismaClient, type = 'PARTNER') {
  const employee = await createInvoiceEmployeeFixture(db, type);
  return db.user.create({ data: {
    username: `invoice-reviewer-${randomUUID()}`,
    password: 'unused',
    employeeId: employee.id,
  } });
}

export const issuedInvoiceFixture = {
  fileName: '合成发票.pdf',
  base64: Buffer.from('%PDF-1.4\n% Synthetic invoice attachment\n').toString('base64'),
};
