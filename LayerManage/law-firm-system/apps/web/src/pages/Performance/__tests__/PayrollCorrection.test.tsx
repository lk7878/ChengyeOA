import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { MemoryRouter } from 'react-router';
import { expect, test, vi } from 'vitest';
import { integrationApi, type PayrollBatch } from '@/api/business-integration';
import { PayrollCorrectionRequest, PayrollVoidInbox } from '../PayrollCorrection';

vi.mock('@/api/business-integration', () => ({
  integrationApi: { submitPayrollVoid: vi.fn(), payrollVoidInbox: vi.fn(), decidePayrollVoid: vi.fn() },
}));

test('finance must give a reason and confirm the batch is unpaid before starting correction', async () => {
  const batch = { id: 'original', title: '合成工资表', period: '2026-12', version: 2 } as PayrollBatch;
  const saved = vi.fn();
  vi.mocked(integrationApi.submitPayrollVoid).mockResolvedValue({ code: 200, message: '', data: { id: 'request' } });
  render(<PayrollCorrectionRequest batch={batch} close={vi.fn()} saved={saved} />);
  fireEvent.change(screen.getByRole('textbox', { name: '作废原因' }), { target: { value: '月份录入有误' } });
  fireEvent.click(screen.getByRole('button', { name: '提交作废审批' }));
  expect(await screen.findByText('请先核对实际付款情况')).toBeInTheDocument();
  expect(integrationApi.submitPayrollVoid).not.toHaveBeenCalled();
  fireEvent.click(screen.getByRole('checkbox', { name: /确认整批实际未发放/ }));
  fireEvent.click(screen.getByRole('button', { name: '提交作废审批' }));
  await waitFor(() => expect(saved).toHaveBeenCalledOnce());
  expect(integrationApi.submitPayrollVoid).toHaveBeenCalledWith('original', {
    version: 2, reason: '月份录入有误', confirmedUnpaid: true,
  });
});

test('an assigned reviewer confirms the unpaid batch and can open the original approval record', async () => {
  vi.mocked(integrationApi.payrollVoidInbox)
    .mockResolvedValueOnce({ code: 200, message: '', data: [{
      id: 'request', version: 1, title: '合成工资表', period: '2026-12', reason: '月份录入有误',
      originalApprovalId: 'workflow', requestedBy: '财务测试', canReview: true, signed: 0, required: 1, createdAt: '',
    }] })
    .mockResolvedValue({ code: 200, message: '', data: [] });
  vi.mocked(integrationApi.decidePayrollVoid).mockResolvedValue({ code: 200, message: '', data: { status: 'APPROVED' } });
  render(<MemoryRouter><PayrollVoidInbox /></MemoryRouter>);
  expect(await screen.findByRole('link', { name: '原审批' })).toHaveAttribute('href', '/approvals?role=PAYROLL_VOID&instance=workflow');
  fireEvent.click(screen.getByRole('button', { name: '同意作废' }));
  const dialog = await screen.findByRole('dialog');
  fireEvent.click(within(dialog).getByRole('checkbox', { name: /确认整批实际未发放/ }));
  fireEvent.click(within(dialog).getByRole('button', { name: '确认办理' }));
  await waitFor(() => expect(integrationApi.decidePayrollVoid).toHaveBeenCalledWith('request', {
    action: 'approve', version: 1, confirmedUnpaid: true,
  }));
  expect(await screen.findByText('暂无指派给我的工资作废申请')).toBeInTheDocument();
});
