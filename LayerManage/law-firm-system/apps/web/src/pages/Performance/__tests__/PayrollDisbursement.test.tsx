import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { expect, test, vi } from 'vitest';
import { integrationApi, type PayrollBatch } from '@/api/business-integration';
import { approvalMaterialsApi } from '@/api/approval-materials';
import { disbursementCounts, RegisterPayrollDisbursement } from '../PayrollDisbursement';

vi.mock('@/api/business-integration', () => ({ integrationApi: { registerPayrollDisbursement: vi.fn() } }));
vi.mock('@/api/approval-materials', async importOriginal => {
  const original = await importOriginal<typeof import('@/api/approval-materials')>();
  return { ...original, approvalMaterialsApi: { ...original.approvalMaterialsApi, upload: vi.fn() } };
});

test('already registered rows only need a receipt and confirmation', async () => {
  const batch = {
    id: 'batch', title: '测试工资表', period: '2026-12', version: 4,
    paymentSummary: { settlements: 2, settled: 2, adjustments: 0, adjusted: 0 },
  } as PayrollBatch;
  const saved = vi.fn();
  vi.mocked(approvalMaterialsApi.upload).mockResolvedValue({
    code: 200, message: '', data: { id: 'receipt' } as Awaited<ReturnType<typeof approvalMaterialsApi.upload>>['data'],
  });
  vi.mocked(integrationApi.registerPayrollDisbursement).mockResolvedValue({ code: 200, message: '', data: { batchId: 'batch' } });
  render(<RegisterPayrollDisbursement batch={batch} close={vi.fn()} saved={saved} />);

  expect(screen.getByRole('dialog', { name: '补录发放凭证' })).toBeInTheDocument();
  expect(screen.getByText(/已登记 2 条，待登记 0 条/)).toBeInTheDocument();
  expect(screen.getByRole('button', { name: '保存凭证' })).toBeDisabled();
  const file = new File(['%PDF-test'], '回单.pdf', { type: 'application/pdf' });
  fireEvent.change(document.querySelector('input[type="file"]')!, { target: { files: [file] } });
  expect(await screen.findByText('回单.pdf')).toBeInTheDocument();
  fireEvent.change(screen.getByLabelText('实际发放日期'), { target: { value: '2020-12-01' } });
  fireEvent.click(screen.getByRole('button', { name: '保存凭证' }));
  expect(await screen.findByText('请确认整批已实际付款')).toBeInTheDocument();
  expect(approvalMaterialsApi.upload).not.toHaveBeenCalled();

  fireEvent.click(screen.getByRole('checkbox', { name: /确认整批已实际付款/ }));
  fireEvent.click(screen.getByRole('button', { name: '保存凭证' }));
  await waitFor(() => expect(saved).toHaveBeenCalledOnce());
  expect(approvalMaterialsApi.upload).toHaveBeenCalledWith(file);
  expect(integrationApi.registerPayrollDisbursement).toHaveBeenCalledWith('batch', {
    version: 4, paidOn: '2020-12-01', confirmedPaid: true, attachmentId: 'receipt',
  });
});

test('a partially registered batch shows the remaining records', () => {
  const batch = {
    title: '测试工资', period: '2026-12',
    paymentSummary: { settlements: 2, settled: 1, adjustments: 1, adjusted: 0 },
  } as PayrollBatch;
  expect(disbursementCounts(batch)).toEqual({ total: 3, registered: 1, remaining: 2, proofOnly: false });
  render(<RegisterPayrollDisbursement batch={batch} close={vi.fn()} saved={vi.fn()} />);
  expect(screen.getByRole('dialog', { name: '整批登记发放' })).toBeInTheDocument();
  expect(screen.getByText(/已登记 1 条，待登记 2 条/)).toBeInTheDocument();
});
