import { Prisma } from '@prisma/client';
import { ContractError, CONTRACT_ERROR_CODES } from '../../domain/contract/contract-errors';

/** Approval of a case authorizes finance work before signing/sealing, not arbitrary drafts. */
export const financeContractEligible: Prisma.ContractWhereInput = {
  deletedAt: null,
  NOT: { case: { registrations: { some: { status: 'REVOKED' }, none: { status: 'APPROVED' } } } },
  OR: [
    { status: { in: ['SIGNED', 'EFFECTIVE'] } },
    { status: 'PENDING_SIGN', case: {
      deletedAt: null, status: { in: ['ACCEPTED', 'PROCESSING', 'CLOSED', 'ARCHIVED'] },
      registrations: { some: { status: 'APPROVED' } },
    } },
  ],
};

// Caller holds the contract row lock. Use the same predicate as the selector.
export async function assertFinanceContractEligible(tx: Prisma.TransactionClient, contractId: string) {
  if (!await tx.contract.findFirst({ where: { AND: [{ id: contractId }, financeContractEligible] }, select: { id: true } })) {
    throw new ContractError(CONTRACT_ERROR_CODES.CONTRACT_STATE_TRANSITION_INVALID, 409,
      '合同业务状态不支持财务办理：需合同已签署或生效，或关联案件登记审批已通过；登记审批已撤销、作废、终止及未审批草稿不可办理。');
  }
}

export function assertFinanceContractAmount(contract: { amount: Prisma.Decimal }) {
  if (contract.amount.lte(0)) {
    throw new ContractError(CONTRACT_ERROR_CODES.PAYMENT_CONTRACT_AMOUNT_INVALID, 409,
      '合同可办理金额为零，请先核对正式合同金额');
  }
}
