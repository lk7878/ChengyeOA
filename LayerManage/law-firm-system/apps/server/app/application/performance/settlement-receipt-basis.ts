import { Prisma } from '@prisma/client';
import { readCaseReceiptTotals, lockCaseReceiptLedger, type CaseReceiptTotals } from '../finance/case-net-receipts';
import { check } from '../../domain/workflow/schema';

type SettlementBasis = {
  caseId: string; basisAmount: Prisma.Decimal; snapshot: Prisma.JsonValue;
};

export function settlementReceiptIsCurrent(row: SettlementBasis, totals?: CaseReceiptTotals) {
  const snapshot = row.snapshot as { source?: { received?: string }; basis?: string };
  const received = snapshot?.source?.received;
  return Boolean(totals && snapshot?.basis === 'received' && typeof received === 'string' &&
    /^\d+(\.\d{1,2})?$/.test(received) && totals.net.eq(received) && row.basisAmount.lte(totals.net));
}

export async function requireCurrentSettlementReceipts(tx: Prisma.TransactionClient, rows: SettlementBasis[]) {
  if (!rows.length) return;
  const ids = [...new Set(rows.map(row => row.caseId))];
  await lockCaseReceiptLedger(tx, ids);
  const totals = await readCaseReceiptTotals(tx, ids);
  check(rows.every(row => settlementReceiptIsCurrent(row, totals.get(row.caseId))),
    '案件净到账已变化或采用旧结算口径，请退回并按最新净到账重算后再办理', 409);
}

export async function requireSettlementReadyForPayment(
  tx: Prisma.TransactionClient,
  row: SettlementBasis & { id: string },
  current: CaseReceiptTotals | undefined,
  prefix = '',
) {
  if (settlementReceiptIsCurrent(row, current)) return;
  const correction = await tx.casePayAdjustment.findFirst({
    where: { settlementId: row.id, status: 'RECORDED' },
    orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
    select: { netAmount: true },
  });
  check(current && correction?.netAmount.eq(current.net),
    prefix + '案件净到账已变化，请先办理已审批工资的绩效调整', 409);
}
