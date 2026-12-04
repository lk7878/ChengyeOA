import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { MemoryRouter } from 'react-router';
import { beforeEach, afterEach, expect, test, vi } from 'vitest';
import CaseFinanceTasks from '../CaseFinanceTasks';
const mocks = vi.hoisted(() => ({ get: vi.fn(), post: vi.fn(), fetch: vi.fn(), permissions: [] as string[] }));
vi.mock('@/features/workspaces/api', () => ({ get: mocks.get, post: mocks.post, authenticatedFetch: mocks.fetch }));
vi.mock('@/stores/authStore', () => ({ useAuthStore: (select: (state: { hasPermission: (p: string) => boolean }) => unknown) => select({ hasPermission: p => mocks.permissions.includes(p) }) }));
const receipt = { id: 'p', paymentNo: 'PAY-TEST', amount: '100.00', payerName: '合成付款人', status: 'CONFIRMED', version: 2, invoiceStatus: 'ISSUED', invoiceNo: 'TEST-INVOICE', invoiceFiles: [{ id: 'invoice.pdf', name: '测试发票.pdf' }] };
const detail = { id: 'task', caseNo: 'CA-TEST', amount: '1000.00', contractId: null, contractNo: null, contractStatus: null, snapshot: { payerName: '合成付款人' }, receipts: [receipt] };
beforeEach(() => {
  vi.clearAllMocks(); mocks.permissions = ['payment.read'];
  mocks.get.mockImplementation(async (url: string) => url === '/case-finance/task' ? detail : { items: [{ ...detail, customerName: '合成客户' }], total: 1 });
  mocks.post.mockResolvedValue({ id: 'new-payment' });
});
afterEach(() => vi.restoreAllMocks());
async function open() {
  render(<MemoryRouter><CaseFinanceTasks /></MemoryRouter>);
  fireEvent.click(await screen.findByRole('button', { name: '办理收款与发票' }));
  await screen.findByText('PAY-TEST');
}
test('finance readers can download the invoice without mutation controls', async () => {
  await open();
  expect(screen.queryByRole('button', { name: '登记收款' })).not.toBeInTheDocument();
  expect(screen.queryByRole('button', { name: '确认到账' })).not.toBeInTheDocument();
  expect(screen.queryByRole('button', { name: '登记发票并上传' })).not.toBeInTheDocument();
  const blob = new Blob(['synthetic invoice'], { type: 'application/pdf' });
  mocks.fetch.mockResolvedValue({ ok: true, blob: async () => blob });
  const objectUrl = vi.spyOn(URL, 'createObjectURL').mockReturnValue('blob:test');
  vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(() => {});
  vi.spyOn(URL, 'revokeObjectURL').mockImplementation(() => {});
  fireEvent.click(screen.getByRole('button', { name: /下\s*载/ }));
  await waitFor(() => expect(mocks.fetch).toHaveBeenCalledWith('/api/v1/case-finance-payments/p/files/invoice.pdf'));
  await waitFor(() => expect(objectUrl).toHaveBeenCalledWith(blob));
});
test('the invoice name opens the shared preview using the same protected file endpoint', async () => {
  await open();
  mocks.fetch.mockResolvedValue(new Response('合成附件预览', { headers: { 'X-OA-Preview': 'text' } }));
  fireEvent.click(screen.getByRole('button', { name: '测试发票.pdf' }));
  expect(await screen.findByText('合成附件预览')).toBeInTheDocument();
  expect(mocks.fetch).toHaveBeenCalledWith('/api/v1/case-finance-payments/p/files/invoice.pdf?preview=1&presentation=sheet', expect.any(AbortSignal));
});
test('no-contract receipts submit the selected task with a stable idempotency key', async () => {
  mocks.permissions.push('payment.create');
  await open();
  fireEvent.click(screen.getByRole('button', { name: '登记收款' }));
  fireEvent.change(screen.getByRole('spinbutton', { name: '收款金额（元）' }), { target: { value: '25.50' } });
  fireEvent.click(screen.getByRole('button', { name: /OK/ }));
  await waitFor(() => expect(mocks.post).toHaveBeenCalledWith('/case-finance/task/payments', expect.objectContaining({ amount: '25.5', payerName: '合成付款人', idempotencyKey: expect.any(String) })));
});
test('revoked access clears the previously visible financial details on refresh', async () => {
  await open();
  mocks.get.mockRejectedValue(new Error('无权访问'));
  fireEvent.click(screen.getByRole('button', { name: /刷\s*新/ }));
  await waitFor(() => expect(screen.queryByText('PAY-TEST')).not.toBeInTheDocument());
  expect(screen.queryByRole('button', { name: '测试发票.pdf' })).not.toBeInTheDocument();
});
test('returning to the finance screen refreshes tasks and clears a recalled approval', async () => {
  await open();
  mocks.get.mockImplementation(async (url: string) => {
    if (url === '/case-finance/task') throw new Error('财务待办已撤销');
    return { items: [], total: 0 };
  });
  fireEvent.focus(window);
  await waitFor(() => expect(screen.queryByText('PAY-TEST')).not.toBeInTheDocument());
  expect(screen.queryByRole('button', { name: '办理收款与发票' })).not.toBeInTheDocument();
});

test('confirming that invoicing is unnecessary removes the row from pending and keeps it in completed', async () => {
  mocks.permissions.push('invoice.complete');
  let finished = false;
  const progress = {
    collectionTarget: '100.00', confirmed: '100.00', invoiceTarget: '100.00', issued: '0.00',
    pendingReceipt: false, needsCollection: false, pendingInvoice: false, missingInvoiceFiles: false, collectionReason: null,
  };
  mocks.get.mockImplementation(async (url: string) => {
    const record = { ...detail, customerName: '合成客户', progress: {
      ...progress, needsInvoice: !finished, completed: finished, invoiceReason: finished ? '测试无需开票' : null,
    } };
    if (url === '/case-finance/task') return record;
    return url.includes('view=completed') === finished ? { items: [record], total: 1 } : { items: [], total: 0 };
  });
  mocks.post.mockImplementationOnce(async () => { finished = true; return { saved: true }; });
  await open();
  expect(screen.getAllByText('待开票').length).toBeGreaterThan(0);
  fireEvent.click(screen.getByRole('button', { name: '确认无需开票' }));
  fireEvent.change(await screen.findByLabelText('办理说明'), { target: { value: '测试无需开票' } });
  fireEvent.click(screen.getByRole('button', { name: /OK/ }));
  await waitFor(() => expect(mocks.post).toHaveBeenCalledWith('/case-finance/task/requirement', {
    item: 'invoice', required: false, reason: '测试无需开票',
  }));
  await waitFor(() => expect(screen.queryByRole('button', { name: '办理收款与发票' })).not.toBeInTheDocument());
  fireEvent.click(screen.getByRole('button', { name: /关\s*闭/ }));
  fireEvent.click(screen.getByRole('tab', { name: '已办结' }));
  expect(await screen.findByRole('button', { name: '查看财务记录' })).toBeInTheDocument();
});
