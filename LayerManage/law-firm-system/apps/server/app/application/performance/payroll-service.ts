import { validateHrPayroll } from './hr-payroll-bonus';
import { validatePayrollTotals } from './payroll-workbook';
import { requirePayrollPermission } from './payroll-access';
import { Prisma, PrismaClient } from '@prisma/client';
import { AuthorizationContext, AuthorizationService } from '../authorization/authorization-service';
import { AuditActor } from '../master-data/master-data-types';
import {
  normalizeRequiredText,
  normalizeVersion,
  assertExactKeys,
} from '../../domain/master-data/master-data-validation';
import { MasterDataError } from '../../domain/master-data/master-data-errors';
import { attachmentSelect } from '../approval/approval-attachment-service';
import { fileError } from '../../domain/approval/approval-file-validation';

export interface SavePayrollInput {
  title: string;
  period: string;
  attachmentId: string;
  version?: number;
}
export const payrollInclude = {
  attachment: { select: attachmentSelect },
  workflow: { select: { id: true, status: true } },
  instance: { select: { id: true, status: true } },
} as const;
const payrollWithLinks = {
  ...payrollInclude,
  hrBonuses: { include: { performance: { select: { period: true, type: true } } } },
  hrBonusImport: true,
  _count: { select: { caseSettlements: true, casePayAdjustments: true } },
  caseSettlements: { select: { status: true } },
  casePayAdjustments: { select: { status: true } },
  disbursement: { include: { attachment: { select: { id: true, fileName: true } } } },
  voidRequests: {
    orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
    take: 1,
    include: { replacement: { select: { id: true, title: true, period: true } } },
  },
  correctionOf: { select: { batch: { select: { id: true, title: true, period: true } } } },
} satisfies Prisma.PayrollBatchInclude;

type PayrollWithLinks = Prisma.PayrollBatchGetPayload<{ include: typeof payrollWithLinks }>;

function payrollPeriod(value: unknown) {
  const period = normalizeRequiredText(value, 7, 7);
  if (!/^\d{4}-(0[1-9]|1[0-2])$/.test(period)) throw new MasterDataError('VALIDATION_FAILED', 400);
  return period;
}

function hasBatchLinks(row: PayrollWithLinks) {
  return !!(row.instanceId || row.workflowInstanceId || row._count.caseSettlements || row._count.casePayAdjustments || row.hrBonusImport || row.hrBonuses.length);
}

// Releasing an import restores the workbook and clears the live links; the audit still records that it entered payroll.
function payrollImports(db: Prisma.TransactionClient, ids: string[]) {
  return db.operationLog.findMany({
    where: { targetId: { in: ids }, OR: [{ targetType: 'CASE_PERFORMANCE', action: 'CASE_PAY_PAYROLL' }, { targetType: 'HR_PAYROLL_BONUS', action: 'HR_BONUS_PAYROLL' }] },
    select: { targetId: true },
  });
}

async function payrollAccountNames(db: Prisma.TransactionClient, rows: PayrollWithLinks[]) {
  const ids = [...new Set(rows.flatMap(row => [
    ...row.voidRequests.flatMap(request => [request.requesterId, ...(request.decidedBy ? [request.decidedBy] : [])]),
    ...(row.disbursement ? [row.disbursement.registeredBy] : []),
  ]))];
  const users = await db.user.findMany({
    where: { id: { in: ids } }, select: { id: true, username: true, employee: { select: { name: true } } },
  });
  return new Map(users.map(user => [user.id, user.employee?.name ?? user.username]));
}

function payrollView(row: PayrollWithLinks, previouslyImported: boolean, names = new Map<string, string>()) {
  const { _count, casePayAdjustments, caseSettlements, voidRequests, correctionOf, ...batch } = row;
  const instance = batch.workflow ?? batch.instance;
  const draftEditable = !hasBatchLinks(row) && !previouslyImported;
  const voidRequest = voidRequests[0] ?? null;
  const paymentSummary = {
    bonuses: row.hrBonuses.length,
    bonusesPaid: row.hrBonuses.filter(r => r.status === 'PAID').length,
    settlements: caseSettlements.length,
    adjustments: casePayAdjustments.length,
    settled: caseSettlements.filter(row => row.status === 'PAID').length,
    adjusted: casePayAdjustments.filter(row => row.status === 'RECORDED').length,
  };
  const hasPayment = !!batch.disbursement || paymentSummary.settled + paymentSummary.adjusted + paymentSummary.bonusesPaid > 0;
  const approvedAndActive = instance?.status === 'APPROVED' &&
    voidRequest?.status !== 'PENDING' && voidRequest?.status !== 'APPROVED';
  return {
    ...batch, instance, draftEditable,
    canImportHrBonuses: !instance && !row.hrBonusImport,
    canReleaseHrBonuses: !!row.hrBonusImport && !row.hrBonusImport.releasedAt && ['DRAFT', 'WITHDRAWN', 'REJECTED'].includes(instance?.status ?? 'DRAFT'), canDeleteDraft: draftEditable && !correctionOf,
    hasPayrollHistory: previouslyImported || _count.caseSettlements > 0 || _count.casePayAdjustments > 0 || !!row.hrBonusImport,
    correctionOf: correctionOf?.batch ?? null,
    voidRequest: voidRequest && {
      ...voidRequest,
      requesterName: names.get(voidRequest.requesterId),
      deciderName: voidRequest.decidedBy ? names.get(voidRequest.decidedBy) : null,
    },
    hasPayment, paymentSummary,
    disbursement: batch.disbursement && {
      ...batch.disbursement,
      registeredByName: names.get(batch.disbursement.registeredBy),
    },
    canRegisterDisbursement: approvedAndActive && !batch.disbursement,
    canRequestVoid: approvedAndActive && !hasPayment,
  };
}

function payrollAuditValues(row: { title: string; period: string; attachmentId: string; version: number }) {
  const { title, period, attachmentId, version } = row;
  return { title, period, attachmentId, version };
}

export class PayrollService {
  private auth = new AuthorizationService();
  constructor(
    private prisma: PrismaClient,
    private actor: AuditActor,
    private context: AuthorizationContext,
  ) {}
  async list(page = 1) {
    requirePayrollPermission(this.context, 'read');
    if (!Number.isSafeInteger(page) || page < 1) throw new MasterDataError('VALIDATION_FAILED', 400);
    const where = { ownerUserId: this.actor.actorUserId };
    const [total, list] = await this.prisma.$transaction([
      this.prisma.payrollBatch.count({ where }),
      this.prisma.payrollBatch.findMany({
        where,
        include: payrollWithLinks,
        take: 20,
        skip: (page - 1) * 20,
        orderBy: [{ createdAt: 'desc' }, { id: 'asc' }],
      }),
    ]);
    const [logs, names] = await Promise.all([payrollImports(this.prisma, list.map(row => row.id)), payrollAccountNames(this.prisma, list)]);
    const imported = new Set(logs.map(log => log.targetId));
    return { list: list.map(row => payrollView(row, imported.has(row.id), names)), total, page };
  }
  async get(id: string) {
    requirePayrollPermission(this.context, 'read');
    const row = await this.prisma.payrollBatch.findFirst({
      where: { id, ownerUserId: this.context.userId },
      include: payrollWithLinks,
    });
    if (!row) fileError('APPROVAL_FILE_NOT_FOUND', 404);
    const [logs, names] = await Promise.all([payrollImports(this.prisma, [row.id]), payrollAccountNames(this.prisma, [row])]);
    return payrollView(row, logs.length > 0, names);
  }

  private async lockEditableDraft(tx: Prisma.TransactionClient, id: string, version: number) {
    const ownerUserId = this.actor.actorUserId;
    await tx.$queryRaw`SELECT id FROM payroll_batch WHERE id = ${id} AND "ownerUserId" = ${ownerUserId} FOR UPDATE`;
    const row = await tx.payrollBatch.findFirst({
      where: { id, ownerUserId },
      include: payrollWithLinks,
    });
    if (!row) fileError('APPROVAL_FILE_NOT_FOUND', 404);
    if (hasBatchLinks(row) || (await payrollImports(tx, [id])).length) fileError('PAYROLL_DRAFT_LOCKED', 409);
    if (row.version !== version) throw new MasterDataError('VERSION_CONFLICT', 409);
    return row;
  }

  private audit(tx: Prisma.TransactionClient, id: string, action: string, before?: object, after?: object) {
    return tx.operationLog.create({
      data: {
        userId: this.actor.actorUserId,
        targetType: 'PAYROLL_BATCH',
        targetId: id,
        action,
        oldValues: before && JSON.stringify(before),
        newValues: after && JSON.stringify(after),
        ip: this.actor.ip,
      },
    });
  }

  async changePeriod(id: string, input: unknown) {
    requirePayrollPermission(this.context, 'update');
    this.auth.requireAction(this.context, 'approval.apply');
    assertExactKeys(input, ['period', 'version']);
    const period = payrollPeriod(input.period);
    const version = normalizeVersion(input.version);
    return this.prisma.$transaction(async tx => {
      const current = await this.lockEditableDraft(tx, id, version);
      if (current.period === period) return payrollView(current, false);
      const row = await tx.payrollBatch.update({
        where: { id },
        data: { period, version: { increment: 1 } },
        include: payrollInclude,
      });
      await this.audit(tx, id, 'PAYROLL_CHANGE_PERIOD', { period: current.period, version }, { period, version: row.version });
      return { ...row, draftEditable: true };
    });
  }

  async remove(id: string, input: unknown) {
    requirePayrollPermission(this.context, 'update');
    this.auth.requireAction(this.context, 'approval.apply');
    assertExactKeys(input, ['version']);
    const version = normalizeVersion(input.version);
    return this.prisma.$transaction(async tx => {
      const current = await this.lockEditableDraft(tx, id, version);
      if (current.correctionOf) fileError('PAYROLL_CORRECTION_LINKED', 409);
      await tx.payrollBatch.delete({ where: { id } });
      await this.audit(tx, id, 'PAYROLL_DELETE_DRAFT', payrollAuditValues(current));
      return { id };
    });
  }

  async save(input: SavePayrollInput, id?: string) {
    requirePayrollPermission(this.context, id ? 'update' : 'create');
    this.auth.requireAction(this.context, 'approval.apply');
    assertExactKeys(input, ['title', 'period', 'attachmentId', 'version']);
    const title = normalizeRequiredText(input.title, 1, 200),
      period = payrollPeriod(input.period),
      attachmentId = normalizeRequiredText(input.attachmentId, 1, 100);
    return this.prisma.$transaction(async (tx) => {
      const current = id ? await this.lockEditableDraft(tx, id, normalizeVersion(input.version)) : undefined;
      await tx.$queryRaw`SELECT id FROM approval_attachment WHERE id = ${attachmentId} FOR UPDATE`;
      const file = await tx.approvalAttachment.findFirst({
        where: { id: attachmentId, ownerUserId: this.actor.actorUserId, instanceId: null, payrollDisbursement: null },
      });
      if (!file || !file.fileName.toLowerCase().endsWith('.xlsx')) fileError('APPROVAL_FILE_INVALID', 400);
      const used = await tx.payrollBatch.findFirst({
        where: { attachmentId, ...(id ? { id: { not: id } } : {}) },
      });
      if (used) fileError('APPROVAL_FILE_FROZEN', 409);
      const row = id
        ? await tx.payrollBatch.update({
            where: { id },
            data: { title, period, attachmentId, version: { increment: 1 } },
            include: payrollInclude,
          })
        : await tx.payrollBatch.create({
            data: { ownerUserId: this.actor.actorUserId, title, period, attachmentId },
            include: payrollInclude,
          });
      await this.audit(tx, row.id, 'PAYROLL_SAVE', current && payrollAuditValues(current), payrollAuditValues(row));
      return { ...row, draftEditable: true };
    });
  }
}

export async function bindPayroll(
  tx: Prisma.TransactionClient,
  id: string,
  version: number,
  instanceId: string,
  attachmentIds: string[],
  actor: AuditActor,
  period: unknown,
) {
  await tx.$queryRaw`SELECT id FROM payroll_batch WHERE id = ${id} FOR UPDATE`;
  const batch = await tx.payrollBatch.findFirst({ where: { id, ownerUserId: actor.actorUserId } });
  if (!batch) fileError('APPROVAL_FILE_NOT_FOUND', 404);
  if (
    batch.period !== period ||
    batch.instanceId || batch.workflowInstanceId ||
    batch.version !== version ||
    attachmentIds.length !== 1 ||
    attachmentIds[0] !== batch.attachmentId
  )
    fileError('APPROVAL_FILE_FROZEN', 409);
  await validateHrPayroll(tx, batch);
  const imported = await tx.caseSettlement.count({ where: { payrollId: id } }) +
    await tx.casePayAdjustment.count({ where: { payrollId: id } });
  if (imported) {
    const file = await tx.approvalAttachment.findUniqueOrThrow({ where: { id: batch.attachmentId }, select: { bytes: true } });
    await validatePayrollTotals(file.bytes);
  }
  await tx.payrollBatch.update({ where: { id }, data: { instanceId, version: { increment: 1 } } });
}
