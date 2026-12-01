import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { expect, test, vi } from 'vitest';
import { paymentApi } from '@/api/payment';
import PendingPaymentCancelAction from './PendingPaymentCancelAction';

vi.mock('@/api/payment', () => ({ paymentApi: { cancel: vi.fn() } }));

test('requires a reason and submits the receipt version shown when the dialog opened', async () => {
  const onCancelled = vi.fn();
  const { rerender } = render(<PendingPaymentCancelAction id="receipt" version={3} onCancelled={onCancelled} />);
  fireEvent.click(screen.getByRole('button', { name: '取消待确认收款' }));
  const confirm = screen.getByRole('button', { name: '确认取消收款' });
  expect(confirm).toBeDisabled();
  rerender(<PendingPaymentCancelAction id="receipt" version={4} onCancelled={onCancelled} />);
  fireEvent.change(screen.getByRole('textbox', { name: '取消原因' }), { target: { value: ' 重复登记 ' } });
  fireEvent.click(confirm);
  await waitFor(() => expect(onCancelled).toHaveBeenCalledOnce());
  expect(paymentApi.cancel).toHaveBeenCalledExactlyOnceWith('receipt', { version: 3, reason: '重复登记' });
});
