import { caseNumberSearch } from '../case/case-numbering';
import fs from 'node:fs/promises';
import path from 'node:path';
import { Prisma, PrismaClient } from '@prisma/client';
import { AuthorizationContext } from '../authorization/authorization-service';
import { AuthorizationContextLoader } from '../authorization/authorization-context-loader';
import { caseFinanceScope } from './case-finance-scope';
import { check } from '../../domain/workflow/schema';
import { assertExactKeys, normalizeOptionalText, normalizeRequiredText } from '../../domain/master-data/master-data-validation';
import { financeMoney } from './finance-money';
import { nextPaymentNo } from '../contract/contract-number-service';
import { createOnce } from './domain-mutation';
import { notifyDeliveryChange } from '../collaboration/delivery-change';
import { prepareAttachments, persistAttachments, cleanAttachments } from '../case/case-intake';
import { PermissionCode } from '../../domain/authorization/authorization-types';
import { caseFinancePage } from './case-finance-progress';
import { lockCaseReceiptLedger } from './case-net-receipts';

export async function createFinanceHandoff(tx: Prisma.TransactionClient, caseId: string, registrationId: string, submittedBy: string) {
  const row = await tx.case.findUniqueOrThrow({ where: { id: caseId }, include: { customer: true, lawyer: true, contract: true } });
  const intake = (row.intakeData ?? {}) as Record<string, string>;
  // Explicit allowlist: never copy narrative, evidence, original contract or case attachments.
  const snapshot = { caseNo: row.caseNo, customerName: row.customer.name,
    payerName: row.customer.name, customerPhone: intake.customerPhone || '', lawyerName: row.lawyer?.name || '',
    paymentMethod: intake.feeCollectionMethod || '', paymentTerms: intake.paymentTerms || '',
    fixedAgencyFee: intake.fixedAgencyFee || '', baseAgencyFee: intake.baseAgencyFee || '' };
  const amount = row.contract?.amount.gt(0) ? row.contract.amount : row.fee.gt(0) ? row.fee : new Prisma.Decimal(intake.fixedAgencyFee || intake.baseAgencyFee || '0');
  const data = { registrationId, caseNo: row.caseNo, customerName: row.customer.name, customerId: row.customerId,
    branchId: row.branchId, professionalTeamId: row.contract?.professionalTeamId,
    createdBy: submittedBy, amount, snapshot };
  const previous = await tx.caseFinanceTask.findUnique({ where: { caseId }, include: { registration: true } });
  const reissued = previous?.registration.status === 'REVOKED';
  const task = await tx.caseFinanceTask.upsert({
    where: { caseId },
    update: reissued ? { ...data, collectionNotRequiredReason: null, invoiceNotRequiredReason: null, invoiceNotRequiredThrough: null } : {},
    create: { caseId, ...data },
  });
  if (reissued) await tx.operationLog.create({ data: { userId: submittedBy, action: 'CASE_FINANCE_REISSUED', targetType: 'CASE_FINANCE', targetId: task.id,
    oldValues: JSON.stringify(previous), newValues: JSON.stringify(data) } });
  // Deliver only to currently authorized finance readers; no case narrative in notifications.
  const users = await tx.user.findMany({ where: { status: 'ENABLED' }, select: { id: true } });
  for (const user of users) {
    const actor = await new AuthorizationContextLoader(tx).load(user.id);
    if (!actor.permissionCodes.includes('payment.read')) continue;
    if (!await tx.caseFinanceTask.findFirst({ where: { AND: [{ id: task.id }, await caseFinanceScope(tx, actor, 'payment.read')] }, select: { id: true } })) continue;
    await tx.notification.upsert({ where: { deduplicationKey: `case-finance:${task.id}:${registrationId}:${user.id}` }, update: {}, create: {
      userId: user.id, type: 'TASK', title: '案件登记已通过，请核实收款', content: row.caseNo,
      relatedId: task.id, relatedType: 'CASE_FINANCE', routeUrl: `/payments?caseFinance=1&task=${encodeURIComponent(task.id)}`,
      deduplicationKey: `case-finance:${task.id}:${registrationId}:${user.id}`,
    } });
  }
  await notifyDeliveryChange(tx, submittedBy, caseId);
}

export class CaseFinanceService {
  constructor(readonly db: PrismaClient, readonly actor: AuthorizationContext) {}
  private async access(id: string, permission: PermissionCode, tx: Prisma.TransactionClient = this.db) {
    const fresh = await new AuthorizationContextLoader(tx).load(this.actor.userId);
    const row = await tx.caseFinanceTask.findFirst({ where: { AND: [{ id }, await caseFinanceScope(tx, fresh, permission)] },
      include: { case: { select: { caseNo: true, contractId: true, contract: { select: { contractNo: true, status: true } } } } } });
    check(row, '财务待办不存在或无权访问', 404);
    return row;
  }
  async list(query: { page?: unknown; keyword?: unknown; view?: unknown }) {
    const fresh = await new AuthorizationContextLoader(this.db).load(this.actor.userId);
    const page = Number(query.page ?? 1), keyword = String(query.keyword || '').trim().slice(0, 100);
    const view = query.view ?? 'pending';
    check(Number.isSafeInteger(page) && page > 0 && page <= 100000, '页码无效');
    check(view === 'pending' || view === 'completed', '财务待办视图无效');
    const where: Prisma.CaseFinanceTaskWhereInput = { AND: [await caseFinanceScope(this.db, fresh, 'payment.read'),
      ...(keyword ? [{ OR: [{ case: { OR: caseNumberSearch(keyword) } }, { customerName: { contains: keyword } }, { case: { contract: { contractNo: { contains: keyword } } } }] }] : [])] };
    const scoped = await this.db.caseFinanceTask.findMany({ where, select: { id: true } });
    return caseFinancePage(this.db, scoped.map(row => row.id), view, (page - 1) * 20);
  }
  async detail(id: string) {
    const row = await this.access(id, 'payment.read');
    const [{ items }, receipts] = await Promise.all([
      caseFinancePage(this.db, [id], 'all'),
      this.db.payment.findMany({ where: { deletedAt: null, financeTaskId: id }, orderBy: { createdAt: 'desc' },
        select: { id: true, paymentNo: true, amount: true, payerName: true, method: true, account: true, paidAt: true, status: true, version: true, invoiceNo: true, invoiceStatus: true, invoiceFiles: true } }),
    ]);
    check(items[0], '财务待办不存在或无权访问', 404);
    return { id, caseId: row.caseId, caseNo: row.case.caseNo, amount: row.amount.toFixed(2), snapshot: row.snapshot, contractId: row.case.contractId,
      contractNo: row.case.contract?.contractNo ?? null, contractStatus: row.case.contract?.status ?? null, progress: items[0].progress,
      receipts: receipts.map(r => ({ ...r, amount: r.amount.toFixed(2),
        invoiceFiles: invoiceFiles(r.invoiceFiles).map(f => ({ id: f.filePath, name: f.fileName })) })) };
  }
  async changeRequirement(id: string, input: { item?: unknown; required?: unknown; reason?: unknown }) {
    assertExactKeys(input, ['item', 'required', 'reason']);
    const { item, required } = input;
    check((item === 'collection' || item === 'invoice') && typeof required === 'boolean', '财务事项无效');
    const reason = normalizeRequiredText(input.reason, 1, 300);
    const permission = item === 'collection' ? 'payment.confirm' : 'invoice.complete';
    const probe = await this.access(id, permission);
    return this.db.$transaction(async tx => {
      await lockCaseReceiptLedger(tx, [probe.caseId]);
      const row = await this.access(id, permission, tx);
      const { items } = await caseFinancePage(tx, [id], 'all');
      const progress = items[0]?.progress;
      check(progress, '财务待办不存在或无权访问', 404);
      const previousReason = item === 'collection' ? row.collectionNotRequiredReason : row.invoiceNotRequiredReason;
      if (required) {
        check(previousReason, '此事项已经处于正常办理状态', 409);
      } else if (item === 'collection') {
        check(progress.needsCollection && !progress.pendingReceipt && new Prisma.Decimal(progress.collectionTarget).isZero() &&
          new Prisma.Decimal(progress.confirmed).isZero(), '仅应收为零且无待确认收款的案件可以确认无需收款', 409);
      } else {
        check(progress.needsInvoice && !progress.pendingInvoice, '请先处理进行中的开票申请，或刷新核对开票状态', 409);
      }
      await tx.caseFinanceTask.update({ where: { id }, data: item === 'collection'
        ? { collectionNotRequiredReason: required ? null : reason }
        : { invoiceNotRequiredReason: required ? null : reason, invoiceNotRequiredThrough: required ? null : progress.invoiceTarget } });
      await tx.operationLog.create({ data: {
        userId: this.actor.userId, action: 'CASE_FINANCE_REQUIREMENT', targetType: 'CASE_FINANCE', targetId: id,
        oldValues: JSON.stringify({ reason: previousReason, invoiceThrough: row.invoiceNotRequiredThrough }),
        newValues: JSON.stringify({ item, required, reason, registrationId: row.registrationId,
          collectionTarget: progress.collectionTarget, invoiceTarget: progress.invoiceTarget }),
      } });
      return { saved: true };
    });
  }
  async createPayment(id: string, input: { amount: string; payerName: string; method?: string; account?: string; paidAt: string; remark?: string; idempotencyKey: string }) {
    assertExactKeys(input, ['amount', 'payerName', 'method', 'account', 'paidAt', 'remark', 'idempotencyKey']);
    await this.access(id, 'payment.create');
    const amount = financeMoney(input.amount), payerName = normalizeRequiredText(input.payerName, 1, 100);
    const paidAt = new Date(input.paidAt); check(Number.isFinite(paidAt.getTime()), '请填写到账时间');
    const data = { amount: amount.toFixed(2), payerName, paidAt, method: normalizeOptionalText(input.method, 100), account: normalizeOptionalText(input.account, 100), remark: normalizeOptionalText(input.remark, 500) };
    const key = normalizeRequiredText(input.idempotencyKey, 1, 100);
    return createOnce(this.db, { actorId: this.actor.userId, key, operation: 'case-finance.payment', normalized: { id, ...data } }, async tx => {
      await tx.$queryRaw`SELECT id FROM case_finance_task WHERE id=${id} FOR UPDATE`;
      const row = await this.access(id, 'payment.create', tx);
      check(!row.case.contractId, '有关联合同，请通过合同收款登记办理', 409);
      const used = await tx.payment.aggregate({ where: { financeTaskId: id, deletedAt: null, status: { in: ['PENDING', 'CONFIRMED'] } }, _sum: { amount: true } });
      check((used._sum.amount ?? new Prisma.Decimal(0)).plus(amount).lte(row.amount), '登记金额超过尚可收款金额', 409);
      const payment = await tx.payment.create({ data: { ...data, caseId: row.caseId, financeTaskId: id, customerId: row.customerId, paymentNo: nextPaymentNo(), createdBy: this.actor.userId } });
      await this.log(tx, payment.id, 'PAYMENT_CREATE', { financeTaskId: id, amount: amount.toFixed(2) });
      return { id: payment.id };
    }, async (tx, paymentId) => { await this.access(id, 'payment.create', tx); check(await tx.payment.findFirst({ where: { id: paymentId, financeTaskId: id, deletedAt: null } }), '收款记录不存在', 404); return { id: paymentId }; });
  }
  async changePayment(paymentId: string, action: 'confirm' | 'void', reason?: string) {
    const probe = await this.db.payment.findUnique({ where: { id: paymentId } });
    check(probe?.financeTaskId && !probe.contractId && !probe.deletedAt, '收款记录不存在', 404);
    const taskId = probe.financeTaskId;
    await this.access(taskId, action === 'confirm' ? 'payment.confirm' : 'payment.void');
    const voidReason = action === 'void' ? normalizeRequiredText(reason, 1, 500) : null;
    return this.db.$transaction(async tx => {
      await tx.$queryRaw`SELECT id FROM case_finance_task WHERE id=${taskId} FOR UPDATE`;
      const task = await this.access(taskId, action === 'confirm' ? 'payment.confirm' : 'payment.void', tx);
      const row = await tx.payment.findUniqueOrThrow({ where: { id: paymentId } });
      check(!row.deletedAt, '收款记录已删除', 409);
      const status = action === 'confirm' ? 'CONFIRMED' : 'VOIDED';
      if (row.status === status) return row;
      check(row.status === (action === 'confirm' ? 'PENDING' : 'CONFIRMED'), '收款状态不允许此操作', 409);
      check(action !== 'void' || row.invoiceStatus !== 'ISSUED', '已登记发票的收款不可直接冲销，请先处理发票', 409);
      if (action === 'confirm') {
        const confirmed = await tx.payment.aggregate({ where: { financeTaskId: taskId, deletedAt: null, status: 'CONFIRMED' }, _sum: { amount: true } });
        check((confirmed._sum.amount ?? new Prisma.Decimal(0)).plus(row.amount).lte(task.amount), '收款草稿超过当前审批的约定金额，请核对后再确认到账', 409);
      }
      const saved = await tx.payment.update({ where: { id: paymentId }, data: { status, version: { increment: 1 }, updatedBy: this.actor.userId,
        ...(action === 'confirm' ? { confirmedBy: this.actor.userId, confirmedAt: new Date() } : { voidedBy: this.actor.userId, voidedAt: new Date(), voidReason }) } });
      await this.log(tx, paymentId, action === 'confirm' ? 'PAYMENT_CONFIRM' : 'PAYMENT_VOID', { financeTaskId: taskId, status });
      return saved;
    });
  }
  async invoice(paymentId: string, input: { version: number; invoiceNo: string; attachments: unknown }) {
    assertExactKeys(input, ['version', 'invoiceNo', 'attachments']);
    const probe = await this.db.payment.findUnique({ where: { id: paymentId } });
    check(probe?.financeTaskId && !probe.contractId, '请在合同开票流程办理有关联合同的发票', 409);
    await this.access(probe.financeTaskId, 'invoice.complete');
    const invoiceNo = normalizeRequiredText(input.invoiceNo, 1, 100);
    const files = prepareAttachments(input.attachments);
    check(files.length > 0 && Number.isInteger(input.version), '请上传发票文件');
    try {
      persistAttachments(files);
      return await this.db.$transaction(async tx => {
        await tx.$queryRaw`SELECT id FROM case_finance_task WHERE id=${probe.financeTaskId} FOR UPDATE`;
        await this.access(probe.financeTaskId!, 'invoice.complete', tx);
        const row = await tx.payment.findUniqueOrThrow({ where: { id: paymentId } });
        const supplement = row.invoiceStatus === 'ISSUED' && (!invoiceFiles(row.invoiceFiles).length || !row.invoiceNo?.trim());
        check(!row.deletedAt && row.version === input.version &&
          (row.status === 'CONFIRMED' && row.invoiceStatus === 'NOT_ISSUED' ||
           supplement && ['CONFIRMED', 'REFUNDED'].includes(row.status)), '收款状态或发票资料已变化，请刷新', 409);
        check(!supplement || !row.invoiceNo?.trim() || row.invoiceNo.trim() === invoiceNo, '补传附件时请使用原发票号码', 409);
        const newFiles = files.map(f => ({ fileName: f.fileName, filePath: f.filePath, size: f.buffer.length }));
        await tx.payment.update({ where: { id: paymentId }, data: { invoiceNo, invoiceStatus: 'ISSUED',
          invoiceFiles: [...invoiceFiles(row.invoiceFiles), ...newFiles], version: { increment: 1 }, updatedBy: this.actor.userId } });
        await this.log(tx, paymentId, supplement ? 'PAYMENT_INVOICE_FILES_SUPPLEMENTED' : 'PAYMENT_INVOICE_RECORDED',
          { financeTaskId: probe.financeTaskId, fileCount: files.length });
        return { saved: true };
      });
    } catch (e) { cleanAttachments(files); throw e; }
  }
  async file(paymentId: string, fileId: string) {
    const row = await this.db.payment.findUnique({ where: { id: paymentId } });
    check(row?.financeTaskId && !row.deletedAt, '文件不存在', 404);
    await this.access(row.financeTaskId, 'payment.read');
    const file = invoiceFiles(row.invoiceFiles).find(f => f.filePath === fileId);
    check(file && path.basename(file.filePath) === file.filePath, '文件不存在', 404);
    return { name: file.fileName, buffer: await fs.readFile(path.join(process.cwd(), 'var/storage/case-files', file.filePath)) };
  }
  private async log(tx: Prisma.TransactionClient, id: string, action: string, values: object) {
    await tx.operationLog.create({ data: { userId: this.actor.userId, action, targetType: 'PAYMENT', targetId: id, newValues: JSON.stringify(values) } });
    await notifyDeliveryChange(tx, this.actor.userId, id);
  }
}

function invoiceFiles(value: Prisma.JsonValue) {
  return Array.isArray(value) ? value.filter((file): file is { filePath: string; fileName: string; size?: number } =>
    !!file && typeof file === 'object' && !Array.isArray(file) && typeof file.filePath === 'string' && !!file.filePath &&
    typeof file.fileName === 'string' && !!file.fileName) : [];
}
