import { MemoryRouter } from 'react-router';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, expect, test, vi } from 'vitest';
import { BranchPage, BranchReport } from './Branches';
import { canOpen, findEntry } from '@/features/navigation/catalog';
import { normalizeAuthorizationSummary } from '@/features/authorization/api';
import request from '@/api/request';
vi.mock('@/api/request', () => ({ default: { get: vi.fn(), post: vi.fn() } }));
afterEach(() => {
  cleanup();
  vi.resetAllMocks();
});
test('管理入口仅限超级管理员，分所月报只对已授权财务和管理员开放', () => {
  const raw = {
    userId: 'u',
    employeeId: 'e',
    isSystemAdmin: false,
    isSystemSuperAdmin: false,
    permissionCodes: ['organization.read', 'cost.read'] as ('organization.read' | 'cost.read')[],
    menuCodes: [],
    grants: [],
    fieldCapabilities: [],
    evaluatedAt: new Date().toISOString(),
  };
  const user = normalizeAuthorizationSummary(raw);
  expect(canOpen(findEntry('/org/branches')!, user)).toBe(false);
  expect(canOpen(findEntry('/analytics/branches')!, user)).toBe(false);
  const finance = normalizeAuthorizationSummary({
    ...raw,
    grants: [{ sourceRoleId: 'branch:a:finance', validUntil: null }],
  });
  expect(canOpen(findEntry('/analytics/branches')!, finance)).toBe(true);
  expect(canOpen(findEntry('/org/branches')!, { ...user, isSystemSuperAdmin: true })).toBe(true);
});
test('选中已建分所后先预览，已有独立配置不会被覆盖', async () => {
  vi.mocked(request.get)
    .mockResolvedValueOnce({
      data: { branches: [{ id: 'a', name: '虚拟甲所' }], posts: [], modules: ['库存'], latest: 2 },
    })
    .mockResolvedValueOnce({
      data: {
        id: 'a',
        template: 0,
        revision: 0,
        blocked: true,
        departments: [],
        settings: {},
        people: [],
        warnings: ['独立工作区'],
        pending: [{ version: 2, title: '办公用品库存' }],
      },
    });
  render(
    <MemoryRouter>
      <BranchPage />
    </MemoryRouter>,
  );
  fireEvent.mouseDown(screen.getByRole('combobox'));
  fireEvent.click(await screen.findByText('虚拟甲所 · 未初始化'));
  await screen.findByText('独立工作区');
  expect(screen.getByRole('button', { name: /应用模板/ })).toBeDisabled();
  expect(request.post).not.toHaveBeenCalled();
});
test('本所财务核对月报、预算提醒和确认入账，刷新后不再显示入账按钮', async () => {
  const row = {
    id: 'a',
    name: '虚拟甲所',
    staff: 5,
    cases: 1,
    paid: 100,
    cost: 12,
    ai: {
      amount: '11.00',
      calls: 2,
      tasks: 1,
      warning: true,
      people: [],
      pending: 0,
      canBook: true,
      digest: 'signed',
    },
  };
  vi.mocked(request.get)
    .mockResolvedValueOnce({ data: [row] })
    .mockResolvedValueOnce({ data: [{ ...row, ai: { ...row.ai, costId: 'posted', canBook: false } }] });
  vi.mocked(request.post).mockResolvedValue({ data: { costId: 'posted' } });
  render(
    <MemoryRouter>
      <BranchReport />
    </MemoryRouter>,
  );
  await screen.findByText('虚拟甲所');
  expect(screen.getByText('已达预算 80%')).toBeInTheDocument();
  fireEvent.click(screen.getByText('核对入账'));
  fireEvent.click(await screen.findByRole('button', { name: /OK|确\s*定/ }));
  await waitFor(() =>
    expect(request.post).toHaveBeenCalledWith(
      '/v1/branches/a/book',
      expect.objectContaining({ digest: 'signed', confirmed: true }),
    ),
  );
  await screen.findByText('已入账');
  expect(screen.queryByText('核对入账')).toBeNull();
});
