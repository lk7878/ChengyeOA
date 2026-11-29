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
  const checkbox = await screen.findByRole('checkbox', { name: '无需合同' });
  expect(screen.getByRole('button', { name: /确认提交案件管理员/ })).toBeDisabled();
  fireEvent.click(checkbox);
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
  mocks.get.mockResolvedValue({ caseNo: 'TEST-CASE', title: '合成案件', version: 3, canSubmit: true,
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
