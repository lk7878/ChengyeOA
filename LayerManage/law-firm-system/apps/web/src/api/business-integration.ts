import request from './request';
import type { ApiResponse } from '@/types';
import type { ApprovalAttachment } from './approval-materials';
type PayrollBatchReference = { id: string; title: string; period: string };
export interface PayrollVoidRecord {
  id: string;
  version: number;
  status: 'PENDING' | 'APPROVED' | 'REJECTED' | 'WITHDRAWN';
  reason: string;
  createdAt: string;
  requesterName?: string;
  decidedAt?: string;
  deciderName?: string;
  decisionReason?: string;
  reviewerIds: string[];
  approvedBy: string[];
  replacement?: PayrollBatchReference;
}
export interface PayrollVoidReview {
  id: string;
  version: number;
  title: string;
  period: string;
  reason: string;
  originalApprovalId?: string;
  requestedBy?: string;
  createdAt: string;
  canReview: boolean;
  signed: number;
  required: number;
}
export interface PayrollDisbursement {
  paidOn: string;
  registeredAt: string;
  registeredByName?: string;
  attachment: { id: string; fileName: string };
}
export interface HrPayrollBonus {
  performanceId: string; employeeNo: string; employeeName: string; amount: string;
  payPeriod: string; status: string; performance?: { period: string; type: string };
}
export interface PayrollBatch {
  hrBonuses?: HrPayrollBonus[];
  canImportHrBonuses?: boolean;
  canReleaseHrBonuses?: boolean;
  id: string;
  title: string;
  period: string;
  version: number;
  draftEditable: boolean;
  canDeleteDraft?: boolean;
  hasPayrollHistory?: boolean;
  canRequestVoid?: boolean;
  hasPayment?: boolean;
  canRegisterDisbursement?: boolean;
  disbursement?: PayrollDisbursement | null;
  paymentSummary?: { settlements: number; adjustments: number; settled: number; adjusted: number; bonuses?: number; bonusesPaid?: number };
  voidRequest?: PayrollVoidRecord | null;
  correctionOf?: PayrollBatchReference | null;
  attachmentId: string;
  attachment: ApprovalAttachment;
  instance: { id: string; status: string } | null;
}
export interface LedgerRow {
  id: string;
  title: string;
  businessType: string;
  definitionName: string;
  decidedAt: string;
  content: Record<string, unknown>;
  formSnapshot: { formSchema?: { fields?: Array<{ key: string; label: string }> } } | null;
  sync: { target: string; status: string; reason: string | null; targetId: string | null } | null;
}
export interface SyncRule {
  id: string;
  name: string;
  code: string;
  syncRule: { target: string } | null;
}
export const integrationApi = {
  hrBonusCandidates: (id: string) => request.get<ApiResponse<HrPayrollBonus[]>>(`/v1/payroll-batches/${id}/hr-bonuses`),
  importHrBonuses: (id: string, data: { version: number; ids: string[] }) => request.post(`/v1/payroll-batches/${id}/hr-bonuses`, data),
  releaseHrBonuses: (id: string, version: number) => request.post(`/v1/payroll-batches/${id}/hr-bonuses/release`, { version }),
  bindCase: (id: string, data: { contractId: string; version: number }) =>
    request.post(`/v1/cases/${id}/finance-contract`, data),
  payroll: (page = 1) =>
    request.get<ApiResponse<{ list: PayrollBatch[]; total: number }>>('/v1/payroll-batches', {
      params: { page },
    }),
  payrollDetail: (id: string) => request.get<ApiResponse<PayrollBatch>>('/v1/payroll-batches/' + id),
  savePayroll: (
    data: { title: string; period: string; attachmentId: string; version?: number },
    id?: string,
  ) =>
    id
      ? request.put<ApiResponse<PayrollBatch>>(`/v1/payroll-batches/${id}`, data)
      : request.post<ApiResponse<PayrollBatch>>('/v1/payroll-batches', data),
  changePayrollPeriod: (id: string, data: { period: string; version: number }) =>
    request.patch<ApiResponse<PayrollBatch>>(`/v1/payroll-batches/${id}/period`, data),
  deletePayrollDraft: (id: string, version: number) =>
    request.delete<ApiResponse<{ id: string }>>(`/v1/payroll-batches/${id}`, { data: { version } }),
  registerPayrollDisbursement: (id: string, data: { version: number; paidOn: string; attachmentId: string; confirmedPaid: boolean }) =>
    request.post<ApiResponse<{ batchId: string }>>(`/v1/payroll-batches/${id}/disbursement`, data),
  submitPayrollVoid: (id: string, data: { version: number; reason: string; confirmedUnpaid: boolean }) =>
    request.post<ApiResponse<{ id: string }>>(`/v1/payroll-batches/${id}/void-requests`, data),
  payrollVoidInbox: () => request.get<ApiResponse<PayrollVoidReview[]>>('/v1/payroll-void-requests'),
  decidePayrollVoid: (id: string, data: { version: number; action: 'approve' | 'reject' | 'withdraw'; reason?: string; confirmedUnpaid?: boolean }) =>
    request.post<ApiResponse<{ status: string; replacementId?: string }>>(`/v1/payroll-void-requests/${id}/decision`, data),
  ledger: (page = 1, target?: string) =>
    request.get<ApiResponse<{ list: LedgerRow[]; total: number }>>('/v1/approval-ledger', {
      params: { page, target },
    }),
  retry: (id: string) => request.post('/v1/approval-ledger/' + id + '/retry', {}),
  rules: () => request.get<ApiResponse<SyncRule[]>>('/v1/approval-sync-rules'),
  setRule: (id: string, target: string) => request.put('/v1/approval-sync-rules/' + id, { target }),
};
