import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { beforeEach, expect, test, vi } from 'vitest';
import { get, post } from './api';
import { CancelledPaymentTrashAction, CancelledPaymentTrashPanel } from './CancelledPaymentTrash';

vi.mock('./api', () => ({ get: vi.fn(), post: vi.fn() }));
beforeEach(() => vi.resetAllMocks());

const archived = { id: 'receipt', version: 3, paymentNo: 'PY-TEST', deletedAt: '2026-12-01T08:00:00.000Z' };

test('shows restore but hides permanent deletion when no personal grant applies', async () => {
  vi.mocked(get).mockResolvedValue({ items: [{ ...archived, canPurge: false }], total: 1 });
  render(<CancelledPaymentTrashPanel revision={1} onChanged={vi.fn()} />);
  await screen.findByText(archived.paymentNo);
  expect(screen.getByRole('button', { name: /恢\s*复/ })).toBeEnabled();
  expect(screen.queryByRole('button', { name: '彻底删除' })).not.toBeInTheDocument();
});

test('a permanent deletion requires the exact number and reason and submits one receipt', async () => {
  vi.mocked(get).mockResolvedValue({ items: [{ ...archived, canPurge: true }], total: 1 });
  vi.mocked(post).mockResolvedValue({ saved: true });
  const onChanged = vi.fn();
  render(<CancelledPaymentTrashPanel revision={1} onChanged={onChanged} />);
  fireEvent.click(await screen.findByRole('button', { name: '彻底删除' }));
  const confirm = screen.getByRole('button', { name: '确认彻底删除' });
  expect(confirm).toBeDisabled();
  fireEvent.change(screen.getByRole('textbox', { name: '确认收款编号' }), { target: { value: 'WRONG' } });
  fireEvent.change(screen.getByRole('textbox', { name: '彻底删除原因' }), { target: { value: ' 重复录入 ' } });
  expect(confirm).toBeDisabled();
  fireEvent.change(screen.getByRole('textbox', { name: '确认收款编号' }), { target: { value: archived.paymentNo } });
  fireEvent.click(confirm);
  await waitFor(() => expect(onChanged).toHaveBeenCalledOnce());
  expect(post).toHaveBeenCalledExactlyOnceWith('/payments/receipt/cancelled-trash/purge', {
    version: 3, paymentNo: archived.paymentNo, reason: '重复录入',
  });
});

test('a lost response tells the operator to refresh and check the result', async () => {
  vi.mocked(post).mockRejectedValue(new Error('Network Error'));
  const onChanged = vi.fn();
  render(<CancelledPaymentTrashAction id="receipt" version={2} action="archive" onChanged={onChanged} />);
  fireEvent.click(screen.getByRole('button', { name: '移入回收站' }));
  fireEvent.click(screen.getByRole('button', { name: '确认移入回收站' }));
  await screen.findByText('未收到服务器响应，请刷新列表核对结果。');
  expect(onChanged).not.toHaveBeenCalled();
});
