import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, expect, test, vi } from 'vitest';
import { MemoryRouter, useLocation } from 'react-router';
import { WorkspaceEditor } from './index';
import { useAuthStore } from '@/stores/authStore';
import type { AuthorizationSummary } from '@/features/authorization/types';
import { get, post } from '@/features/workspaces/api';

vi.mock('@/features/workspaces/api', () => ({
  get: vi.fn(), post: vi.fn(), patch: vi.fn(), errorMessage: () => '失败', errorStatus: () => 500,
  streamEvents: () => new Promise(() => {}),
}));
afterEach(() => { cleanup(); useAuthStore.setState({ authorization: null }); vi.clearAllMocks(); });
const summary: AuthorizationSummary = {
  userId: 'u', employeeId: null, isSystemAdmin: false, isSystemSuperAdmin: false,
  permissions: ['performance.read'], menus: [], fieldCapabilities: {}, validUntil: null,
  evaluatedAt: new Date().toISOString(),
};
function Location() { return <output data-testid="location">{useLocation().pathname}</output>; }

test('table create grants cannot bypass HR route requirements; granting and revoking updates the entry', async () => {
  useAuthStore.setState({ authorization: summary });
  const table = { id: 't', name: '员工绩效', source: 'PERFORMANCES', baseId: 'b', schemaVersion: 1 };
  const access = { level: 4, add: true, workspaceId: 'w', hidden: [], readonly: [] };
  vi.mocked(get).mockImplementation(async url => {
    if (url === '/workspaces') return { workspaces: [], canCreate: false } as never;
    if (url.startsWith('/collaboration/options')) return { users: [], employees: [], organizations: [], teams: [] } as never;
    if (url === '/bases/b/tables') return { base: { id: 'b', name: '工作区' }, access, tables: [table] } as never;
    if (url === '/tables/t') return {
      table, access, fields: [], views: [], canCreateBusiness: true, businessPermissions: ['performance.create'],
    } as never;
    throw Error(url);
  });
  vi.mocked(post).mockResolvedValue({ records: [], total: 0 });
  render(<MemoryRouter initialEntries={['/performances?base=b&table=t']}><WorkspaceEditor businessMode /><Location /></MemoryRouter>);
  const button = await screen.findByRole('button', { name: '登记绩效' });
  expect(button).toBeDisabled();
  expect(screen.getByRole('note')).toHaveTextContent('绩效创建');
  fireEvent.click(button);
  expect(screen.getByTestId('location')).toHaveTextContent(/^\/performances$/);
  act(() => useAuthStore.setState({ authorization: { ...summary, permissions: ['performance.read', 'performance.create'] } }));
  expect(button).toBeDisabled();
  const allowed: AuthorizationSummary = { ...summary, permissions: ['performance.read', 'performance.create', 'employee.read'] };
  act(() => useAuthStore.setState({ authorization: allowed }));
  expect(button).toBeEnabled();
  expect(screen.queryByRole('note')).not.toBeInTheDocument();
  act(() => useAuthStore.setState({ authorization: { ...allowed, validUntil: '2000-01-01T00:00:00Z' } }));
  expect(button).toBeDisabled();
  act(() => useAuthStore.setState({ authorization: allowed }));
  fireEvent.click(button);
  expect(screen.getByTestId('location')).toHaveTextContent('/performances/new');
});
