import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { MemoryRouter } from 'react-router';
import { expect, test, vi } from 'vitest';
import { integrationApi, type PayrollBatch } from '@/api/business-integration';
import PayrollPanel from '../PayrollPanel';

vi.mock('@/stores/authStore', () => ({
  useAuthStore: (select: (state: { hasPermission: () => boolean }) => unknown) => select({ hasPermission: () => true }),
}));
vi.mock('@/api/business-integration', () => ({
  integrationApi: { payroll: vi.fn(), changePayrollPeriod: vi.fn(), deletePayrollDraft: vi.fn() },
}));

test('only a currently editable payroll draft can be corrected or removed', async () => {
  const batch = {
    id: 'draft', title: '测试工资草稿', period: '2026-11', attachmentId: 'file-id',
    attachment: { fileName: '测试工资.xlsx' }, version: 1, draftEditable: true, instance: null,
  } as PayrollBatch;
  const locked = {
    ...batch, id: 'locked', title: '已入薪测试批次', period: '2026-10', draftEditable: false,
  };
  const updated = { ...batch, period: '2026-12', version: 2 };
  vi.mocked(integrationApi.payroll)
    .mockResolvedValueOnce({ data: { list: [batch, locked], total: 2 }, code: 200, message: '' })
    .mockResolvedValueOnce({ data: { list: [updated, locked], total: 2 }, code: 200, message: '' })
    .mockResolvedValue({ data: { list: [locked], total: 1 }, code: 200, message: '' });
  vi.mocked(integrationApi.changePayrollPeriod).mockResolvedValue({ data: updated, code: 200, message: '' });
  vi.mocked(integrationApi.deletePayrollDraft).mockResolvedValue({ data: { id: batch.id }, code: 200, message: '' });
  render(<MemoryRouter><PayrollPanel /></MemoryRouter>);

  const button = await screen.findByRole('button', { name: /工资月份 2026-11/ });
  const lockedRow = screen.getByText(locked.title).closest('tr')!;
  fireEvent.doubleClick(within(lockedRow).getByText('2026-10'));
  expect(screen.queryByLabelText('修改工资月份')).toBeNull();
  expect(within(lockedRow).queryByRole('button', { name: '删除草稿' })).toBeNull();

  fireEvent.doubleClick(button);
  fireEvent.change(screen.getByLabelText('修改工资月份'), { target: { value: '2026-12' } });
  fireEvent.click(screen.getByRole('button', { name: /保\s*存/ }));
  expect(integrationApi.changePayrollPeriod).toHaveBeenCalledWith('draft', { period: '2026-12', version: 1 });
  expect(await screen.findByRole('link', { name: '打开对应月份的财务月汇总' })).toHaveAttribute('href', '/case-performance?tab=finance&period=2026-12');

  fireEvent.click(screen.getByRole('button', { name: '删除草稿' }));
  const dialog = await screen.findByRole('dialog');
  expect(within(dialog).getByText(/确认删除.*2026-12/)).toBeInTheDocument();
  fireEvent.click(within(dialog).getByRole('button', { name: /删\s*除/ }));
  await waitFor(() => expect(integrationApi.deletePayrollDraft).toHaveBeenCalledWith('draft', 2));
  await waitFor(() => expect(screen.queryByText(batch.title)).toBeNull());
  expect(screen.getByText(locked.title)).toBeInTheDocument();
});
