import { afterEach, beforeEach, expect, test, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import RegistrationRecallAction from './RegistrationRecallAction';
import { post } from './api';
vi.mock('./api', () => ({ post: vi.fn(), errorMessage: (e: Error) => e.message }));
const info = { tableId: 'table', caseId: 'case', registrationId: 'registration', version: 4, blockedReason: null };
beforeEach(() => { vi.resetAllMocks(); vi.mocked(post).mockResolvedValue({ saved: true }); });
afterEach(cleanup);
test('requires a reason and an explicit confirmation before revoking the completed approval', async () => {
  const changed = vi.fn();
  render(<RegistrationRecallAction info={info} onChanged={changed} />);
  fireEvent.click(screen.getByRole('button', { name: '撤销通过并退回修改' }));
  expect(post).not.toHaveBeenCalled();
  expect(screen.getByRole('button', { name: '确认撤销并退回' })).toBeDisabled();
  fireEvent.change(screen.getByRole('textbox', { name: '撤销审批原因' }), { target: { value: '补充后重新审核' } });
  fireEvent.click(screen.getByRole('button', { name: '确认撤销并退回' }));
  await waitFor(() => expect(post).toHaveBeenCalledWith('/tables/table/records/case/case-registration/recall', { registrationId: 'registration', version: 4, reason: '补充后重新审核' }));
  expect(changed).toHaveBeenCalledOnce();
});
test('shows the downstream financial block and disables the confirmation', () => {
  render(<RegistrationRecallAction info={{ ...info, blockedReason: '已有确认到账记录' }} onChanged={vi.fn()} />);
  fireEvent.click(screen.getByRole('button', { name: '撤销通过并退回修改' }));
  expect(screen.getByText('已有确认到账记录')).toBeTruthy();
  expect(screen.getByRole('button', { name: '确认撤销并退回' })).toBeDisabled();
});
test('missing capability offers no recall action', () => {
  render(<RegistrationRecallAction info={null} onChanged={vi.fn()} />);
  expect(screen.queryByRole('button')).toBeNull();
});
test('stale approval preserves the reason and displays the server rejection', async () => {
  vi.mocked(post).mockRejectedValue(Error('审批状态已变化，请刷新后操作'));
  render(<RegistrationRecallAction info={info} onChanged={vi.fn()} />);
  fireEvent.click(screen.getByRole('button', { name: '撤销通过并退回修改' }));
  fireEvent.change(screen.getByRole('textbox'), { target: { value: '保留退回原因' } });
  fireEvent.click(screen.getByRole('button', { name: '确认撤销并退回' }));
  expect(await screen.findByText('审批状态已变化，请刷新后操作')).toBeTruthy();
  expect(screen.getByRole('textbox')).toHaveValue('保留退回原因');
});
