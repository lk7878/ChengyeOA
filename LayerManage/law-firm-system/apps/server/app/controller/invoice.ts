// 开票申请接口。财务范围、指定审核人和状态转换由服务层校验。
import { Controller } from 'egg';

import { servePreview } from '../application/files/preview';
import { invoiceService } from '../application/finance/finance-factory';
import {
  CompleteInvoiceInput,
  CreateInvoiceInput,
  InvoiceActionInput,
  ListInvoicesQuery,
} from '../application/finance/finance-types';
import { InvoiceStatus } from '../domain/finance/finance-types';
import { MasterDataError } from '../domain/master-data/master-data-errors';
import { assertExactKeys } from '../domain/master-data/master-data-validation';

const CREATE_BODY_KEYS = ['contractId', 'caseId', 'caseNo', 'amount', 'reason', 'idempotencyKey', 'reviewerId'] as const;
const ACTION_BODY_KEYS = ['comment', 'idempotencyKey'] as const;
const COMPLETE_BODY_KEYS = ['invoiceNo', 'attachments', 'idempotencyKey'] as const;

export default class InvoiceController extends Controller {
  /** POST /api/v1/invoices（invoice.create）：开票申请，PENDING。 */
  async create() {
    const body = this.ctx.request.body;
    assertExactKeys(body, CREATE_BODY_KEYS);
    this.respond(await invoiceService(this.ctx).createInvoice(body as unknown as CreateInvoiceInput));
  }

  async reviewers() {
    this.respond(await invoiceService(this.ctx).listReviewers());
  }

  async assignReviewer() {
    const body = this.ctx.request.body;
    assertExactKeys(body, ['reviewerId', 'version']);
    this.respond(await invoiceService(this.ctx).assignReviewer(
      this.ctx.params.id,
      body as unknown as { reviewerId: string; version: number },
    ));
  }

  /** GET /api/v1/invoices（invoice.read）：范围列表 + status/contractId/customerId 过滤。 */
  async index() {
    this.respond(await invoiceService(this.ctx).listInvoices(parseInvoiceListQuery(this.ctx.query)));
  }

  /** GET /api/v1/invoices/:id：详情，含指定审核人本单读取权限。 */
  async show() {
    this.ctx.set('Cache-Control', 'private, no-store');
    this.respond(await invoiceService(this.ctx).getInvoice(this.ctx.params.id));
  }

  async reviewFile() {
    const { id, fileId } = this.ctx.params;
    const service = invoiceService(this.ctx);
    this.ctx.set('Cache-Control', 'private, no-store');
    await this.respondFile(await service.readReviewFile(id, fileId), () => service.checkReviewFile(id, fileId));
  }

  async issuedFile() {
    const { id, fileId } = this.ctx.params;
    const service = invoiceService(this.ctx);
    this.ctx.set('Cache-Control', 'private, no-store');
    await this.respondFile(await service.readIssuedFile(id, fileId), () => service.checkIssuedFile(id, fileId));
  }

  async addIssuedFiles() {
    const body = this.ctx.request.body;
    assertExactKeys(body, ['version', 'attachments']);
    this.respond(await invoiceService(this.ctx).addIssuedFiles(
      this.ctx.params.id, body as unknown as { version: number; attachments: unknown },
    ));
  }

  private async respondFile(file: { fileName: string; bytes: Buffer }, verify: () => Promise<void>) {
    if (this.ctx.query.preview === '1') {
      await servePreview(this.ctx, file.fileName, file.bytes);
      try {
        await verify();
      } catch (error) {
        this.ctx.remove('Content-Disposition');
        this.ctx.remove('X-OA-Preview');
        throw error;
      }
      return;
    }
    await verify();
    this.ctx.attachment(file.fileName);
    this.ctx.set('X-Content-Type-Options', 'nosniff');
    this.ctx.type = 'application/octet-stream';
    this.ctx.body = file.bytes;
  }

  /** POST /api/v1/invoices/:id/approve：PENDING→APPROVED。 */
  async approve() {
    const body = this.ctx.request.body;
    assertExactKeys(body, ACTION_BODY_KEYS);
    this.respond(await invoiceService(this.ctx).approveInvoice(
      this.ctx.params.id,
      body as unknown as InvoiceActionInput,
    ));
  }

  /** POST /api/v1/invoices/:id/reject：PENDING→REJECTED。 */
  async reject() {
    const body = this.ctx.request.body;
    assertExactKeys(body, ACTION_BODY_KEYS);
    this.respond(await invoiceService(this.ctx).rejectInvoice(
      this.ctx.params.id,
      body as unknown as InvoiceActionInput,
    ));
  }

  /** POST /api/v1/invoices/:id/complete：APPROVED→COMPLETED。 */
  async complete() {
    const body = this.ctx.request.body;
    assertExactKeys(body, COMPLETE_BODY_KEYS);
    this.respond(await invoiceService(this.ctx).completeInvoice(
      this.ctx.params.id,
      body as unknown as CompleteInvoiceInput,
    ));
  }

  private respond(data: unknown): void {
    this.ctx.body = { code: 200, message: 'success', data };
  }
}

function parseInvoiceListQuery(input: unknown): ListInvoicesQuery {
  assertExactKeys(input, ['page', 'pageSize', 'status', 'contractId', 'customerId', 'caseId', 'caseNo']);
  const query: ListInvoicesQuery = {};
  if (input.page !== undefined) query.page = parseQueryInteger(input.page);
  if (input.pageSize !== undefined) query.pageSize = parseQueryInteger(input.pageSize);
  if (input.status !== undefined) query.status = input.status as InvoiceStatus;
  if (input.contractId !== undefined) query.contractId = input.contractId as string;
  if (input.customerId !== undefined) query.customerId = input.customerId as string;
  if (input.caseId !== undefined) query.caseId = input.caseId as string;
  if (input.caseNo !== undefined) query.caseNo = input.caseNo as string;
  return query;
}

/** query 数字解析：非法形态 400（与 payment/lead/customer 控制器同一纪律）。 */
function parseQueryInteger(value: unknown): number {
  if (typeof value !== 'string' || !/^[1-9]\d*$/.test(value)) {
    throw new MasterDataError('VALIDATION_FAILED', 400);
  }
  return Number(value);
}
