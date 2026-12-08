import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { beforeEach, expect, test, vi } from 'vitest';
import { ImportHrBonuses, PerformanceBonusConfirm, HrBonusDetails } from '../HrBonusPayroll';
import { disbursementCounts } from '../PayrollDisbursement';
import { integrationApi, type PayrollBatch } from '@/api/business-integration';
import type { Performance } from '@/types';
const mocks = vi.hoisted(() => ({ bonusFinanceOptions: vi.fn(), confirmBonus: vi.fn() }));
vi.mock('@/api/organization', () => ({ performanceApi: mocks }));
vi.mock('@/api/business-integration', () => ({ integrationApi: { hrBonusCandidates: vi.fn(), importHrBonuses: vi.fn(), releaseHrBonuses: vi.fn() } }));
const batch = { id: 'batch', title: '十二月工资', period: '2026-12', version: 7 } as PayrollBatch;
beforeEach(() => { vi.clearAllMocks(); });

test('finance must select confirmed awards and explicitly confirm the exact import list', async () => {
  vi.mocked(integrationApi.hrBonusCandidates).mockResolvedValue({ code: 200, message: '', data: [{ performanceId: 'p1', employeeNo: '006', employeeName: '合成员工', amount: '250.10', payPeriod: '2026-12', status: 'CONFIRMED', performance: { period: '2026-11', type: 'MONTHLY' } }] });
  vi.mocked(integrationApi.importHrBonuses).mockResolvedValue({} as never);
  const saved = vi.fn(); render(<ImportHrBonuses batch={batch} close={vi.fn()} saved={saved} />);
  await screen.findByText('合成员工');
  const button = screen.getByRole('button', { name: '核对无误，导入并重算' }); expect(button).toBeDisabled();
  expect(screen.getByText(/保留原有“其他应发”/)).toBeInTheDocument();
  fireEvent.click(screen.getAllByRole('checkbox')[1]);
  expect(screen.getByText('已选 1 笔，合计 250.10 元。')).toBeInTheDocument();
  fireEvent.click(button);
  await waitFor(() => expect(saved).toHaveBeenCalledOnce());
  expect(integrationApi.importHrBonuses).toHaveBeenCalledWith('batch', { version: 7, ids: ['p1'] });
});

test('no candidates cannot import; an API conflict remains visible without claiming success', async () => {
  vi.mocked(integrationApi.hrBonusCandidates).mockRejectedValue(new Error('奖金读取失败'));
  render(<ImportHrBonuses batch={batch} close={vi.fn()} saved={vi.fn()} />);
  await screen.findByText('奖金读取失败');
  expect(screen.getByRole('button', { name: '核对无误，导入并重算' })).toBeDisabled();
  expect(integrationApi.importHrBonuses).not.toHaveBeenCalled();
});

test('HR can confirm only positive confirmed bonuses and selects a finance recipient', async () => {
  mocks.bonusFinanceOptions.mockResolvedValue({ data: [{ id: 'finance', label: '财务经办人甲' }] });
  mocks.confirmBonus.mockResolvedValue({});
  const row = { id: 'perf', status: 'CONFIRMED', bonus: '250.10', version: 4, period: '2026-12', employee: { name: '合成员工' } } as Performance;
  const saved = vi.fn(); const view = render(<PerformanceBonusConfirm row={{ ...row, status: 'PENDING' }} saved={saved} />);
  expect(screen.queryByRole('button')).not.toBeInTheDocument();
  view.rerender(<PerformanceBonusConfirm row={row} saved={saved} />);
  fireEvent.click(screen.getByRole('button', { name: '确认奖金入薪' }));
  await waitFor(() => expect(mocks.bonusFinanceOptions).toHaveBeenCalledOnce());
  fireEvent.mouseDown(screen.getByRole('combobox'));
  fireEvent.click(await screen.findByText('财务经办人甲'));
  fireEvent.click(screen.getByRole('button', { name: '确认并交财务核对' }));
  await waitFor(() => expect(saved).toHaveBeenCalledOnce());
  expect(mocks.confirmBonus).toHaveBeenCalledWith('perf', { version: 4, payPeriod: '2026-12', financeUserId: 'finance' });
});

test('releasing requires explicit confirmation and paid case lines do not mark pending HR bonuses paid', async () => {
  vi.mocked(integrationApi.releaseHrBonuses).mockResolvedValue({} as never);
  const saved = vi.fn(); render(<HrBonusDetails batch={{ ...batch, hrBonuses: [], canReleaseHrBonuses: true }} close={vi.fn()} saved={saved} canUpdate />);
  fireEvent.click(screen.getByRole('button', { name: '撤销人事奖金入薪' }));
  expect(integrationApi.releaseHrBonuses).not.toHaveBeenCalled();
  fireEvent.click(screen.getByRole('button', { name: '确认撤销全部人事奖金入薪' }));
  await waitFor(() => expect(saved).toHaveBeenCalledOnce());
  expect(integrationApi.releaseHrBonuses).toHaveBeenCalledWith('batch', 7);
  expect(disbursementCounts({ ...batch, paymentSummary: { settlements: 1, settled: 1, adjustments: 0, adjusted: 0, bonuses: 1, bonusesPaid: 0 } })).toEqual({ total: 2, registered: 1, remaining: 1, proofOnly: false });
});
