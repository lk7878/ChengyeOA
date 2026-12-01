// 开票申请金额以十进制字符串传输；详情接口同时返回当前人员的办理权限。
import request from './request';
import type { ApiResponse } from '@/types';
import type { PagedResult } from './types';

export const INVOICE_STATUSES = ['PENDING', 'APPROVED', 'REJECTED', 'COMPLETED'] as const;
export type InvoiceStatus = (typeof INVOICE_STATUSES)[number];

export interface InvoiceFile {
  id: string;
  fileName: string;
}

export interface InvoiceReviewMaterials {
  source: 'SUBMITTED' | 'BACKFILLED';
  capturedAt: string;
  contractNo: string;
  contractAmount: string;
  customerName: string;
  caseNo: string | null;
  submitterName: string | null;
  attachments: InvoiceFile[];
  attachmentsAvailable: boolean;
}

/** 镜像 apps/server app/application/finance/finance-projection.ts InvoiceRequestView（日期传输层为 ISO 串）。 */
export interface InvoiceView {
  caseId?: string | null;
  linkedCase?: { id: string; caseNo: string; title: string } | null;
  id: string;
  requestNo: string;
  contractId: string;
  customerId: string;
  amount: string;
  reason: string | null;
  status: InvoiceStatus;
  reviewerId: string | null;
  contractNo?: string;
  caseNo?: string | null;
  reviewerLabel?: string;
  reviewMaterials?: InvoiceReviewMaterials;
  canReview?: boolean;
  canAssignReviewer?: boolean;
  canComplete?: boolean;
  canAddIssuedFiles?: boolean;
  issuedFiles?: InvoiceFile[];
  approvedBy: string | null;
  approvedAt: string | null;
  approvalComment: string | null;
  invoiceNo: string | null;
  completedBy: string | null;
  completedAt: string | null;
  createdBy: string;
  updatedBy: string | null;
  version: number;
  createdAt: string;
  updatedAt: string;
}

/** 镜像 finance-types.ts CreateInvoiceInput；amount 必填正数 scale≤2。 */
export interface CreateInvoiceInput {
  caseId?: string;
  caseNo?: string;
  contractId: string;
  amount: string | number;
  reviewerId: string;
  reason?: string;
  idempotencyKey?: string;
}

/** 镜像 finance-types.ts InvoiceActionInput（approve/reject 共享；comment 可选）。 */
export interface InvoiceActionInput {
  comment?: string;
  idempotencyKey?: string;
}

export interface InvoiceFileUpload {
  fileName: string;
  base64: string;
}

export interface CompleteInvoiceInput {
  invoiceNo: string;
  attachments: InvoiceFileUpload[];
  idempotencyKey?: string;
}

/** 镜像 finance-types.ts ListInvoicesQuery。 */
export interface ListInvoicesQuery {
  caseId?: string;
  caseNo?: string;
  page?: number;
  pageSize?: number;
  status?: InvoiceStatus;
  contractId?: string;
  customerId?: string;
}

export interface InvoiceReviewer {
  id: string;
  label: string;
}

export const invoiceApi = {
  reviewers: () => request.get<ApiResponse<InvoiceReviewer[]>>('/v1/invoices/reviewers'),
  assignReviewer: (id: string, data: { reviewerId: string; version: number }) =>
    request.post<ApiResponse<InvoiceView>>(`/v1/invoices/${id}/assign-reviewer`, data),
  /** POST /api/v1/invoices（invoice.create）：开票申请（仅 SIGNED/EFFECTIVE 合同），PENDING。 */
  create: (data: CreateInvoiceInput) =>
    request.post<ApiResponse<InvoiceView>>('/v1/invoices', data),
  /** GET /api/v1/invoices */
  list: (params?: ListInvoicesQuery) =>
    request.get<ApiResponse<PagedResult<InvoiceView>>>('/v1/invoices', { params }),
  /** GET /api/v1/invoices/:id */
  detail: (id: string) =>
    request.get<ApiResponse<InvoiceView>>(`/v1/invoices/${id}`),
  /** POST /api/v1/invoices/:id/approve：PENDING→APPROVED。 */
  approve: (id: string, data: InvoiceActionInput = {}) =>
    request.post<ApiResponse<InvoiceView>>(`/v1/invoices/${id}/approve`, data),
  /** POST /api/v1/invoices/:id/reject：PENDING→REJECTED，comment 必填。 */
  reject: (id: string, data: InvoiceActionInput) =>
    request.post<ApiResponse<InvoiceView>>(`/v1/invoices/${id}/reject`, data),
  /** POST /api/v1/invoices/:id/complete：APPROVED→COMPLETED，保存发票号码和附件。 */
  complete: (id: string, data: CompleteInvoiceInput) =>
    request.post<ApiResponse<InvoiceView>>(`/v1/invoices/${id}/complete`, data, { timeout: 60000 }),
  addIssuedFiles: (id: string, data: { version: number; attachments: InvoiceFileUpload[] }) =>
    request.post<ApiResponse<InvoiceView>>(`/v1/invoices/${id}/issued-files`, data, { timeout: 60000 }),
};
