import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { MemoryRouter } from 'react-router';
import { beforeEach, expect, test, vi } from 'vitest';
import CaseRegistration from '../CaseRegistration';
const mocks = vi.hoisted(() => ({ get: vi.fn(), post: vi.fn() }));
vi.mock('../api', () => ({ get: mocks.get, post: mocks.post }));
beforeEach(() => {
  vi.clearAllMocks();
  mocks.get.mockResolvedValue({ caseNo: 'TEST-CASE', title: '合成案件', version: 3, canSubmit: true,
    needsNumber: true, numberingOptions: [{ value: 'MS', label: '民事' }], sealReviewers: [],
    reviewers: [{ id: 'reviewer', label: '案件管理员甲' }], history: [] });
  mocks.post.mockResolvedValue({ workflowInstanceId: 'approval' });
});
test('no-contract registration can submit without a seal administrator and sends no numbering fields', async () => {
  const changed = vi.fn();
  render(<MemoryRouter><CaseRegistration tableId="table" caseId="case" onChanged={changed} /></MemoryRouter>);
  fireEvent.click(screen.getByRole('button', { name: '登记审批' }));
  const select = await screen.findByRole('combobox', { name: '是否需要签署合同' });
  expect(screen.getByRole('button', { name: /确认提交案件管理员/ })).toBeDisabled();
  fireEvent.mouseDown(select);
  fireEvent.click(await screen.findByText('无需签署',{selector:'.ant-select-item-option-content'}));
  await waitFor(() => expect(screen.getByRole('button', { name: /确认提交案件管理员/ })).toBeEnabled());
  expect(screen.queryByRole('combobox', { name: '印章管理员' })).not.toBeInTheDocument();
  expect(screen.queryByRole('combobox', { name: '合同编号类别' })).not.toBeInTheDocument();
  fireEvent.click(screen.getByRole('button', { name: /确认提交案件管理员/ }));
  await waitFor(() => expect(mocks.post).toHaveBeenCalledWith('/tables/table/records/case/case-registration', {
    version: 3, reviewerId: 'reviewer', contractRequired: false,
  }));
  expect(changed).toHaveBeenCalledOnce();
});
test('linked contract registration cannot bypass contract processing', async () => {
  mocks.get.mockResolvedValue({ caseNo: 'TEST-CASE', title: '合成案件', version: 3, canSubmit: true, contractAmount: '3000.00',
    needsNumber: false, numberingOptions: [], sealReviewers: [{ id: 'sealer', label: '印章管理员甲' }],
    reviewers: [{ id: 'reviewer', label: '案件管理员甲' }], history: [] });
  render(<MemoryRouter><CaseRegistration tableId="table" caseId="case" onChanged={() => {}} /></MemoryRouter>);
  fireEvent.click(screen.getByRole('button', { name: '登记审批' }));
  await screen.findByText('TEST-CASE · 合成案件');
  expect(screen.queryByRole('checkbox', { name: '无需合同' })).not.toBeInTheDocument();
  await waitFor(() => expect(screen.getByRole('button', { name: /确认提交案件管理员/ })).toBeEnabled());
  fireEvent.click(screen.getByRole('button', { name: /确认提交案件管理员/ }));
  await waitFor(() => expect(mocks.post).toHaveBeenCalledWith('/tables/table/records/case/case-registration', {
    version: 3, reviewerId: 'reviewer', contractRequired: true, sealReviewerId: 'sealer',
  }));
});

test('original reviewer recalls without selecting another reviewer and sees completion instead of a resubmission form', async () => {
  const base = { caseNo: 'TEST-CASE', title: '合成案件', version: 3, needsNumber: false,
    numberingOptions: [], sealReviewers: [], reviewers: [],
    history: [{ id: 'registration', status: 'APPROVED', createdAt: '2026-12-01T00:00:00Z', workflowInstanceId: 'approval' }] };
  mocks.get.mockResolvedValueOnce({ ...base, canSubmit: false,
    recall: { tableId: 'table', caseId: 'case', registrationId: 'registration', version: 4, blockedReason: null } });
  mocks.get.mockResolvedValue({ ...base, canSubmit: true, recall: null,
    history: [{ ...base.history[0], status: 'REVOKED' }] });
  render(<MemoryRouter><CaseRegistration tableId="table" caseId="case" onChanged={() => {}} /></MemoryRouter>);
  fireEvent.click(screen.getByRole('button', { name: '登记审批' }));
  fireEvent.click(await screen.findByRole('button', { name: '撤销通过并退回修改' }));
  expect(screen.queryByRole('combobox', { name: '案件管理员' })).not.toBeInTheDocument();
  expect(screen.queryByRole('button', { name: /确认提交案件管理员/ })).not.toBeInTheDocument();
  fireEvent.change(screen.getByRole('textbox', { name: '撤销审批原因' }), { target: { value: '登记材料需要更正' } });
  fireEvent.click(screen.getByRole('button', { name: '确认撤销并退回' }));
  await screen.findByText('登记审批已撤销，案件已退回修改');
  expect(mocks.post).toHaveBeenCalledExactlyOnceWith('/tables/table/records/case/case-registration/recall', {
    registrationId: 'registration', version: 4, reason: '登记材料需要更正',
  });
  expect(screen.queryByRole('combobox', { name: '案件管理员' })).not.toBeInTheDocument();
  expect(screen.queryByText(/暂无其他可用案件管理员/)).not.toBeInTheDocument();
  fireEvent.click(screen.getByRole('button', { name: '重新提交登记' }));
  expect(screen.getByRole('combobox', { name: '案件管理员' })).toBeInTheDocument();
  expect(screen.getByRole('button', { name: /确认提交案件管理员/ })).toBeDisabled();
  expect(screen.getByText(/重新提交不能由提交人本人审核，可由原提交人重新提交/)).toBeInTheDocument();
});
