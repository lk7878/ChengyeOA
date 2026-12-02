import type { ReactNode } from 'react';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { beforeEach, expect, test, vi } from 'vitest';
import { SettlementEditor } from '../SettlementEditor';
import { SettlementPolicy } from '../SettlementPolicy';
import type { PayView, Policy } from '../case-pay-types';

const api = vi.hoisted(() => ({ get: vi.fn(), post: vi.fn() }));
vi.mock('@/features/workspaces/api', () => api);
// Render the form directly. Modal drag and transition behavior is tested by its own component.
vi.mock('@/components/DraggableModal', () => ({default: ({children}: {children: ReactNode}) => <div>{children}</div>}));

const person = { id: 'lawyer', employeeNo: '001', name: '个人律师' };
const policy: Policy = {
  scopeId: 'personal',
  teamId: null,
  employeeId: null,
  version: 1,
  basis: 'amount',
  fields: [],
  teamInputFields: [],
  formula: '基数',
  memberRules: [],
  financeIds: [],
  directorId: 'director',
};
const view: PayView = {
  rows: [],
  teams: [],
  leads: [],
  editable: [],
  person,
  policies: [policy],
  members: [],
  costs: [],
  directory: [person, { id: 'helper', employeeNo: '002', name: '协办成员' }],
  finance: [],
  admin: false,
  accounts: [],
  drafts: [],
  batches: [],
};
beforeEach(() => {
  vi.clearAllMocks();
  api.get.mockResolvedValue([]);
});
test.each([true, false])('搜索按当前办案方式请求案件并支持多行分配 team=%s', async (team) => {
  const scope = team
    ? {
        ...view,
        leads: ['t'],
        teams: [{ id: 't', name: '测试团队' }],
        policies: [{ ...policy, scopeId: 't', teamId: 't' }],
      }
    : view;
  render(
    <SettlementEditor
      view={scope}
      period="2026-11"
      saved={vi.fn()}
      close={vi.fn()}
      refresh={vi.fn()}
      openExisting={vi.fn()}
    />,
  );
  await waitFor(() => expect(screen.getByText(team ? '团队办案' : '个人办案')).toBeVisible());
  fireEvent.click(screen.getByRole('button', { name: /查\s*找/ }));
  await waitFor(() =>
    expect(api.get).toHaveBeenCalledWith('/case-performance/sources?q=' + (team ? '&teamId=t' : '')),
  );
  fireEvent.click(screen.getByRole('button', { name: '添加成员分配' }));
  fireEvent.click(screen.getByRole('button', { name: '添加成员分配' }));
  expect(screen.getAllByRole('combobox', { name: '分配成员' })).toHaveLength(2);
});
test('主办律师可维护个人默认规则，财务与审批授权为独立入口', async () => {
  render(<SettlementPolicy view={{ ...view, canPersonal: true }} close={vi.fn()} saved={vi.fn()} />);
  await waitFor(() => expect(screen.getByText('个人默认 · 个人律师')).toBeVisible());
  expect(screen.getByText('保存默认比例')).toBeVisible();
  expect(screen.queryByText('律所可分配参考比例（%）')).not.toBeInTheDocument();
  expect(screen.queryByText('既定工资审批主任')).not.toBeInTheDocument();
});

test('choosing a case defaults the settlement basis to its net receipts', async () => {
  api.get.mockResolvedValue([{ id: 'case-net', caseNo: '合成案件', title: '退费后结算', amount: '45000.00',
    received: '25000.00', grossReceived: '45000.00', refunded: '20000.00' }]);
  api.post.mockResolvedValue({ pool: '12500.00', allocatedAmount: '0.00', remainingAmount: '12500.00', lines: [] });
  render(<SettlementEditor view={view} period="2026-11" saved={vi.fn()} close={vi.fn()}
    refresh={vi.fn()} openExisting={vi.fn()} />);
  fireEvent.click(screen.getByRole('button', { name: /查\s*找/ }));
  fireEvent.mouseDown(screen.getByRole('combobox', { name: '选择案件' }));
  fireEvent.click(await screen.findByText('合成案件 · 退费后结算'));
  expect(screen.getByRole('textbox', { name: '本期基数' })).toHaveValue('25000.00');
  expect(screen.getByRole('textbox', { name: '本期基数' })).toHaveAttribute('readonly');
  fireEvent.change(screen.getByRole('textbox', { name: '本案可分配比例' }), { target: { value: '50' } });
  expect(await screen.findByText('剩余可分配 12500.00 元')).toBeVisible();
  expect(api.post).toHaveBeenCalledWith('/case-performance/preview', expect.objectContaining({
    basisAmount: '25000.00', caseDistributionRate: '50',
  }));
  api.post.mockResolvedValue({ pool: '12500.00', allocatedAmount: '5000.00', remainingAmount: '7500.00',
    lines: [{ employeeId: 'helper', amount: '5000.00' }] });
  fireEvent.click(screen.getByRole('button', { name: '添加成员分配' }));
  fireEvent.mouseDown(screen.getByRole('combobox', { name: '分配成员' }));
  fireEvent.click(await screen.findByText('协办成员 · 002'));
  expect(screen.getByRole('textbox', { name: 'rate' })).toHaveValue('');
  fireEvent.change(screen.getByRole('textbox', { name: 'rate' }), { target: { value: '40' } });
  expect(await screen.findByText('剩余可分配 7500.00 元')).toBeVisible();
});
