import { Prisma } from '@prisma/client';

/** Deleting one's unsubmitted/returned/withdrawn intake is narrower than the general case.delete permission. */
export function ownRegistrationDraftWhere(userId: string): Prisma.CaseWhereInput {
  return {
    createdBy: userId,
    deletedAt: null,
    status: 'PENDING',
    registrationRequired: true,
    contractId: null,
    registrations: { none: { status: { notIn: ['WITHDRAWN', 'REJECTED'] } } },
    financeTask: { is: null },
    sealRequest: { is: null },
    caseSettlement: { is: null },
    lifecycleLinks: { none: {} },
    costEntries: { none: {} },
    sopInstances: { none: {} },
    qualitySamples: { none: {} },
    assessments: { none: {} },
  };
}
