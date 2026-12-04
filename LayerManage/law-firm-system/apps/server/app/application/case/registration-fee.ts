import { Prisma, type Case } from '@prisma/client';

export function recordedContractAmount(value: unknown): Prisma.Decimal | null {
  return typeof value === 'string' && /^\d{1,16}(\.\d{1,2})?$/.test(value.trim())
    ? new Prisma.Decimal(value.trim()) : null;
}

/** Explicit registration terms take precedence over the legacy Case.fee default of zero. */
export function registeredAgencyFee(value: unknown): Prisma.Decimal | null {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
  const intake = value as Record<string, unknown>;
  for (const key of ['fixedAgencyFee', 'baseAgencyFee']) {
    const amount = recordedContractAmount(intake[key]);
    if (amount) return amount;
  }
  return null;
}
export function registrationContractAmount(intake: unknown, fee: Prisma.Decimal) {
  return registeredAgencyFee(intake) ?? (fee.gt(0) ? fee : null);
}

export function approvalContractAmount(content: Prisma.JsonValue) {
  const fields = content && typeof content === 'object' && !Array.isArray(content) ? content : {};
  return { amount: recordedContractAmount(fields.contractAmount),
    zeroReason: typeof fields.zeroAmountReason === 'string' ? fields.zeroAmountReason : null };
}
export function registeredContractFee(terms: string | null): Prisma.Decimal | null {
  try { return registeredAgencyFee(JSON.parse(terms ?? 'null')); } catch { return null; }
}

export async function caseRegistrationAmount(db: Prisma.TransactionClient, row: Pick<Case, 'intakeData' | 'fee' | 'contractId'>) {
  const amount = registrationContractAmount(row.intakeData, row.fee);
  if (amount || !row.contractId) return amount;
  const contract = await db.contract.findFirst({ where: { id: row.contractId, deletedAt: null,
    status: { in: ['SIGNED', 'EFFECTIVE'] } }, select: { amount: true } });
  return contract?.amount ?? null;
}
