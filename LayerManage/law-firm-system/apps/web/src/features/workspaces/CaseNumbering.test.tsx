import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, expect, test, vi } from 'vitest';
import { CaseNumbering } from './CaseNumbering';
import { get, post } from './api';
vi.mock('./api', () => ({ get: vi.fn(), post: vi.fn(), errorMessage: (e: Error) => e.message }));
afterEach(() => { cleanup(); vi.resetAllMocks(); });
const data = { rules: [{ version: 4, prefix: 'CY', digits: 6, effectiveAt: '2026-01-01T00:00:00Z', branches: [{ organizationId: 'hq', code: 'CQHQ' }] }], organizations: [{ id: 'hq', name: '重庆总所', type: 'BRANCH' }], counters: [{ organizationId: 'hq', year: 2026, lastSerial: 27 }], year: 2026 };
test('previews branch numbering and saves a versioned rule without any historical migration action', async () => {
  vi.mocked(get).mockResolvedValue(data); vi.mocked(post).mockResolvedValue({ version: 5 });
  const onClose = vi.fn(); render(<CaseNumbering onClose={onClose} />);
  await screen.findByText(/当前最新规则版本：4/);
  expect(screen.getByText(/历史编号和合同编号保留/)).toBeInTheDocument();
  expect(screen.getByText(/重庆总所：CY-CQHQ-/)).toBeInTheDocument();
  fireEvent.click(screen.getByRole('button', { name: '保存规则' }));
  await waitFor(() => expect(post).toHaveBeenCalledWith('/case-numbering', expect.objectContaining({ version: 4, prefix: 'CY', digits: 6, branches: [{ organizationId: 'hq', code: 'CQHQ' }] })));
  expect(onClose).toHaveBeenCalledTimes(1);
});
test('stale rule errors retain the edited configuration', async () => {
  vi.mocked(get).mockResolvedValue(data); vi.mocked(post).mockRejectedValue(new Error('规则已更新，请刷新后重试'));
  const onClose = vi.fn(); render(<CaseNumbering onClose={onClose} />);
  await screen.findByText(/当前最新规则版本：4/);
  fireEvent.click(screen.getByRole('button', { name: '保存规则' }));
  await screen.findByText('规则已更新，请刷新后重试'); expect(onClose).not.toHaveBeenCalled();
  expect(screen.getByDisplayValue('CQHQ')).toBeInTheDocument();
});
