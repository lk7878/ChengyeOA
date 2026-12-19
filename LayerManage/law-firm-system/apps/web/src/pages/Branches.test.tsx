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

async function openOffice(mode: 'LIVE' | 'TRIAL') {
  const office = { id: 'test', name: '模拟试点', code: 'TEST06', configured: true, template: 2 };
  vi.mocked(request.get)
    .mockResolvedValueOnce({ data: { branches: [office], posts: [], modules: [], latest: 2 } })
    .mockResolvedValueOnce({
      data: {
        ...office,
        mode,
        revision: 9,
        settings: { members: {} },
        departments: [],
        people: [],
        headOffice: [],
        warnings: [],
        pending: [],
      },
    });
  render(
    <MemoryRouter>
      <BranchPage />
    </MemoryRouter>,
  );
  fireEvent.mouseDown(screen.getByRole('combobox'));
  fireEvent.click(await screen.findByText('模拟试点 · 已配置'));
  await screen.findByText('检查更新');
}
test('正式运营仅提供差异检查和增量升级，查看差异不写入数据', async () => {
  await openOffice('LIVE');
  expect(screen.queryByText('重新初始化')).toBeNull();
  expect(screen.queryByText('转为正式运营')).toBeNull();
  vi.mocked(request.get).mockResolvedValueOnce({
    data: { revision: 9, latest: 2, changes: ['财务 新增权限 cost.read'], blockers: [], digest: 'signed' },
  });
  fireEvent.click(screen.getByText('检查更新'));
  await screen.findByText('财务 新增权限 cost.read');
  expect(request.post).not.toHaveBeenCalled();
  fireEvent.click(screen.getByText('增量升级'));
  vi.mocked(request.post).mockResolvedValueOnce({ data: { revision: 10 } });
  fireEvent.click(await screen.findByRole('button', { name: /OK|确\s*定/ }));
  await waitFor(() =>
    expect(request.post).toHaveBeenCalledWith('/v1/branches/test/upgrade', {
      revision: 9,
      confirmed: true,
      digest: 'signed',
    }),
  );
});
test('试运行显示影响范围，确认编码不符或存在关联业务时不能重置', async () => {
  await openOffice('TRIAL');
  const plan = {
    revision: 9,
    code: 'TEST06',
    token: 'one',
    expires: 123,
    summary: { tables: 10, records: 21, items: 5, documents: 2, grants: 3 },
    blockers: ['存在案件'],
  };
  vi.mocked(request.post).mockResolvedValueOnce({ data: plan });
  fireEvent.click(screen.getByText('重新初始化'));
  await screen.findByText('存在案件');
  expect(screen.getByText(/21 条记录/)).toBeTruthy();
  fireEvent.change(screen.getByLabelText('确认分所编码'), { target: { value: 'TEST06' } });
  expect(screen.getByRole('button', { name: '备份并重新初始化' })).toBeDisabled();
  expect(request.post).toHaveBeenCalledTimes(1);
});
test('手动输入匹配的分所编码后才可用本次预览凭证重置', async () => {
  await openOffice('TRIAL');
  const plan = {
    revision: 9,
    code: 'TEST06',
    token: 'test-token',
    expires: 123,
    summary: { tables: 10, records: 2, items: 5, documents: 2, grants: 3 },
    blockers: [],
  };
  vi.mocked(request.post)
    .mockResolvedValueOnce({ data: plan })
    .mockResolvedValueOnce({ data: { revision: 10 } });
  fireEvent.click(screen.getByText('重新初始化'));
  const input = await screen.findByLabelText('确认分所编码');
  const submit = screen.getByRole('button', { name: '备份并重新初始化' });
  fireEvent.change(input, { target: { value: 'OTHER' } });
  expect(submit).toBeDisabled();
  fireEvent.change(input, { target: { value: 'TEST06' } });
  expect(submit).toBeEnabled();
  fireEvent.click(submit);
  await waitFor(() =>
    expect(request.post).toHaveBeenCalledWith('/v1/branches/test/reset', {
      revision: 9,
      confirmed: true,
      code: 'TEST06',
      token: 'test-token',
      expires: 123,
    }),
  );
});

test('版本管理先预览，跳过冲突分所，确认时带上差异摘要', async () => {
  await openOffice('LIVE');
  const release = {
    version: 3,
    title: '标准版本',
    changes: ['新增字段'],
    manifest: { features: [], payroll: true },
  };
  vi.mocked(request.get).mockResolvedValueOnce({
    data: {
      draft: {
        version: 4,
        digest: 'draft',
        pending: true,
        changes: ['增加事项'],
        warnings: [],
        catalog: { features: [] },
      },
      releases: [release],
    },
  });
  fireEvent.click(screen.getByText('模板版本管理'));
  await screen.findByText('空白工资表与计算公式');
  fireEvent.click(screen.getByText('空白工资表与计算公式'));
  expect(request.post).not.toHaveBeenCalled();
  vi.mocked(request.post).mockResolvedValueOnce({
    data: [
      { id: 'test', changes: ['增加事项'], blockers: [], digest: 'checked' },
      { id: 'blocked', changes: [], blockers: ['同名字段，请核对'] },
    ],
  });
  fireEvent.click(screen.getByText('预览差异（1）'));
  await screen.findByText('同名字段，请核对');
  fireEvent.click(screen.getByText('应用到所选分所（1）'));
  vi.mocked(request.post).mockResolvedValueOnce({
    data: [{ id: 'test', applied: true, changes: [], blockers: [] }],
  });
  vi.mocked(request.get).mockResolvedValue({ data: { branches: [], posts: [], modules: [], latest: 2 } });
  fireEvent.click(await screen.findByRole('button', { name: '确认应用' }));
  await waitFor(() =>
    expect(request.post).toHaveBeenLastCalledWith(
      '/v1/branch-templates/apply',
      {
        confirmed: true,
        keys: [],
        version: 3,
        targets: [{ id: 'test', digest: 'checked' }],
        presets: ['payroll'],
      },
      expect.anything(),
    ),
  );
});

test('管理员审核发布时只发送选中项和摘要，不直接升级分所', async () => {
  await openOffice('LIVE');
  const catalog = {
    draft: {
      version: 3,
      digest: 'trusted',
      pending: true,
      changes: ['变更'],
      warnings: [],
      catalog: {
        features: [
          {
            key: 'standard',
            builtIn: true,
            label: '案件管理 / 合同附件（打印）',
            fields: [
              {
                name: '合同附件（打印）',
                type: 'FILE',
                required: false,
                options: { helpText: '送审电子版' },
              },
            ],
          },
          {
            key: 'voucher',
            recommended: true,
            label: '发票业务表 / 发票／收款凭证',
            fields: [
              { name: '发票／收款凭证', type: 'FILE', required: true, options: { helpText: '请上传凭证' } },
            ],
          },
          {
            key: 'k',
            label: '新台账',
            table: '新台账',
            fields: [{ name: '份数', type: 'NUMBER', options: {} }],
          },
        ],
      },
    },
    releases: [{ version: 2, title: '基础模板', changes: [] }],
  };
  vi.mocked(request.get)
    .mockResolvedValueOnce({ data: catalog })
    .mockResolvedValueOnce({ data: catalog })
    .mockResolvedValue({ data: { branches: [], posts: [], modules: [], latest: 2 } });
  fireEvent.click(screen.getByText('模板版本管理'));
  fireEvent.click(await screen.findByText('待审核草稿 · 第 3 版'));
  await screen.findByText(/合同附件（打印） · 附件 · 选填 · 送审电子版/);
  await screen.findByText(/发票／收款凭证 · 附件 · 必填 · 请上传凭证/);
  expect(screen.queryByRole('checkbox', { name: /合同附件（打印）/ })).toBeNull();
  expect((screen.getByRole('checkbox', { name: /发票业务表/ }) as HTMLInputElement).checked).toBe(true);
  fireEvent.click(await screen.findByText('新台账'));
  fireEvent.click(screen.getByText('审核并发布第 3 版'));
  expect(request.post).not.toHaveBeenCalled();
  vi.mocked(request.post).mockResolvedValueOnce({ data: { version: 3 } });
  fireEvent.click(await screen.findByRole('button', { name: '确认发布' }));
  await waitFor(() =>
    expect(request.post).toHaveBeenCalledWith(
      '/v1/branch-templates/publish',
      expect.objectContaining({ confirmed: true, digest: 'trusted', keys: ['voucher', 'k'] }),
    ),
  );
  expect(request.post).toHaveBeenCalledTimes(1);
});
