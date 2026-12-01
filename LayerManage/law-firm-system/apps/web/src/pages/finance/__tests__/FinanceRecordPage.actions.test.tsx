import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { MemoryRouter, Route, Routes } from 'react-router';
import { beforeEach, expect, test, vi } from 'vitest';
import type { InvoiceView } from '@/api/invoice';
import FinanceRecordPage, { type FinanceKind } from '../FinanceRecordPage';
import { useAuthStore } from '@/stores/authStore';
import type { PermissionCode } from '@/features/authorization/types';
const mocks = vi.hoisted(() => ({
  detail: vi.fn(),
  cancel: vi.fn(),
  confirm: vi.fn(),
  void: vi.fn(),
  approve: vi.fn(),
  reject: vi.fn(),
  complete: vi.fn(),
  addIssuedFiles: vi.fn(),
  execute: vi.fn(),
  remove: vi.fn(),
}));
vi.mock('@/api/payment', () => ({
  paymentApi: { cancel: mocks.cancel, detail: mocks.detail, confirm: mocks.confirm, void: mocks.void },
}));
vi.mock('@/api/invoice', () => ({
  invoiceApi: {
    detail: mocks.detail,
    approve: mocks.approve,
    reject: mocks.reject,
    complete: mocks.complete,
    addIssuedFiles: mocks.addIssuedFiles,
  },
}));
vi.mock('@/api/refund', () => ({
  refundApi: { detail: mocks.detail, approve: mocks.approve, reject: mocks.reject, execute: mocks.execute },
}));
vi.mock('@/api/cost', () => ({
  costApi: { detail: mocks.detail, remove: mocks.remove },
  COST_CATEGORIES: [],
}));
vi.mock('@/features/crm/BusinessWorkspacePage', () => ({ BusinessTableLinks: () => null }));
vi.mock('@/features/auth/useStepUp', () => ({ useStepUp: () => ({ run: vi.fn(), dialogProps: {} }) }));
vi.mock('@/features/auth/components/StepUpDialog', () => ({ default: () => null }));
const record = {
  id: 'original-id',
  paymentNo: 'PAY-original',
  invoiceNo: 'INV-original',
  requestNo: 'REQ-original',
  amount: '9999999999999999.99',
  status: 'PENDING',
  version: 7,
  createdAt: '2026-09-01T00:00:00Z',
  updatedAt: '2026-09-01T00:00:00Z',
};
function permissions(codes: PermissionCode[]) {
  useAuthStore.setState({
    authorization: {
      userId: 'u',
      employeeId: null,
      isSystemAdmin: false,
      isSystemSuperAdmin: false,
      permissions: codes,
      menus: [],
      fieldCapabilities: {},
      validUntil: null,
      evaluatedAt: new Date().toISOString(),
    },
  });
}
function open(kind: FinanceKind, status = 'PENDING', invoiceFlags: Partial<InvoiceView> = {}) {
  mocks.detail.mockResolvedValue({ data: { ...record, status, ...invoiceFlags } });
  return render(
    <MemoryRouter initialEntries={['/record/original-id']}>
      <Routes>
        <Route path="/record/:id" element={<FinanceRecordPage kind={kind} />} />
      </Routes>
    </MemoryRouter>,
  );
}
beforeEach(() => {
  vi.clearAllMocks();
  for (const action of ['confirm', 'void', 'approve', 'reject', 'complete', 'addIssuedFiles', 'execute'] as const)
    mocks[action].mockResolvedValue({ data: { ...record, status: 'COMPLETED' } });
  mocks.remove.mockResolvedValue({ data: null });
  permissions([]);
});
test.each([
  ['payment', 'PENDING', 'payment.confirm', '确认收款'],
  ['payment', 'CONFIRMED', 'payment.void', '冲销收款'],
  ['refund', 'APPROVED', 'refund.execute', '执行退款减免'],
  ['cost', 'PENDING', 'cost.delete', '删除成本'],
] as const)('%s %s exposes %s only to the authorized operator', async (kind, status, permission, label) => {
  permissions([(kind + '.read') as PermissionCode]);
  const view = open(kind, status);
  await screen.findByText('9,999,999,999,999,999.99');
  expect(screen.queryByRole('button', { name: label })).not.toBeInTheDocument();
  view.unmount();
  permissions([(kind + '.read') as PermissionCode, permission]);
  open(kind, status);
  expect(await screen.findByRole('button', { name: label })).toBeInTheDocument();
});
test('payment reversal requires a nonblank reason and uses the original payment ID', async () => {
  permissions(['payment.read', 'payment.void']);
  open('payment', 'CONFIRMED');
  fireEvent.click(await screen.findByRole('button', { name: '冲销收款' }));
  const dialog = await screen.findByRole('dialog');
  fireEvent.click(within(dialog).getByRole('button', { name: '确认办理' }));
  await screen.findByText(/请输入|Please enter|is required/);
  expect(mocks.void).not.toHaveBeenCalled();
  fireEvent.change(within(dialog).getByLabelText('冲销原因'), { target: { value: '  原收款重复登记  ' } });
  fireEvent.click(within(dialog).getByRole('button', { name: '确认办理' }));
  await waitFor(() => expect(mocks.void).toHaveBeenCalledWith('original-id', { reason: '原收款重复登记' }));
});
test('invoice action visibility follows assignment and completion scope returned by the server', async () => {
  permissions(['invoice.read', 'invoice.approve', 'invoice.complete']);
  const generic = open('invoice', 'PENDING', { reviewerId: 'chosen', canReview: false });
  await screen.findByText('待审核');
  expect(screen.queryByRole('button', { name: '审批通过' })).not.toBeInTheDocument();
  generic.unmount();
  permissions(['invoice.create']);
  open('invoice', 'APPROVED', { canComplete: true });
  expect(await screen.findByRole('button', { name: '完成开票' })).toBeInTheDocument();
});

test('invoice completion requires both the number and an attachment and submits them together', async () => {
  open('invoice', 'APPROVED', { canComplete: true });
  fireEvent.click(await screen.findByRole('button', { name: '完成开票' }));
  const dialog = await screen.findByRole('dialog');
  const confirm = within(dialog).getByRole('button', { name: '确认办理' });
  const number = within(dialog).getByLabelText('发票号码');
  fireEvent.click(confirm);
  expect(await within(dialog).findByText('请输入发票号码')).toBeInTheDocument();
  expect(await within(dialog).findByText('请上传发票附件')).toBeInTheDocument();
  expect(mocks.complete).not.toHaveBeenCalled();
  fireEvent.change(number, { target: { value: '  1234567  ' } });
  fireEvent.click(confirm);
  expect(mocks.complete).not.toHaveBeenCalled();
  const file = new File(['%PDF-1.4'], '测试发票.pdf', { type: 'application/pdf' });
  fireEvent.change(dialog.querySelector('input[type=file]')!, { target: { files: [file] } });
  await within(dialog).findByText('测试发票.pdf');
  fireEvent.click(confirm);
  await waitFor(() => expect(mocks.complete).toHaveBeenCalledWith('original-id', {
    invoiceNo: '1234567',
    attachments: [{ fileName: '测试发票.pdf', base64: 'JVBERi0xLjQ=' }],
  }));
});

test('historical invoice can add a missing attachment without changing the invoice number', async () => {
  permissions(['invoice.read']);
  open('invoice', 'COMPLETED', { canAddIssuedFiles: true, issuedFiles: [] });
  expect(await screen.findByText('未上传')).toBeInTheDocument();
  fireEvent.click(screen.getByRole('button', { name: '补传发票附件' }));
  const dialog = await screen.findByRole('dialog');
  expect(within(dialog).queryByLabelText('发票号码')).not.toBeInTheDocument();
  const file = new File(['%PDF-1.4'], '补传发票.pdf', { type: 'application/pdf' });
  fireEvent.change(dialog.querySelector('input[type=file]')!, { target: { files: [file] } });
  await within(dialog).findByText('补传发票.pdf');
  mocks.detail.mockResolvedValue({ data: {
    ...record, status: 'COMPLETED', version: 8,
    issuedFiles: [{ id: 'file-id', fileName: file.name }], canAddIssuedFiles: false,
  } });
  fireEvent.click(within(dialog).getByRole('button', { name: '确认办理' }));
  await waitFor(() => expect(mocks.addIssuedFiles).toHaveBeenCalledWith('original-id', {
    version: 7,
    attachments: [{ fileName: '补传发票.pdf', base64: 'JVBERi0xLjQ=' }],
  }));
  expect(await screen.findByRole('button', { name: '补传发票.pdf' })).toBeInTheDocument();
  expect(screen.getByText('INV-original')).toBeInTheDocument();
  expect(screen.queryByRole('button', { name: '补传发票附件' })).not.toBeInTheDocument();
});

test('invoice approval failure retains the comment and does not complete an invoice', async () => {
  mocks.approve.mockRejectedValue({ response: { status: 409, data: { message: '版本冲突' } } });
  open('invoice', 'PENDING', { reviewerId: 'chosen', canReview: true });
  fireEvent.click(await screen.findByRole('button', { name: '审批通过' }));
  const dialog = await screen.findByRole('dialog');
  fireEvent.change(within(dialog).getByLabelText('办理意见'), { target: { value: '核对原票据' } });
  fireEvent.click(within(dialog).getByRole('button', { name: '确认办理' }));
  await screen.findByText('版本冲突');
  expect(within(dialog).getByLabelText('办理意见')).toHaveValue('核对原票据');
  expect(mocks.complete).not.toHaveBeenCalled();
});
test('deleting a cost requires explicit confirmation and cancellation leaves the row intact', async () => {
  permissions(['cost.read', 'cost.delete']);
  open('cost');
  fireEvent.click(await screen.findByRole('button', { name: '删除成本' }));
  const dialog = await screen.findByRole('dialog');
  expect(mocks.remove).not.toHaveBeenCalled();
  fireEvent.click(within(dialog).getByRole('button', { name: /Cancel|取\s*消/ }));
  expect(mocks.remove).not.toHaveBeenCalled();
  fireEvent.click(screen.getByRole('button', { name: '删除成本' }));
  fireEvent.click(within(await screen.findByRole('dialog')).getByRole('button', { name: '确认办理' }));
  await waitFor(() => expect(mocks.remove).toHaveBeenCalledWith('original-id'));
});

test('receipt confirmation stays explicit and explains a zero contract amount without replacing the pending record', async () => {
  permissions(['payment.read', 'payment.confirm']);
  mocks.confirm.mockRejectedValue({ response: { status: 409, data: { message: 'PAYMENT_CONTRACT_AMOUNT_INVALID' } } });
  open('payment', 'PENDING');
  await screen.findByText('待确认到账');
  expect(mocks.confirm).not.toHaveBeenCalled();
  fireEvent.click(screen.getByRole('button', { name: '确认收款' }));
  const dialog = await screen.findByRole('dialog');
  expect(within(dialog).getByText(/请本人核对银行实际到账后再确认/)).toBeInTheDocument();
  expect(mocks.confirm).not.toHaveBeenCalled();
  fireEvent.click(within(dialog).getByRole('button', { name: '确认办理' }));
  await within(dialog).findByText(/关联合同金额为 0 或无效/);
  expect(screen.getByText('待确认到账')).toBeInTheDocument();
  expect(mocks.confirm).toHaveBeenCalledTimes(1);
  expect(mocks.confirm.mock.calls[0][0]).toBe('original-id');
});

test('pending receipt cancellation requires reason and preserves the original id and displayed version', async () => {
  permissions(['payment.read','payment.confirm']);
  mocks.cancel.mockResolvedValue({data:{...record,status:'CANCELLED',version:8,cancelledAt:'2026-12-01T00:00:00Z',cancelledBy:'u',cancelReason:'重复'}});
  open('payment');
  fireEvent.click(await screen.findByRole('button',{name:'取消待确认收款'}));
  const dialog=await screen.findByRole('dialog');
  fireEvent.click(within(dialog).getByRole('button',{name:'确认办理'}));
  await screen.findByText(/请输入|Please enter|is required/);expect(mocks.cancel).not.toHaveBeenCalled();
  fireEvent.change(within(dialog).getByLabelText('取消原因'),{target:{value:'  重复  '}});
  fireEvent.click(within(dialog).getByRole('button',{name:'确认办理'}));
  await waitFor(()=>expect(mocks.cancel).toHaveBeenCalledWith('original-id',{reason:'重复',version:7}));
  expect(mocks.confirm).not.toHaveBeenCalled();expect(mocks.void).not.toHaveBeenCalled();
  expect(await screen.findByText('已取消')).toBeInTheDocument();
});


test('assigned reviewer sees the materials inside the invoice and retains the summary after processing', async () => {
  permissions(['case.read', 'contract.read']);
  const materials: NonNullable<InvoiceView['reviewMaterials']> = {
    source: 'BACKFILLED', capturedAt: '2026-12-01T00:00:00Z', customerName: '合成客户',
    contractNo: 'CX-100', contractAmount: '45000.00', caseNo: 'CA-100', submitterName: '合成财务',
    attachmentsAvailable: true, attachments: [{ id: 'pdf', fileName: '签章.pdf' }],
  };
  open('invoice', 'PENDING', { reviewerId: 'chosen', canReview: true, caseId: 'case-id', contractId: 'contract-id', reviewMaterials: materials });
  expect(await screen.findByText('合成客户')).toBeInTheDocument();
  expect(screen.getByText('资料补录时间')).toBeInTheDocument();
  expect(screen.getByRole('button', { name: '签章.pdf' })).toBeInTheDocument();
  expect(screen.queryByRole('link', { name: /关联合同|关联案件|CX-100|CA-100/ })).not.toBeInTheDocument();

  mocks.detail.mockResolvedValue({ data: {
    ...record, status: 'APPROVED', version: record.version + 1,
    reviewMaterials: { ...materials, attachmentsAvailable: false, attachments: [] },
  } });
  fireEvent.click(screen.getByRole('button', { name: /刷\s*新/ }));
  expect(await screen.findByText('审批资料摘要')).toBeInTheDocument();
  expect(screen.queryByRole('button', { name: '签章.pdf' })).not.toBeInTheDocument();
});
