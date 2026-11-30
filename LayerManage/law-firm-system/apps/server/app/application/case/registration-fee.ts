import { Prisma } from '@prisma/client';

/** Explicit registration terms take precedence over the legacy Case.fee default of zero. */
export function registeredAgencyFee(value: unknown): Prisma.Decimal | null {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
  const intake = value as Record<string, unknown>;
  for (const key of ['fixedAgencyFee', 'baseAgencyFee']) {
    const amount = intake[key];
    if (typeof amount === 'string' && /^\d{1,16}(\.\d{1,2})?$/.test(amount)) return new Prisma.Decimal(amount);
  }
  return null;
}
export function registeredContractFee(terms: string | null): Prisma.Decimal | null {
  try { return registeredAgencyFee(JSON.parse(terms ?? 'null')); } catch { return null; }
}
