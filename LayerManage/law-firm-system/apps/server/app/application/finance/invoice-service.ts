import { assertFinanceContractAmount, assertFinanceContractEligible } from '../contract/finance-contract-eligibility';
import { notifyDeliveryChange } from '../collaboration/delivery-change';
import { createOnce } from './domain-mutation';
import { buildFinancialRecordScopeWhere, FinancialRecordScope } from './financial-record-scope';
import { canonicalFinanceCase, assertFinancialCaseLink, financialCaseFilter, projectFinancialCases } from './financial-case-projection';
// Lock the contract before any invoice write so capacity checks and reviewer changes serialize.
import { randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import path from 'node:path';

import { Contract, InvoiceRequest, Prisma, PrismaClient } from '@prisma/client';

import { AuthorizationContext, AuthorizationService } from '../authorization/authorization-service';
import { DataScopeService } from '../authorization/data-scope-service';
import { effectiveUserRoleWhere } from '../authorization/effective-user-role';
import { EventOutboxWriter, PrismaEventOutboxWriter } from '../events/event-outbox-writer';
import { AuditActor } from '../master-data/master-data-types';
import { PermissionCode } from '../../domain/authorization/authorization-types';
import { AuthorizationError, AUTHORIZATION_CODES } from '../../domain/authorization/authorization-errors';
import {
  CONTRACT_ERROR_CODES,
  ContractError,
} from '../../domain/contract/contract-errors';
import {
  EventEnvelopeInput,
  INVOICE_APPROVED,
  INVOICE_COMPLETED,
  INVOICE_REJECTED,
  INVOICE_REQUESTED,
  InvoiceApprovedV1,
  InvoiceCompletedV1,
  InvoiceRejectedV1,
  InvoiceRequestedV1,
} from '../../domain/events/event-types';
import { FINANCE_ERROR_CODES, FinanceError } from '../../domain/finance/finance-errors';
import { canTransitionInvoice } from '../../domain/finance/finance-policy';
import { INVOICE_STATUSES, InvoiceStatus } from '../../domain/finance/finance-types';
import { MasterDataError } from '../../domain/master-data/master-data-errors';
import { check } from '../../domain/workflow/schema';
import {
  assertExactKeys,
  normalizeAllowedValue,
  normalizeNonNegativeInteger,
  normalizeOptionalText,
  normalizeRequiredText,
} from '../../domain/master-data/master-data-validation';
import { nextInvoiceNo } from '../contract/contract-number-service';
import { buildContractScopeWhere } from '../contract/contract-scope';
import {
  CompleteInvoiceInput,
  CreateInvoiceInput,
  InvoiceActionInput,
  ListInvoicesQuery,
  PagedResult,
} from './finance-types';
import { InvoiceRequestView, projectInvoiceRequest } from './finance-projection';
import { activeEmployeeAccountWhere, eligibleInvoiceReviewerWhere, invoiceReviewerLabel, invoiceReviewerSelect } from './invoice-review-policy';

import {
  captureInvoiceReviewMaterials,
  INVOICE_REVIEW_MATERIALS,
  invoiceReviewFileScope,
  parseInvoiceReviewMaterials,
  type InvoiceReviewMaterialsView,
} from './invoice-review-materials';

import { prepareIssuedInvoiceFiles, sameIssuedInvoiceFiles } from './invoice-files';

const DEFAULT_PAGE_SIZE = 20;
const MAX_PAGE_SIZE = 100;
// requestNo 随机码碰撞重试上限（同 lead-service/receivable-service BUSINESS_NO_RETRY_LIMIT 纪律）。
const INVOICE_NO_RETRY_LIMIT = 2;
// schema amount 为 Decimal(18,2)：16 位整数 + 2 位小数上限（D3 先例）。
const MAX_INVOICE_AMOUNT = '9999999999999999.99';
/** 额度占用词位：在途（PENDING/APPROVED/COMPLETED）占合同可开额度，REJECTED 释放。 */
const OCCUPYING_STATUSES: InvoiceStatus[] = ['PENDING', 'APPROVED', 'COMPLETED'];

export class InvoiceService {
  private readonly authorization: AuthorizationService;
  private readonly outbox: EventOutboxWriter;

  constructor(
    private readonly prisma: PrismaClient,
    private readonly actor: AuditActor,
    private readonly authorizationContext: AuthorizationContext,
    outbox?: EventOutboxWriter,
  ) {
    this.authorization = new AuthorizationService(new DataScopeService(prisma));
    this.outbox = outbox ?? new PrismaEventOutboxWriter();
  }

  /**
   * 开票申请：invoice.create → 规范化（金额>0、scale≤2、≤Decimal(18,2) 上限）→ 合同探查
   * （invoice.create 动作级范围+未删，不可见/不存在 CONTRACT_NOT_FOUND 404 不泄露）→
   * 事务内 Contract 行 FOR UPDATE + 额度不变量（占用+新额 ≤ contract.amount，否则
   * INVOICE_AMOUNT_EXCEEDED 400）→ 建档（requestNo=nextInvoiceNo() P2002 碰撞重试上限 2，
   * customerId 抄自合同冗余双锚，status PENDING）→ 同事务 invoice.requested v1（恰 5 键）
   * + OperationLog INVOICE_CREATE（requestNo/contractId/amount toFixed(2)——reason 自由
   * 文本落行不落审计）。
   */
  async createInvoice(input: CreateInvoiceInput): Promise<InvoiceRequestView> {
    this.authorization.requireAction(this.authorizationContext, 'invoice.create');
    assertExactKeys(input, ['contractId', 'caseId', 'caseNo', 'amount', 'reason', 'idempotencyKey', 'reviewerId']);
    const contractId = normalizeRequiredText(input.contractId, 1, 100);
    const amount = normalizeInvoiceAmount(input.amount);
    const reason = normalizeOptionalText(input.reason, 500);
    check(typeof input.reviewerId === 'string' && input.reviewerId.trim(), '请选择开票审核人');
    const reviewerId = normalizeRequiredText(input.reviewerId, 1, 100);
    const idempotencyKey = normalizeOptionalText(input.idempotencyKey, 100);

    const scopeWhere = await this.buildScopeWhere('invoice.create');
    const contract = await this.prisma.contract.findFirst({
      where: { AND: [scopeWhere, { id: contractId, deletedAt: null }] },
    });
    if (!contract) {
      throw new ContractError(CONTRACT_ERROR_CODES.CONTRACT_NOT_FOUND, 404, 'contract not found');
    }
    const requestedCaseId = normalizeOptionalText(input.caseId, 100);
    const caseNo = normalizeOptionalText(input.caseNo, 100);
    await assertFinancialCaseLink(this.prisma, this.authorizationContext, contractId, caseNo, 'invoice.create');

    const created = await this.createWithRequestNoRetry({
      contractId,
      customerId: contract.customerId,
      amount,
      reason,
      reviewerId,
      status: 'PENDING',
      createdBy: this.actor.actorUserId,
    }, idempotencyKey, caseNo, requestedCaseId);
    return projectInvoiceRequest(created);
  }

  async listReviewers(): Promise<{ id: string; label: string }[]> {
    this.authorization.requireAction(this.authorizationContext, 'invoice.create');
    const users = await this.prisma.user.findMany({
      where: eligibleInvoiceReviewerWhere(this.actor.actorUserId),
      select: invoiceReviewerSelect,
      orderBy: { username: 'asc' },
    });
    return users.map(user => ({ id: user.id, label: invoiceReviewerLabel(user) }));
  }

  async assignReviewer(id: string, input: { reviewerId: string; version: number }): Promise<InvoiceRequestView> {
    this.authorization.requireAction(this.authorizationContext, 'invoice.create');
    assertExactKeys(input, ['reviewerId', 'version']);
    const invoiceId = normalizeRequiredText(id, 1, 100);
    const reviewerId = normalizeRequiredText(input.reviewerId, 1, 100);
    const version = normalizeNonNegativeInteger(input.version);
    const scopeWhere: Prisma.InvoiceRequestWhereInput = {
      AND: [await this.buildRecordScopeWhere('invoice.create'), { createdBy: this.actor.actorUserId }],
    };

    return this.prisma.$transaction(async tx => {
      const initial = await this.probeInvoice(tx, invoiceId, scopeWhere);
      const contract = await this.lockContract(tx, initial.contractId);
      const invoice = await this.probeInvoice(tx, invoiceId, scopeWhere);
      check(invoice.status === 'PENDING', '只有待审核的开票申请可指定审核人', 409);
      await this.requireEligibleReviewer(tx, reviewerId, invoice.createdBy);
      if (invoice.reviewerId === reviewerId) return projectInvoiceRequest(invoice);
      if (invoice.version !== version) throw new MasterDataError('VERSION_CONFLICT', 409);
      check(invoice.customerId === contract.customerId, '开票申请与关联合同的客户不一致，请核对单据', 409);
      const caseId = invoice.caseId ?? await canonicalFinanceCase(tx, contract.id);
      const reviewMaterialSnapshot = invoice.reviewMaterialSnapshot ??
        await captureInvoiceReviewMaterials(tx, contract, caseId, invoice.createdBy, 'BACKFILLED');
      const after = await tx.invoiceRequest.update({
        where: { id: invoice.id },
        data: { reviewerId, reviewMaterialSnapshot, updatedBy: this.actor.actorUserId, version: { increment: 1 } },
      });
      await this.closeReviewNotification(tx, invoice);
      await this.notifyReviewer(tx, after);
      await this.appendAudit(tx, invoice, 'INVOICE_ASSIGN_REVIEWER', {
        previousReviewerId: invoice.reviewerId,
        reviewerId,
      });
      return projectInvoiceRequest(after);
    });
  }

  /**
   * 指定审核人审批：校验当前指派与人员资格（INVOICE_NOT_FOUND 404）
   * → Contract 行 FOR UPDATE（事务内首把锁，额度重验串行化）→ 翻转前置校验
   * （canTransitionInvoice 终态先行，非法且非幂等重放 → INVOICE_STATE_INVALID 409）→
   * 幂等翻转 {id, version, status:'PENDING'}→APPROVED（approvedBy/At、approvalComment、
   * version+1；count=0 → 重读：已 APPROVED → 返回现状零事件零审计，其他 → 409）→
   * 审批时额度重验（聚合口径同 create、占用含本单，聚合值 > contract.amount →
   * INVOICE_AMOUNT_EXCEEDED 409 整事务回滚，状态保持 PENDING）→ invoice.approved v1
   * （恰 3 键）+ OperationLog INVOICE_APPROVE（requestNo/contractId/fromStatus/toStatus）
   * → 重读投影。
   */
  async approveInvoice(id: string, input: InvoiceActionInput): Promise<InvoiceRequestView> {
    assertExactKeys(input, ['comment', 'idempotencyKey']);
    const comment = normalizeOptionalText(input.comment, 500);
    // idempotencyKey 仅作接口位校验（S8 先例）：APPROVED 重放由翻转谓词覆盖。
    normalizeOptionalText(input.idempotencyKey, 100);
    const invoiceId = normalizeRequiredText(id, 1, 100);
    const scopeWhere = await this.invoiceAccessScope('invoice.approve');

    return this.prisma.$transaction(async tx => {
      const initial = await this.probeInvoice(tx, invoiceId, scopeWhere);
      const contract = await this.lockContract(tx, initial.contractId);
      const invoice = await this.probeInvoice(tx, invoiceId, scopeWhere);
      if (invoice.status !== 'APPROVED') await assertFinanceContractEligible(tx, contract.id);

      this.assertTransitionOrReplay(invoice, 'approve', 'APPROVED');
      const flipped = await tx.invoiceRequest.updateMany({
        where: { id: invoice.id, version: invoice.version, status: 'PENDING' },
        data: {
          status: 'APPROVED',
          approvedBy: this.actor.actorUserId,
          approvedAt: new Date(),
          approvalComment: comment,
          updatedBy: this.actor.actorUserId,
          version: { increment: 1 },
        },
      });
      if (flipped.count === 0) {
        return this.replayOrStateInvalid(tx, invoice.id, 'APPROVED', 'approve');
      }

      // 审批时额度重验（协调者裁决）：聚合口径同 create、占用已含本单（本单刚翻转
      // APPROVED），判定 = 聚合值 ≤ contract.amount、不再加任何新额；超标 → 409 全回滚。
      const occupied = await this.sumOccupyingAmount(tx, contract.id);
      if (occupied.greaterThan(contract.amount)) {
        throw new FinanceError(
          FINANCE_ERROR_CODES.INVOICE_AMOUNT_EXCEEDED,
          409,
          'invoice amount exceeds the contract invoicable amount at approval',
        );
      }

      const payload: InvoiceApprovedV1 = {
        invoiceRequestId: invoice.id,
        contractId: contract.id,
        status: 'APPROVED',
      };
      await this.outbox.append(tx, this.envelope(invoice.id, payload, contract, INVOICE_APPROVED));
      await this.appendAudit(tx, invoice, 'INVOICE_APPROVE', {
        requestNo: invoice.requestNo,
        contractId: contract.id,
        fromStatus: 'PENDING',
        toStatus: 'APPROVED',
      });
      await this.closeReviewNotification(tx, invoice);
      await this.notifyApplicant(tx, invoice, '审核通过，请完成开票');
      await notifyDeliveryChange(tx, this.actor.actorUserId, invoice.id);
      const after = await tx.invoiceRequest.findUniqueOrThrow({ where: { id: invoice.id } });
      return projectInvoiceRequest(after);
    });
  }

  /**
   * 指定审核人驳回：目标 REJECTED；驳回决定元数据落 approvedBy/approvedAt/
   * approvalComment（与 Approval 词位对齐）；无额度重验（REJECTED 释放占用，只降不升）；
   * 幂等重放 = 已 REJECTED；事件 invoice.rejected（恰 3 键）+ OperationLog INVOICE_REJECT。
   */
  async rejectInvoice(id: string, input: InvoiceActionInput): Promise<InvoiceRequestView> {
    assertExactKeys(input, ['comment', 'idempotencyKey']);
    const comment = normalizeOptionalText(input.comment, 500);
    normalizeOptionalText(input.idempotencyKey, 100);
    const invoiceId = normalizeRequiredText(id, 1, 100);
    const scopeWhere = await this.invoiceAccessScope('invoice.approve');

    return this.prisma.$transaction(async tx => {
      const initial = await this.probeInvoice(tx, invoiceId, scopeWhere);
      const contract = await this.lockContract(tx, initial.contractId);
      const invoice = await this.probeInvoice(tx, invoiceId, scopeWhere);

      this.assertTransitionOrReplay(invoice, 'reject', 'REJECTED');
      const flipped = await tx.invoiceRequest.updateMany({
        where: { id: invoice.id, version: invoice.version, status: 'PENDING' },
        data: {
          status: 'REJECTED',
          approvedBy: this.actor.actorUserId,
          approvedAt: new Date(),
          approvalComment: comment,
          updatedBy: this.actor.actorUserId,
          version: { increment: 1 },
        },
      });
      if (flipped.count === 0) {
        return this.replayOrStateInvalid(tx, invoice.id, 'REJECTED', 'reject');
      }

      const payload: InvoiceRejectedV1 = {
        invoiceRequestId: invoice.id,
        contractId: contract.id,
        status: 'REJECTED',
      };
      await this.outbox.append(tx, this.envelope(invoice.id, payload, contract, INVOICE_REJECTED));
      await this.appendAudit(tx, invoice, 'INVOICE_REJECT', {
        requestNo: invoice.requestNo,
        contractId: contract.id,
        fromStatus: 'PENDING',
        toStatus: 'REJECTED',
      });
      await this.closeReviewNotification(tx, invoice);
      await this.notifyApplicant(tx, invoice, '申请已驳回');
      await notifyDeliveryChange(tx, this.actor.actorUserId, invoice.id);
      const after = await tx.invoiceRequest.findUniqueOrThrow({ where: { id: invoice.id } });
      return projectInvoiceRequest(after);
    });
  }

  /** Persist the issued files and the final status under the same contract lock and transaction. */
  async completeInvoice(id: string, input: CompleteInvoiceInput): Promise<InvoiceRequestView> {
    const scopeWhere = await this.completionScope();
    if (!scopeWhere) throw new AuthorizationError(AUTHORIZATION_CODES.permission, 403);
    assertExactKeys(input, ['invoiceNo', 'attachments', 'idempotencyKey']);
    normalizeOptionalText(input.idempotencyKey, 100);
    const invoiceId = normalizeRequiredText(id, 1, 100);

    return this.prisma.$transaction(async tx => {
      const initial = await this.probeInvoice(tx, invoiceId, scopeWhere);
      const contract = await this.lockContract(tx, initial.contractId);
      const invoice = await this.probeInvoice(tx, invoiceId, scopeWhere);
      if (invoice.status === 'COMPLETED') return projectInvoiceRequest(invoice);

      await assertFinanceContractEligible(tx, contract.id);
      this.assertTransitionOrReplay(invoice, 'complete', 'COMPLETED');
      check(typeof input.invoiceNo === 'string' && input.invoiceNo.trim(), '请输入发票号码');
      const invoiceNo = normalizeRequiredText(input.invoiceNo, 1, 100);
      const files = prepareIssuedInvoiceFiles(input.attachments);
      const flipped = await tx.invoiceRequest.updateMany({
        where: { id: invoice.id, version: invoice.version, status: 'APPROVED' },
        data: {
          status: 'COMPLETED',
          invoiceNo,
          completedBy: this.actor.actorUserId,
          completedAt: new Date(),
          updatedBy: this.actor.actorUserId,
          version: { increment: 1 },
        },
      });
      if (flipped.count === 0) {
        return this.replayOrStateInvalid(tx, invoice.id, 'COMPLETED', 'complete');
      }

      await tx.invoiceFile.createMany({ data: files.map(file => ({ ...file, invoiceRequestId: invoice.id })) });
      const payload: InvoiceCompletedV1 = {
        invoiceRequestId: invoice.id,
        contractId: contract.id,
        status: 'COMPLETED',
      };
      await this.outbox.append(tx, this.envelope(invoice.id, payload, contract, INVOICE_COMPLETED));
      await notifyDeliveryChange(tx, this.actor.actorUserId, invoice.id);
      await this.appendAudit(tx, invoice, 'INVOICE_COMPLETE', {
        requestNo: invoice.requestNo,
        contractId: contract.id,
        fromStatus: 'APPROVED',
        toStatus: 'COMPLETED',
        hasInvoiceNo: true,
        fileCount: files.length,
      });
      const after = await tx.invoiceRequest.findUniqueOrThrow({ where: { id: invoice.id } });
      return projectInvoiceRequest(after);
    });
  }

  async addIssuedFiles(id: string, input: { version: number; attachments: unknown }): Promise<InvoiceRequestView> {
    const scopeWhere = await this.completionScope();
    if (!scopeWhere) throw new AuthorizationError(AUTHORIZATION_CODES.permission, 403);
    assertExactKeys(input, ['version', 'attachments']);
    const invoiceId = normalizeRequiredText(id, 1, 100);
    const version = normalizeNonNegativeInteger(input.version);

    return this.prisma.$transaction(async tx => {
      const initial = await this.probeInvoice(tx, invoiceId, scopeWhere);
      await this.lockContract(tx, initial.contractId);
      const invoice = await this.probeInvoice(tx, invoiceId, scopeWhere);
      check(invoice.status === 'COMPLETED', '仅已开票单据可补传发票附件', 409);
      const files = prepareIssuedInvoiceFiles(input.attachments);
      const existing = await tx.invoiceFile.findMany({
        where: { invoiceRequestId: invoice.id },
        select: { fileName: true, sha256: true },
      });
      if (existing.length) {
        check(sameIssuedInvoiceFiles(existing, files), '该单据已登记发票附件，请刷新详情', 409);
        return projectInvoiceRequest(invoice);
      }
      if (invoice.version !== version) throw new MasterDataError('VERSION_CONFLICT', 409);
      const after = await tx.invoiceRequest.update({
        where: { id: invoice.id },
        data: { updatedBy: this.actor.actorUserId, version: { increment: 1 } },
      });
      await tx.invoiceFile.createMany({ data: files.map(file => ({ ...file, invoiceRequestId: invoice.id })) });
      await this.appendAudit(tx, invoice, 'INVOICE_ATTACHMENTS_ADDED', {
        requestNo: invoice.requestNo, fileCount: files.length,
      });
      await notifyDeliveryChange(tx, this.actor.actorUserId, invoice.id);
      return projectInvoiceRequest(after);
    });
  }

  async readIssuedFile(id: string, inputFileId: string): Promise<{ fileName: string; bytes: Buffer }> {
    const file = await this.findIssuedFile(id, inputFileId, true);
    return { fileName: file.fileName, bytes: file.bytes };
  }

  async checkIssuedFile(id: string, inputFileId: string) {
    await this.findIssuedFile(id, inputFileId, false);
  }

  private async findIssuedFile<T extends boolean>(id: string, inputFileId: string, withBytes: T) {
    this.authorization.requireAction(this.authorizationContext, 'invoice.read');
    const invoiceId = normalizeRequiredText(id, 1, 100);
    const fileId = normalizeRequiredText(inputFileId, 1, 100);
    const scope = await this.buildRecordScopeWhere('invoice.read');
    const file = await this.prisma.invoiceFile.findFirst({
      where: { id: fileId, invoiceRequestId: invoiceId, invoice: {
        AND: [scope, { status: 'COMPLETED', contract: { deletedAt: null } }],
      } },
      select: { fileName: true, bytes: withBytes },
    });
    check(file, '发票附件不存在或不可访问', 404);
    return file;
  }

  /**
   * 开票申请列表：invoice.read + 范围经 { contract: … } 包裹 + status/contractId/customerId
   * 直过滤 + 分页（形态镜像 listPayments——page 默认 1、pageSize 默认 20 上限 100、
   * createdAt DESC id ASC 决胜）。InvoiceRequest 无 deletedAt 列，不加删除过滤。
   */
  async listInvoices(query: ListInvoicesQuery): Promise<PagedResult<InvoiceRequestView>> {
    this.authorization.requireAction(this.authorizationContext, 'invoice.read');
    assertExactKeys(query, ['page', 'pageSize', 'status', 'contractId', 'customerId', 'caseId', 'caseNo']);
    const page = normalizePage(query.page);
    const pageSize = normalizePageSize(query.pageSize);
    const scopeWhere = await this.buildRecordScopeWhere('invoice.read');

    const filters: Prisma.InvoiceRequestWhereInput[] = [{ AND: [scopeWhere, { contract: { deletedAt: null } }] }];
    if (query.status !== undefined) {
      filters.push({ status: normalizeAllowedValue(query.status, INVOICE_STATUSES) });
    }
    const contractId = normalizeOptionalText(query.contractId, 100);
    if (contractId) filters.push({ contractId });
    const customerId = normalizeOptionalText(query.customerId, 100);
    if (customerId) filters.push({ customerId });

    const caseId = normalizeOptionalText(query.caseId, 100);
    if (caseId) filters.push({ caseId });
    const caseNo = normalizeOptionalText(query.caseNo, 100);
    if (caseNo) filters.push({ contract: { case: await financialCaseFilter(this.prisma, this.authorizationContext, caseNo) } });

    const where: Prisma.InvoiceRequestWhereInput = { AND: filters };
    const [total, rows] = await this.prisma.$transaction([
      this.prisma.invoiceRequest.count({ where }),
      this.prisma.invoiceRequest.findMany({
        where,
        include: { contract: { select: { case: { select: { id: true, caseNo: true, title: true } } } } },
        orderBy: [{ createdAt: 'desc' }, { id: 'asc' }],
        skip: (page - 1) * pageSize,
        take: pageSize,
      }),
    ]);
    return {
      list: (await projectFinancialCases(this.prisma, this.authorizationContext, rows)).map(projectInvoiceRequest),
      page,
      pageSize,
      total,
    };
  }

  /**
   * 开票申请详情：invoice.read + 范围经 { contract: … } 包裹；不存在/越权统一
   * INVOICE_NOT_FOUND 404 不泄露存在性。
   */
  async getInvoice(id: string): Promise<InvoiceRequestView> {
    const invoiceId = normalizeRequiredText(id, 1, 100);
    const scopeWhere = await this.invoiceAccessScope('invoice.read');
    const invoice = await this.prisma.invoiceRequest.findFirst({
      where: { id: invoiceId, AND: [scopeWhere, { contract: { deletedAt: null } }] },
      include: {
        reviewer: { select: invoiceReviewerSelect },
        contract: { select: { contractNo: true, case: { select: { caseNo: true } } } },
        case: { select: { caseNo: true } },
      },
    });
    if (!invoice) {
      throw new FinanceError(FINANCE_ERROR_CODES.INVOICE_NOT_FOUND, 404, 'invoice request not found');
    }
    const canCreate = this.authorizationContext.permissionCodes.includes('invoice.create');
    let canAssignReviewer = false;
    let canReview = false;
    let canComplete = false;
    let canAddIssuedFiles = false;
    let issuedFiles: { id: string; fileName: string }[] | undefined;
    if (invoice.status === 'PENDING') {
      if (canCreate && invoice.createdBy === this.actor.actorUserId) {
        canAssignReviewer = await this.matchesInvoiceScope(invoice.id, await this.buildRecordScopeWhere('invoice.create'));
      }
      if (invoice.reviewerId === this.actor.actorUserId) {
        canReview = await this.matchesInvoiceScope(invoice.id, this.assignedReviewerScope());
      }
    } else if (invoice.status === 'APPROVED' || invoice.status === 'COMPLETED') {
      const scope = await this.completionScope();
      const canWrite = scope && await this.matchesInvoiceScope(invoice.id, scope);
      if (invoice.status === 'APPROVED') {
        canComplete = Boolean(canWrite);
      } else {
        if (this.authorizationContext.permissionCodes.includes('invoice.read') &&
          await this.matchesInvoiceScope(invoice.id, await this.buildRecordScopeWhere('invoice.read'))) {
          issuedFiles = await this.prisma.invoiceFile.findMany({
            where: { invoiceRequestId: invoice.id },
            select: { id: true, fileName: true },
            orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
          });
        }
        if (canWrite) canAddIssuedFiles = (issuedFiles?.length ??
          await this.prisma.invoiceFile.count({ where: { invoiceRequestId: invoice.id } })) === 0;
      }
    }
    const reviewMaterials = invoice.reviewerId === this.actor.actorUserId
      ? await this.getReviewMaterials(invoice.id)
      : undefined;
    const { contract, case: linkedCase, reviewer, ...request } = invoice;
    return {
      ...projectInvoiceRequest(request),
      contractNo: contract.contractNo,
      caseNo: linkedCase?.caseNo ?? contract.case?.caseNo ?? null,
      ...(reviewer ? { reviewerLabel: invoiceReviewerLabel(reviewer) } : {}),
      ...(reviewMaterials ? { reviewMaterials } : {}),
      canReview,
      canAssignReviewer,
      canComplete,
      canAddIssuedFiles,
      ...(issuedFiles ? { issuedFiles } : {}),
    };
  }

  private async getReviewMaterials(id: string): Promise<InvoiceReviewMaterialsView | undefined> {
    const invoice = await this.materialInvoice(id);
    const snapshot = invoice && parseInvoiceReviewMaterials(invoice.reviewMaterialSnapshot);
    if (!invoice || !snapshot) return undefined;
    const attachmentsAvailable = invoice.status === 'PENDING';
    const attachments = attachmentsAvailable && snapshot.fileIds.length
      ? await this.prisma.caseFile.findMany({
          where: invoiceReviewFileScope(snapshot, invoice.contractId),
          select: { id: true, fileName: true },
          orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
        })
      : [];
    const { source, capturedAt, contractNo, contractAmount, customerName, caseNo, submitterName } = snapshot;
    return { source, capturedAt, contractNo, contractAmount, customerName, caseNo, submitterName, attachments, attachmentsAvailable };
  }

  private materialInvoice(id: string) {
    return this.prisma.invoiceRequest.findFirst({
      where: {
        id,
        AND: [
          this.assignedReviewerScope(),
          { contract: { deletedAt: null }, reviewer: { userRoles: { some: {
            ...effectiveUserRoleWhere(),
            role: { type: 'BUSINESS', status: 'ENABLED', permissions: { some: {
              permission: { code: INVOICE_REVIEW_MATERIALS, status: 'ENABLED' },
            } } },
          } } } },
        ],
      },
      select: { contractId: true, status: true, reviewMaterialSnapshot: true },
    });
  }

  private async requireReviewFile(invoiceId: string, fileId: string) {
    const invoice = await this.materialInvoice(invoiceId);
    const snapshot = invoice && parseInvoiceReviewMaterials(invoice.reviewMaterialSnapshot);
    check(invoice?.status === 'PENDING' && snapshot?.fileIds.includes(fileId), '审批附件不存在或不可访问', 404);
    const file = await this.prisma.caseFile.findFirst({
      where: { AND: [{ id: fileId }, invoiceReviewFileScope(snapshot, invoice.contractId)] },
      select: { fileName: true, filePath: true },
    });
    check(file && /^[\w-]+$/.test(file.filePath), '审批附件不存在或不可访问', 404);
    return file;
  }

  async readReviewFile(id: string, inputFileId: string): Promise<{ fileName: string; bytes: Buffer }> {
    const invoiceId = normalizeRequiredText(id, 1, 100);
    const fileId = normalizeRequiredText(inputFileId, 1, 100);
    const file = await this.requireReviewFile(invoiceId, fileId);
    const bytes = await readFile(path.join(process.cwd(), 'var', 'storage', 'case-files', file.filePath)).catch((): null => null);
    check(bytes, '审批附件不存在或不可访问', 404);
    return { fileName: file.fileName, bytes };
  }

  async checkReviewFile(id: string, fileId: string) {
    await this.requireReviewFile(id, fileId);
  }

  private assignedReviewerScope(): Prisma.InvoiceRequestWhereInput {
    return {
      reviewerId: this.actor.actorUserId,
      createdBy: { not: this.actor.actorUserId },
      reviewer: eligibleInvoiceReviewerWhere(),
    };
  }

  private async invoiceAccessScope(permission: 'invoice.approve' | 'invoice.read'): Promise<Prisma.InvoiceRequestWhereInput> {
    const assigned = this.assignedReviewerScope();
    if (permission === 'invoice.read' && this.authorizationContext.permissionCodes.includes(permission)) {
      const scope = await this.buildRecordScopeWhere(permission);
      // Prisma ignores empty OR branches, so an unrestricted scope must be returned directly.
      return Object.keys(scope).length ? { OR: [assigned, scope] } : scope;
    }
    if (!this.authorizationContext.permissionCodes.includes(permission)) {
      const eligible = await this.prisma.user.findFirst({
        where: { id: this.actor.actorUserId, AND: [eligibleInvoiceReviewerWhere()] },
        select: { id: true },
      });
      if (!eligible) this.authorization.requireAction(this.authorizationContext, permission);
    }
    return assigned;
  }

  private async completionScope(): Promise<Prisma.InvoiceRequestWhereInput | null> {
    const canComplete = this.authorizationContext.permissionCodes.includes('invoice.complete');
    const canCreate = this.authorizationContext.permissionCodes.includes('invoice.create');
    if (canComplete) return this.buildRecordScopeWhere('invoice.complete');
    if (!canCreate) return null;
    const finance = await this.prisma.user.findFirst({
      where: { id: this.actor.actorUserId, ...activeEmployeeAccountWhere(), AND: [{ employee: { type: 'FINANCE' } }] },
      select: { id: true },
    });
    if (!finance) return null;
    return { AND: [await this.buildRecordScopeWhere('invoice.create'), { reviewerId: { not: null } }] };
  }

  private async matchesInvoiceScope(id: string, scope: Prisma.InvoiceRequestWhereInput): Promise<boolean> {
    return Boolean(await this.prisma.invoiceRequest.findFirst({
      where: { id, AND: [scope] },
      select: { id: true },
    }));
  }

  private async requireEligibleReviewer(tx: Prisma.TransactionClient, reviewerId: string, submitterId: string) {
    const reviewer = await tx.user.findFirst({
      where: { id: reviewerId, AND: [eligibleInvoiceReviewerWhere(submitterId)] },
      select: { id: true },
    });
    check(reviewer, '请选择一名当前可用的合伙人或已授权的开票审核人，提交人不能审核本人申请');
  }

  private async notifyReviewer(tx: Prisma.TransactionClient, invoice: InvoiceRequest) {
    if (!invoice.reviewerId) return;
    await tx.notification.create({ data: {
      userId: invoice.reviewerId,
      type: 'APPROVAL',
      title: '待审核开票申请',
      content: `请审核开票申请 ${invoice.requestNo}。`,
      relatedType: 'INVOICE_REVIEW',
      relatedId: invoice.id,
      routeUrl: `/invoices/${invoice.id}`,
      deduplicationKey: `invoice-review:${invoice.id}:${invoice.version}`,
    } });
  }

  private async closeReviewNotification(tx: Prisma.TransactionClient, invoice: InvoiceRequest) {
    if (!invoice.reviewerId) return;
    await tx.notification.updateMany({
      where: { userId: invoice.reviewerId, relatedType: 'INVOICE_REVIEW', relatedId: invoice.id, isRead: false },
      data: { isRead: true },
    });
  }

  private async notifyApplicant(tx: Prisma.TransactionClient, invoice: InvoiceRequest, title: string) {
    await tx.notification.create({ data: {
      userId: invoice.createdBy,
      type: 'APPROVAL',
      title,
      content: `开票申请 ${invoice.requestNo}。`,
      relatedType: 'INVOICE_REVIEW_RESULT',
      relatedId: invoice.id,
      routeUrl: `/invoices/${invoice.id}`,
      deduplicationKey: `invoice-review-result:${invoice.id}`,
    } });
  }

  /** 范围包裹探查：不存在/越权统一 INVOICE_NOT_FOUND 404（InvoiceRequest 无 deletedAt 列）。 */
  private async probeInvoice(
    tx: Prisma.TransactionClient,
    invoiceId: string,
    scopeWhere: Prisma.InvoiceRequestWhereInput,
  ): Promise<InvoiceRequest> {
    const invoice = await tx.invoiceRequest.findFirst({
      where: { id: invoiceId, AND: [scopeWhere, { contract: { deletedAt: null } }] },
    });
    if (!invoice) {
      throw new FinanceError(FINANCE_ERROR_CODES.INVOICE_NOT_FOUND, 404, 'invoice request not found');
    }
    return invoice;
  }

  /**
   * 事务内首把锁 = Contract 行 FOR UPDATE（互斥依据声明见文件头）；持锁后重读合同
   * （READ COMMITTED 下取得锁即见最新已提交 amount——额度判定的输入必须新鲜）。
   */
  private async lockContract(
    tx: Prisma.TransactionClient,
    contractId: string,
  ): Promise<Contract> {
    await tx.$queryRaw`SELECT id FROM contract WHERE id = ${contractId} FOR UPDATE`;
    return tx.contract.findUniqueOrThrow({ where: { id: contractId } });
  }

  /**
   * 翻转前置校验（canTransitionInvoice 终态先行）：probe 态已在目标态 → 放行（幂等重放由
   * 翻转 count=0 分支统一处理——竞速败者 probe 读到的是旧态，必须走到翻转后重读定夺）；
   * 非法流转 → INVOICE_STATE_INVALID 409 快速失败（不进翻转）。
   */
  private assertTransitionOrReplay(
    invoice: InvoiceRequest,
    action: 'approve' | 'reject' | 'complete',
    target: InvoiceStatus,
  ): void {
    if (invoice.status === target) return;
    if (canTransitionInvoice(invoice.status as InvoiceStatus, action) === null) {
      throw new FinanceError(
        FINANCE_ERROR_CODES.INVOICE_STATE_INVALID,
        409,
        `cannot ${action} invoice in status ${invoice.status}`,
      );
    }
  }

  /**
   * 翻转败者定夺：重读最新已提交态——已在目标态 → 返回现状投影（幂等重放，零事件零审计）；
   * 其他态 → INVOICE_STATE_INVALID 409（竞速中源态已被其他动作移走）。
   */
  private async replayOrStateInvalid(
    tx: Prisma.TransactionClient,
    invoiceId: string,
    target: InvoiceStatus,
    action: 'approve' | 'reject' | 'complete',
  ): Promise<InvoiceRequestView> {
    const current = await tx.invoiceRequest.findUniqueOrThrow({ where: { id: invoiceId } });
    if (current.status === target) {
      return projectInvoiceRequest(current);
    }
    throw new FinanceError(
      FINANCE_ERROR_CODES.INVOICE_STATE_INVALID,
      409,
      `cannot ${action} invoice in status ${current.status}`,
    );
  }

  /** 额度占用聚合：同合同 status ∈ PENDING/APPROVED/COMPLETED 的 Σamount（REJECTED 释放）。 */
  private async sumOccupyingAmount(
    tx: Prisma.TransactionClient,
    contractId: string,
  ): Promise<Prisma.Decimal> {
    const aggregate = await tx.invoiceRequest.aggregate({
      where: { contractId, status: { in: OCCUPYING_STATUSES } },
      _sum: { amount: true },
    });
    return aggregate._sum.amount ?? new Prisma.Decimal(0);
  }

  private async createWithRequestNoRetry(data: {
    contractId: string;
    customerId: string;
    amount: Prisma.Decimal;
    reason: string | null;
    status: 'PENDING';
    createdBy: string;
    reviewerId: string;
  }, idempotencyKey: string | null, caseNo: string | null, requestedCaseId: string | null): Promise<InvoiceRequest> {
    const replayScope = await this.buildRecordScopeWhere('invoice.create');
    for (let attempt = 0; attempt < INVOICE_NO_RETRY_LIMIT; attempt += 1) {
      try {
        return await createOnce(this.prisma, { actorId: this.actor.actorUserId, key: idempotencyKey, operation: 'invoice.create', normalized: { ...data, amount: new Prisma.Decimal(String(data.amount)).toFixed(2), caseNo, ...(requestedCaseId ? { caseId: requestedCaseId } : {}) } }, async tx => {
          // 额度不变量：合同行 FOR UPDATE 内校验（并发超开防线）；持锁后重读合同取新鲜 amount。
          const contract = await this.lockContract(tx, data.contractId);
          await assertFinanceContractEligible(tx, contract.id);
          assertFinanceContractAmount(contract);
          const occupied = await this.sumOccupyingAmount(tx, contract.id);
          if (occupied.plus(data.amount).greaterThan(contract.amount)) {
            throw new FinanceError(
              FINANCE_ERROR_CODES.INVOICE_AMOUNT_EXCEEDED,
              400,
              'invoice amount exceeds the contract remaining invoicable amount',
            );
          }
          await this.requireEligibleReviewer(tx, data.reviewerId, data.createdBy);
          const caseId = await canonicalFinanceCase(tx, data.contractId, requestedCaseId);
          const reviewMaterialSnapshot = await captureInvoiceReviewMaterials(tx, contract, caseId, data.createdBy, 'SUBMITTED');
          const invoice = await tx.invoiceRequest.create({
            data: { ...data, caseId, reviewMaterialSnapshot, requestNo: nextInvoiceNo() },
          });
          await this.notifyReviewer(tx, invoice);
          const payload: InvoiceRequestedV1 = {
            invoiceRequestId: invoice.id,
            requestNo: invoice.requestNo,
            contractId: invoice.contractId,
            customerId: invoice.customerId,
            status: 'PENDING',
          };
          await this.outbox.append(tx, this.envelope(invoice.id, payload, contract, INVOICE_REQUESTED));
          await tx.operationLog.create({
            data: {
              userId: this.actor.actorUserId,
              action: 'INVOICE_CREATE',
              targetType: 'INVOICE_REQUEST',
              targetId: invoice.id,
              // 审计只落标识符+金额：reason 自由文本落行不落审计。
              newValues: JSON.stringify({
                requestNo: invoice.requestNo,
                contractId: invoice.contractId,
                amount: invoice.amount.toFixed(2),
                reviewerId: data.reviewerId,
              }),
              ip: this.actor.ip,
            },
          });
          return invoice;
        }, async (tx, targetId) => {
          const existing = await tx.invoiceRequest.findFirst({ where: { id: targetId, AND: [replayScope, { contract: { deletedAt: null } }] } });
          if (!existing) throw new FinanceError(FINANCE_ERROR_CODES.INVOICE_NOT_FOUND, 404, 'record not found');
          return existing;
        });
      } catch (error) {
        if (attempt + 1 < INVOICE_NO_RETRY_LIMIT && isUniqueConflictOn(error, 'requestNo')) continue;
        throw error;
      }
    }
    throw new Error('unreachable');
  }

  /** 审计落行：标识符 only（逐形镜像 receivable-service :461-476）。 */
  private async appendAudit(
    tx: Prisma.TransactionClient,
    invoice: InvoiceRequest,
    action: 'INVOICE_APPROVE' | 'INVOICE_REJECT' | 'INVOICE_COMPLETE' | 'INVOICE_ASSIGN_REVIEWER' | 'INVOICE_ATTACHMENTS_ADDED',
    newValues: Record<string, unknown>,
  ): Promise<void> {
    await tx.operationLog.create({
      data: {
        userId: this.actor.actorUserId,
        action,
        targetType: 'INVOICE_REQUEST',
        targetId: invoice.id,
        newValues: JSON.stringify(newValues),
        ip: this.actor.ip,
      },
    });
  }

  /**
   * 开票动作级合同范围：以 resource='invoice' 解析范围目标（catalog invoice.* 码的
   * resource 为 'invoice'，授权上下文按 (resource, permissionCode) 双键过滤，缺省
   * 'contract' 恒空集 fail-closed——S15 教训），锚定合同列；本方法仅做委托。
   */
  private async buildRecordScopeWhere(permissionCode: PermissionCode): Promise<FinancialRecordScope> {
    return buildFinancialRecordScopeWhere(this.prisma, this.authorization, this.authorizationContext, permissionCode, 'invoice');
  }

  private async buildScopeWhere(permissionCode: PermissionCode): Promise<Prisma.ContractWhereInput> {
    return buildContractScopeWhere(
      this.prisma,
      this.authorization,
      this.authorizationContext,
      permissionCode,
      'invoice',
    );
  }

  /** 事件信封：organizationId 恒 null（同 receivable-service），branchId/teamId 锚定合同自身组织列。 */
  private envelope(
    objectId: string,
    payload: InvoiceRequestedV1 | InvoiceApprovedV1 | InvoiceRejectedV1 | InvoiceCompletedV1,
    contract: Pick<Contract, 'branchId' | 'professionalTeamId'>,
    eventType: string,
  ): EventEnvelopeInput {
    return {
      eventType,
      eventVersion: 1,
      objectType: 'INVOICE_REQUEST',
      objectId,
      operatorUserId: this.actor.actorUserId,
      organizationId: null,
      branchId: contract.branchId ?? null,
      teamId: contract.professionalTeamId ?? null,
      payload,
      traceId: this.actor.requestId ?? randomUUID(),
      occurredAt: new Date(),
    };
  }
}

/**
 * 开票金额入参：必填、>0、scale≤2、不超 Decimal(18,2) 精度（本地镜像
 * receivable-service normalizePaymentAmount 纪律——本项目惯例每服务各持一份，
 * 不 import 别件）。
 */
function normalizeInvoiceAmount(value: unknown): Prisma.Decimal {
  if (typeof value !== 'string' && typeof value !== 'number') {
    throw new MasterDataError('VALIDATION_FAILED', 400);
  }
  let amount: Prisma.Decimal;
  try {
    amount = new Prisma.Decimal(value);
  } catch {
    throw new MasterDataError('VALIDATION_FAILED', 400);
  }
  if (!amount.isFinite() || amount.isNegative() || amount.isZero() || amount.decimalPlaces() > 2) {
    throw new MasterDataError('VALIDATION_FAILED', 400);
  }
  if (amount.greaterThan(MAX_INVOICE_AMOUNT)) {
    throw new MasterDataError('VALIDATION_FAILED', 400);
  }
  return amount;
}

function normalizePage(value: unknown): number {
  if (value === undefined) return 1;
  const page = normalizeNonNegativeInteger(value);
  if (page < 1) throw new MasterDataError('VALIDATION_FAILED', 400);
  return page;
}

function normalizePageSize(value: unknown): number {
  if (value === undefined) return DEFAULT_PAGE_SIZE;
  const pageSize = normalizeNonNegativeInteger(value);
  if (pageSize < 1 || pageSize > MAX_PAGE_SIZE) throw new MasterDataError('VALIDATION_FAILED', 400);
  return pageSize;
}

function isUniqueConflictOn(error: unknown, field: string): boolean {
  if (!(error instanceof Prisma.PrismaClientKnownRequestError) || error.code !== 'P2002') return false;
  const target = error.meta?.target;
  const text = Array.isArray(target) ? target.join(',') : String(target ?? '');
  return text.includes(field);
}
