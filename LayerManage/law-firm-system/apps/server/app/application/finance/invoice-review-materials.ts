import { Prisma } from '@prisma/client';
import type { Contract } from '@prisma/client';

export const INVOICE_REVIEW_MATERIALS = 'invoice.review.materials';

type SnapshotSource = 'SUBMITTED' | 'BACKFILLED';

interface ReviewSnapshot {
  source: SnapshotSource;
  capturedAt: string;
  contractNo: string;
  contractAmount: string;
  customerName: string;
  caseId: string | null;
  caseNo: string | null;
  submitterName: string | null;
  fileIds: string[];
}

export type InvoiceReviewMaterialsView = Omit<ReviewSnapshot, 'caseId' | 'fileIds'> & {
  attachments: { id: string; fileName: string }[];
  attachmentsAvailable: boolean;
};

export async function captureInvoiceReviewMaterials(
  tx: Prisma.TransactionClient,
  contract: Pick<Contract, 'id' | 'contractNo' | 'amount' | 'customerId' | 'status'>,
  caseId: string | null,
  submitterId: string,
  source: SnapshotSource,
): Promise<Prisma.InputJsonObject> {
  const customer = await tx.customer.findUniqueOrThrow({ where: { id: contract.customerId }, select: { name: true } });
  const submitter = await tx.user.findUnique({
    where: { id: submitterId },
    select: { username: true, employee: { select: { name: true } } },
  });
  const linkedCase = caseId ? await tx.case.findFirst({
    where: { id: caseId, contractId: contract.id, deletedAt: null },
    select: { id: true, caseNo: true, sealRequest: { select: { contractId: true, status: true, stampedFileIds: true } } },
  }) : null;
  let fileIds: string[] = [];
  if (linkedCase) {
    const seal = linkedCase.sealRequest;
    const fileScope = seal?.status === 'STAMPED' && seal.contractId === contract.id
      ? { id: { in: stringIds(seal.stampedFileIds) } }
      : ['SIGNED', 'EFFECTIVE'].includes(contract.status) ? { category: '合同附件' } : { id: { in: [] } };
    const files = await tx.caseFile.findMany({
      where: { caseId: linkedCase.id, retiredAt: null, ...fileScope },
      orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
      select: { id: true },
    });
    fileIds = files.map(file => file.id);
  }
  const snapshot: ReviewSnapshot = {
    source,
    capturedAt: new Date().toISOString(),
    contractNo: contract.contractNo,
    contractAmount: contract.amount.toFixed(2),
    customerName: customer.name,
    caseId: linkedCase?.id ?? null,
    caseNo: linkedCase?.caseNo ?? null,
    submitterName: submitter?.employee?.name ?? submitter?.username ?? null,
    fileIds,
  };
  return { ...snapshot };
}

function stringIds(value: unknown): string[] {
  return Array.isArray(value) ? value.filter((id): id is string => typeof id === 'string' && id.length > 0) : [];
}

export function parseInvoiceReviewMaterials(value: Prisma.JsonValue): ReviewSnapshot | null {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
  const { source, capturedAt, contractNo, contractAmount, customerName, caseId, caseNo, submitterName, fileIds } = value;
  if ((source !== 'SUBMITTED' && source !== 'BACKFILLED') ||
    typeof capturedAt !== 'string' || typeof contractNo !== 'string' || typeof contractAmount !== 'string' ||
    typeof customerName !== 'string' || (caseId !== null && typeof caseId !== 'string') ||
    (caseNo !== null && typeof caseNo !== 'string') || (submitterName !== null && typeof submitterName !== 'string')) return null;
  return {
    source, capturedAt, contractNo, contractAmount, customerName,
    caseId: typeof caseId === 'string' ? caseId : null,
    caseNo: typeof caseNo === 'string' ? caseNo : null,
    submitterName: typeof submitterName === 'string' ? submitterName : null,
    fileIds: stringIds(fileIds),
  };
}

export function invoiceReviewFileScope(snapshot: ReviewSnapshot, contractId: string): Prisma.CaseFileWhereInput {
  return {
    id: { in: snapshot.fileIds },
    caseId: snapshot.caseId ?? '',
    retiredAt: null,
    case: { deletedAt: null, contractId },
  };
}
