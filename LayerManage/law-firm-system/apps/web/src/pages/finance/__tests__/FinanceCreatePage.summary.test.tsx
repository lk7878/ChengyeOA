import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { MemoryRouter } from 'react-router';
import { beforeEach, expect, test, vi } from 'vitest';
import FinanceCreatePage from '../FinanceCreatePage';
const mocks = vi.hoisted(() => ({ get: vi.fn(), detail: vi.fn(), plans: vi.fn(), create: vi.fn(), reviewers: vi.fn(), permissions: [] as string[] }));
vi.mock('@/features/workspaces/api', () => ({ get: mocks.get }));
vi.mock('@/api/contract', () => ({ contractApi: { detail: mocks.detail, plans: mocks.plans } }));
vi.mock('@/api/invoice', () => ({ invoiceApi: { create: mocks.create, reviewers: mocks.reviewers } }));
vi.mock('@/stores/authStore', () => ({ useAuthStore: (select: (s: { hasPermission: (p: string) => boolean }) => unknown) => select({ hasPermission: p => mocks.permissions.includes(p) }) }));
const choice = { id: 'contract-one', label: 'TEST-001｜合成客户｜CA-001', contractNo: 'TEST-001', customerName: '合成客户', caseId: 'case-one', caseNo: 'CA-001', amount: '1000.00', receivedAmount: '100.00', outstandingAmount: '900.00', status: 'EFFECTIVE', organizationName: '总所' };
beforeEach(() => {
  vi.clearAllMocks(); mocks.permissions = ['payment.create', 'payment.read', 'invoice.create'];
  mocks.get.mockImplementation(async (url: string) => {
    if (url.startsWith('/finance-cases?')) return { total: 1, list: [{ id: 'case-one', caseId: 'case-one', caseNo: 'CA-001', contractId: 'contract-one', label: 'CA-001｜合成客户' }] };
    if (!(url.startsWith('/finance-contracts?') || url.startsWith('/finance-cases?'))) throw new Error('Unexpected endpoint: ' + url);
    return { total: 1, list: [choice] };
  });
  mocks.plans.mockResolvedValue({ data: [] });
  mocks.create.mockResolvedValue({ data: { id: 'invoice-new' } });
  mocks.reviewers.mockResolvedValue({ data: [{ id: 'reviewer-one', label: '合成合伙人（testpartner）' }] });
});
async function selectReviewer() {
  const field = screen.getByRole('combobox', { name: '开票审核人' });
  await waitFor(() => expect(field).not.toBeDisabled());
  fireEvent.mouseDown(field);
  fireEvent.click(await screen.findByText('合成合伙人（testpartner）', { selector: '.ant-select-item-option-content' }));
}
for (const kind of ['payment', 'invoice'] as const) test(`${kind} loads scoped summary without contract.read or workspace membership`, async () => {
  render(<MemoryRouter initialEntries={['/?contract=contract-one&caseNo=CA-001&workspace=not-a-member']}><FinanceCreatePage kind={kind} /></MemoryRouter>);
  await screen.findByText('合成客户');
  expect(screen.queryByText(/此操作需要关联合同读取权限/)).not.toBeInTheDocument();
  expect(screen.queryByLabelText('财务工作区')).not.toBeInTheDocument();
  expect(screen.getByRole('combobox', { name: '关联合同' })).not.toBeDisabled();
  expect(screen.getByRole('combobox', { name: '关联案件' }).closest('.ant-select')).toHaveTextContent('CA-001');
  expect(mocks.detail).not.toHaveBeenCalled();
  expect(mocks.get.mock.calls.every(([url]) => (url.startsWith('/finance-contracts?') || url.startsWith('/finance-cases?')))).toBe(true);
  if (kind === 'invoice') {
    fireEvent.change(screen.getByRole('spinbutton', { name: '单据金额' }), { target: { value: '25.50' } });
    fireEvent.click(screen.getByRole('button', { name: '提交审核' }));
    await screen.findByText('请选择开票审核人');
    expect(mocks.create).not.toHaveBeenCalled();
    await selectReviewer();
    fireEvent.click(screen.getByRole('button', { name: '提交审核' }));
    await waitFor(() => expect(mocks.create).toHaveBeenCalledWith(expect.objectContaining({ contractId: 'contract-one', caseId: 'case-one', amount: '25.5', reviewerId: 'reviewer-one', idempotencyKey: expect.any(String) })));
  }
});
test('finance read-only cannot create or load create choices', () => {
  mocks.permissions = ['payment.read'];
  render(<MemoryRouter><FinanceCreatePage kind="payment" /></MemoryRouter>);
  expect(screen.getByRole('button', { name: '保存单据' })).toBeDisabled();
  expect(screen.getByRole('combobox', { name: '关联合同' })).toBeDisabled();
  expect(mocks.get).not.toHaveBeenCalled();
});
test('a saved link outside the current finance scope clears its selection', async () => {
  mocks.get.mockResolvedValue({ total: 0, list: [] });
  render(<MemoryRouter initialEntries={['/?contract=out-of-scope']}><FinanceCreatePage kind="invoice" /></MemoryRouter>);
  await screen.findByText('该合同不存在或不在你的财务授权范围内，请联系管理员核对组织范围。');
  expect(screen.queryByText('合成客户')).not.toBeInTheDocument();
  fireEvent.click(screen.getByRole('button', { name: '提交审核' }));
  await screen.findByText('关联合同为必填项');
  expect(mocks.create).not.toHaveBeenCalled();
});

test('in-scope business state failure is distinct from permission failure', async () => {
  mocks.get.mockResolvedValue({ total: 0, list: [], unavailableReason: 'BUSINESS_STATE' });
  render(<MemoryRouter initialEntries={['/?contract=draft']}><FinanceCreatePage kind="payment" /></MemoryRouter>);
  await screen.findByText(/合同业务状态暂不支持办理/);
  expect(mocks.create).not.toHaveBeenCalled();
});
for (const kind of ['payment', 'invoice'] as const) test(`${kind} can select an approved case awaiting signature`, async () => {
  mocks.get.mockResolvedValue({ total: 1, list: [{ ...choice, status: 'PENDING_SIGN' }] });
  render(<MemoryRouter initialEntries={['/?contract=contract-one']}><FinanceCreatePage kind={kind} /></MemoryRouter>);
  await screen.findByText('合成客户');
  expect(screen.getByRole('button', { name: kind === 'invoice' ? '提交审核' : '保存单据' })).not.toBeDisabled();
  expect(screen.getByText('待签署（案件登记已审批）')).toBeInTheDocument();
  expect(screen.queryByText('已生效')).not.toBeInTheDocument();
});

test('case UUID resolves a finance summary and is submitted instead of a mutable number', async () => {
  render(<MemoryRouter initialEntries={['/?case=case-one']}><FinanceCreatePage kind="invoice" /></MemoryRouter>);
  await screen.findByText('合成客户');
  fireEvent.change(screen.getByRole('spinbutton', { name: '单据金额' }), { target: { value: '20' } });
  await selectReviewer();
  fireEvent.click(screen.getByRole('button', { name: '提交审核' }));
  await waitFor(() => expect(mocks.create).toHaveBeenCalledWith(expect.objectContaining({ caseId: 'case-one', contractId: 'contract-one' })));
  expect(mocks.create.mock.calls[0][0]).not.toHaveProperty('caseNo');
  expect(mocks.detail).not.toHaveBeenCalled();
});
test('no-contract case links to its stable financial task and prevents a contract invoice submission', async () => {
  mocks.get.mockResolvedValue({ total: 1, list: [{ id: 'case-one', caseId: 'case-one', contractId: null, financeTaskId: 'task-one', label: '无需合同案件' }] });
  render(<MemoryRouter initialEntries={['/?case=case-one']}><FinanceCreatePage kind="invoice" /></MemoryRouter>);
  const link = await screen.findByRole('link', { name: '办理该案件收款与发票' });
  expect(link).toHaveAttribute('href', '/payments?caseFinance=1&task=task-one');
  expect(screen.getByRole('button', { name: '提交审核' })).toBeDisabled();
});

test('pending receipt is separate from confirmed cash and a legacy amount mismatch is explained', async () => {
  mocks.get.mockResolvedValue({ total: 1, list: [{ ...choice, amount: '0.00', receivedAmount: '0.00', outstandingAmount: '0.00', pendingAmount: '45000.00', registeredAmount: '45000.00', amountMismatch: true }] });
  render(<MemoryRouter initialEntries={['/?contract=contract-one']}><FinanceCreatePage kind="invoice" /></MemoryRouter>);
  await screen.findByText(/合同金额 0.00 元与案件登记收费 45000.00 元不一致/);
  expect(screen.getByText('待确认收款')).toBeInTheDocument();
  expect(screen.getByText('45000.00 元（未计入已确认到账）')).toBeInTheDocument();
  expect(screen.getByText('已确认到账')).toBeInTheDocument();
  expect(screen.getByText('合同待收（未扣待确认）')).toBeInTheDocument();
  expect(screen.getByText('案件登记收费')).toBeInTheDocument();
  expect(screen.getByRole('button', { name: '提交审核' })).toBeDisabled();
  expect(mocks.create).not.toHaveBeenCalled();
});

test('asks the user to review a changed case link before posting a finance record', async () => {
  render(<MemoryRouter initialEntries={['/?contract=contract-one']}><FinanceCreatePage kind="invoice" /></MemoryRouter>);
  await screen.findByText('合成客户');
  mocks.get.mockImplementation(async (url: string) => url.startsWith('/finance-contracts?')
    ? { total: 1, list: [{ ...choice, caseId: 'case-two', caseNo: 'CA-002' }] }
    : { total: 0, list: [] });
  fireEvent.change(screen.getByRole('spinbutton', { name: '单据金额' }), { target: { value: '20' } });
  await selectReviewer();
  fireEvent.click(screen.getByRole('button', { name: '提交审核' }));
  await screen.findByText('关联合同的案件已变化，请核对后重新提交。');
  expect(mocks.create).not.toHaveBeenCalled();
  await waitFor(() => expect(screen.getByRole('combobox', { name: '关联案件' }).closest('.ant-select')).toHaveTextContent('CA-002'));
});
