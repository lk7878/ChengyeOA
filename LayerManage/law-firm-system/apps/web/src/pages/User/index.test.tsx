import {MemoryRouter} from 'react-router';
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { beforeEach, expect, test, vi } from 'vitest';
import { ConfigProvider, message } from 'antd';
import { userApi, roleApi } from '@/api/user';
import { useAuthStore } from '@/stores/authStore';
import UserPage from './index';

vi.mock('@/api/user', () => ({ userApi: { list: vi.fn(), update: vi.fn(), delete: vi.fn() }, roleApi: { list: vi.fn() } }));

beforeEach(() => vi.clearAllMocks());

test('a branch super administrator can be deleted after confirmation while admin remains protected', async () => {
  useAuthStore.setState({ authorization: { userId: 'root', employeeId: null, isSystemSuperAdmin: true, isSystemAdmin: false, permissions: ['user.status.manage'], menus: [], fieldCapabilities: {}, validUntil: null, evaluatedAt: new Date().toISOString() } });
  vi.mocked(roleApi.list).mockResolvedValue({ code: 200, message: 'success', data: { list: [], pagination: { page: 1, pageSize: 100, total: 0, totalPages: 0 } } });
  vi.mocked(userApi.list).mockResolvedValue({ code: 200, message: 'success', data: { list: [
    { id: 'disabled', username: 'branch-admin', status: 'DISABLED', createdAt: '2026-09-01', userRoles: [{ id: 'grant', userId: 'disabled', roleId: 'super', role: { id: 'super', name: '超级管理员', code: 'SYSTEM_SUPER_ADMIN', type: 'SYSTEM', status: 'ENABLED' } }] },
    { id: 'protected', username: 'admin', status: 'DISABLED', createdAt: '2026-09-01' },
  ], pagination: { page: 1, pageSize: 10, total: 2, totalPages: 1 } } });
  vi.mocked(userApi.delete).mockResolvedValue({ code: 200, message: 'success', data: null });
  render(<ConfigProvider theme={{token:{motion:false}}}><MemoryRouter><UserPage /></MemoryRouter></ConfigProvider>);
  const branch = (await screen.findByText('branch-admin')).closest('tr')!;
  expect(within(screen.getByText('admin').closest('tr')!).getByRole('button', { name: /删\s*除/ })).toBeDisabled();
  fireEvent.click(within(branch).getByRole('button', { name: /删\s*除/ }));
  expect(userApi.delete).not.toHaveBeenCalled();
  const previousListCalls=vi.mocked(userApi.list).mock.calls.length;
  fireEvent.click(screen.getByRole('button', { name: '确认删除' }));
  await waitFor(() => expect(userApi.delete).toHaveBeenCalledWith('disabled', { recipientUserId: undefined }));
  await waitFor(() => expect(vi.mocked(userApi.list).mock.calls.length).toBeGreaterThan(previousListCalls));
  await waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument());
  await act(async () => { message.destroy(); });
});

async function openEditor(superAdmin: boolean, administratorTarget = false) {
  useAuthStore.setState({ authorization: {
    userId: 'root', employeeId: null, isSystemSuperAdmin: superAdmin, isSystemAdmin: false,
    permissions: ['user.update'], menus: [], fieldCapabilities: {}, validUntil: null,
    evaluatedAt: new Date().toISOString(),
  } });
  const user = {
    id: 'staff', username: 'lawyerr', status: 'ENABLED' as const, createdAt: '2026-12-01',
    userRoles: administratorTarget ? [{
      id: 'r', userId: 'staff', roleId: 'system', role: {
        id: 'system', code: 'SYSTEM_ADMIN', name: '系统管理员', type: 'SYSTEM' as const, status: 'ENABLED' as const,
      },
    }] : [],
  };
  vi.mocked(userApi.list).mockResolvedValue({ code: 200, message: 'success', data: {
    list: [user], pagination: { page: 1, pageSize: 10, total: 1, totalPages: 1 },
  } });
  render(<ConfigProvider theme={{ token: { motion: false } }}><MemoryRouter><UserPage /></MemoryRouter></ConfigProvider>);
  const row = (await screen.findByText('lawyerr')).closest('tr')!;
  fireEvent.click(within(row).getByRole('button', { name: /编\s*辑/ }));
  const dialog = await screen.findByRole('dialog');
  return { dialog, input: within(dialog).getByLabelText('用户名'), user };
}

test('超级管理员可改名，提示退出登录，只提交变化的登录名和原名', async () => {
  const { dialog, input, user } = await openEditor(true);
  expect(input).toBeEnabled();
  vi.mocked(userApi.update).mockResolvedValue({ code: 200, message: 'success', data: { ...user, username: 'lawyer.01' } });
  fireEvent.change(input, { target: { value: 'Lawyer.01' } });
  expect(await within(dialog).findByText(/所有设备/)).toBeInTheDocument();
  fireEvent.click(within(dialog).getByRole('button', { name: '确认修改登录名' }));
  await waitFor(() => expect(userApi.update).toHaveBeenCalledWith('staff', { username: 'lawyer.01', expectedUsername: 'lawyerr' }));
  await waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument());
  await act(async () => { message.destroy(); });
});

test('只有编辑权限的用户不能修改登录名', async () => {
  const { input } = await openEditor(false);
  expect(input).toBeDisabled();
});

test('不能修改系统管理员的登录名', async () => {
  const { input } = await openEditor(true, true);
  expect(input).toBeDisabled();
});

test('格式错误时禁止提交用户名', async () => {
  const { dialog, input } = await openEditor(true);
  fireEvent.change(input, { target: { value: 'a b' } });
  fireEvent.click(await within(dialog).findByRole('button', { name: '确认修改登录名' }));
  expect(await within(dialog).findByText(/请输入 3 至 64 位/)).toBeInTheDocument();
  expect(userApi.update).not.toHaveBeenCalled();
});
