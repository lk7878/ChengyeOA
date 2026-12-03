import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { MemoryRouter } from 'react-router';
import { expect, test, vi } from 'vitest';
import { post } from '@/features/workspaces/api';
import CasePerformancePage from '../CasePerformancePage';
import { SettlementSharing } from '../SettlementSharing';
import type { PayView } from '../case-pay-types';

const auth = vi.hoisted(() => ({
  authorization: { userId: 'account-a' },
  hasPermission: () => true,
}));
vi.mock('@/stores/authStore', () => ({
  useAuthStore: (select: (state: typeof auth) => unknown) => select(auth),
}));

const extraView = vi.hoisted(() => ({ data: {} as Partial<PayView>, sharing: {} as unknown }));
vi.mock('@/features/workspaces/api', () => ({
  get: async (path: string) => path.endsWith('/shares') ? extraView.sharing : ({
    person: { id: 'employee', name: '测试律师', employeeNo: '001' },
    canPersonal: true,
    leads: [],
    rows: [],
    teams: [],
    finance: [],
    policies: [],
    ...extraView.data,
  } satisfies Pick<PayView, 'person' | 'canPersonal' | 'leads' | 'rows' | 'teams' | 'finance' | 'policies'>),
  post: vi.fn(),
}));

const storageKey = 'chengye:table-widths:v1:case-performance:account-a:settlements';

test('案件结算保留横向空间，拖拽列宽按账号和表格恢复', async () => {
  const openPage = () => render(<MemoryRouter initialEntries={['/case-performance']}><CasePerformancePage /></MemoryRouter>);
  localStorage.removeItem(storageKey);
  const firstVisit = openPage();
  await screen.findByRole('button', { name: '新建结算' });

  expect(screen.getByRole('separator', { name: '团队 / 个人列宽' })).toHaveAttribute('aria-valuenow', '160');
  expect(screen.getByRole('separator', { name: '结算负责人列宽' })).toHaveAttribute('aria-valuenow', '128');
  expect(screen.getByRole('table').parentElement).toHaveStyle({ overflowX: 'auto' });

  const caseHandle = screen.getByRole('separator', { name: '案件 / 合同编号列宽' });
  fireEvent.pointerDown(caseHandle, { button: 0, pointerId: 1, clientX: 260 });
  fireEvent.pointerMove(caseHandle, { pointerId: 1, clientX: 318 });
  fireEvent.pointerUp(caseHandle, { pointerId: 1 });
  expect(caseHandle).toHaveAttribute('aria-valuenow', '318');
  expect(JSON.parse(localStorage.getItem(storageKey)!)).toEqual({ case: 318 });

  firstVisit.unmount();
  const sameAccount = openPage();
  await screen.findByRole('button', { name: '新建结算' });
  expect(screen.getByRole('separator', { name: '案件 / 合同编号列宽' })).toHaveAttribute('aria-valuenow', '318');
  fireEvent.click(screen.getByRole('tab', { name: '成员分配明细' }));
  expect(screen.getByRole('separator', { name: '案件列宽' })).toHaveAttribute('aria-valuenow', '260');
  sameAccount.unmount();

  auth.authorization.userId = 'account-b';
  try {
    openPage();
    await screen.findByRole('button', { name: '新建结算' });
    const secondHandle = screen.getByRole('separator', { name: '案件 / 合同编号列宽' });
    expect(secondHandle).toHaveAttribute('aria-valuenow', '260');
    fireEvent.pointerDown(secondHandle, { button: 0, pointerId: 2, clientX: 260 });
    fireEvent.pointerMove(secondHandle, { pointerId: 2, clientX: 0 });
    fireEvent.pointerUp(secondHandle, { pointerId: 2 });
    expect(secondHandle).toHaveAttribute('aria-valuenow', '152');
    expect(secondHandle).toHaveAttribute('aria-valuemin', '152');
    fireEvent.doubleClick(secondHandle);
    expect(secondHandle).toHaveAttribute('aria-valuenow', '260');
  } finally {
    auth.authorization.userId = 'account-a';
  }
});

test('仅有个人共享明细时进入成员分配页，展示本人比例、调整和分配金额', async () => {
  extraView.data = {
    sharedLines: [{
      settlementId: 'settlement', employeeId: 'employee', caseNo: 'TEST-001', teamId: null,
      name: '测试律师', employeeNo: '001', rate: '20', adjustment: '500.00', reason: '合成调整说明',
      amount: '3600.00', status: 'SUBMITTED',
    }, {
      settlementId: 'settlement-two', employeeId: 'employee', caseNo: 'TEST-002', teamId: null,
      name: '测试律师', employeeNo: '001', rate: '10', adjustment: '0.00', reason: '',
      amount: '150.00', status: 'CONFIRMED',
    }],
  };
  try {
    render(<MemoryRouter initialEntries={['/case-performance']}><CasePerformancePage /></MemoryRouter>);
    expect(await screen.findByText('3600.00')).toBeInTheDocument();
    expect(screen.getByText('TEST-001')).toBeInTheDocument();
    expect(screen.getByText('待财务核对')).toBeInTheDocument();
    const adjusted = within(screen.getByRole('row', { name: /TEST-001/ }));
    expect(adjusted.getByRole('cell', { name: /^20$/ })).toBeInTheDocument();
    expect(adjusted.getByRole('cell', { name: /^500\.00$/ })).toBeInTheDocument();
    expect(adjusted.getByRole('cell', { name: '合成调整说明' })).toBeInTheDocument();
    const unadjusted = within(screen.getByRole('row', { name: /TEST-002/ }));
    expect(unadjusted.getByRole('cell', { name: /^0\.00$/ })).toBeInTheDocument();
    expect(unadjusted.getByRole('cell', { name: '—' })).toBeInTheDocument();
    expect(screen.getByRole('tab', { name: '成员分配明细' })).toHaveAttribute('aria-selected', 'true');
    expect(screen.queryByRole('columnheader', { name: '可分配总额（元）' })).not.toBeInTheDocument();
  } finally {
    extraView.data = {};
  }
});

test('共享设置按名单逐人撤销并重新读取授权', async () => {
  extraView.sharing = { version: 7, canShareEdits: false, shares: [
    { userId: 'member-a', name: '甲', username: 'reader-a', status: 'ACTIVE', canEdit: false, expiresAt: '2099-01-01' },
    { userId: 'member-b', name: '乙', username: 'reader-b', status: 'EXPIRED', canEdit: false, expiresAt: '2001-01-01' },
  ] };
  const changed = vi.fn();
  vi.mocked(post).mockImplementationOnce(async () => {
    extraView.sharing = { version: 8, canShareEdits: false, shares: [
      { userId: 'member-b', name: '乙', username: 'reader-b', status: 'EXPIRED', canEdit: false, expiresAt: '2001-01-01' },
    ] };
    return null as never;
  });
  render(<SettlementSharing settlementId="settlement" caseNo="TEST-001" close={vi.fn()} changed={changed} />);
  const revoke = await screen.findByRole('button', { name: '撤销 甲（reader-a） 的共享' });
  expect(screen.getByText('已到期')).toBeInTheDocument();
  fireEvent.click(revoke);
  fireEvent.click(await screen.findByRole('button', { name: '撤销共享' }));
  await waitFor(() => expect(post).toHaveBeenCalledWith('/case-performance/settlement/action', {
    action: 'unshare', userId: 'member-a', version: 7,
  }));
  await waitFor(() => expect(screen.queryByText('甲（reader-a）')).not.toBeInTheDocument());
  expect(screen.getByText('乙（reader-b）')).toBeInTheDocument();
  expect(changed).toHaveBeenCalledOnce();
});

test('超级管理员可以从未配置结算规则的律所范围打开基础授权', async () => {
  extraView.data = {
    admin: true, directory: [], accounts: [],
    firmAuthorization: {
      status: { scopeId: 'personal', message: '律所基础授权缺少启用的财务账号及启用的工资审批主任。' },
      config: { scopeId: 'personal', routingVersion: 0, financeIds: [], directorId: null },
    },
  };
  try {
    render(<MemoryRouter initialEntries={['/case-performance']}><CasePerformancePage /></MemoryRouter>);
    fireEvent.click(await screen.findByRole('button', { name: '规则与授权' }));
    expect(await screen.findByText('律所基础授权缺少启用的财务账号及启用的工资审批主任。')).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: '配置律所财务与审批授权' }));
    const modal = within(await screen.findByRole('dialog'));
    expect(modal.getByText('财务与审批授权', { exact: true })).toBeInTheDocument();
    expect(modal.getByText('律所基础授权', { exact: true })).toBeInTheDocument();
    expect(modal.getByLabelText('既定工资审批主任')).toBeInTheDocument();
    expect(modal.getByRole('button', { name: '保存财务与审批授权' })).toBeInTheDocument();
  } finally {
    extraView.data = {};
  }
});
