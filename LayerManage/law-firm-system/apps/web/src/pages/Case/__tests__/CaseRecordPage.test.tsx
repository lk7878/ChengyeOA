import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { MemoryRouter, Routes, Route, useLocation } from 'react-router';
import { beforeEach, expect, test, vi } from 'vitest';
import CaseRecordPage from '../CaseRecordPage';
import { get, post } from '@/features/workspaces/api';
import { caseDraft, clearCaseDraft } from '../case-draft';
import { useAuthStore } from '@/stores/authStore';
const api = vi.hoisted(() => ({ create: vi.fn(), detail: vi.fn(), listFiles: vi.fn(), update: vi.fn(), transition: vi.fn(), contracts: vi.fn() }));
vi.mock('@/api/business', () => ({ caseApi: api }));
vi.mock('@/api/contract',()=>({contractApi:{list:api.contracts}}));
vi.mock('@/api/customer', () => ({
  customerApi: { searchForCase: vi.fn().mockResolvedValue({data:{list:[{id:'customer-1',name:'客户'}]}}), list: vi.fn().mockResolvedValue({ data: { list: [{ id: 'customer-1', name: '客户' }] } }) },
}));
vi.mock('@/features/crm/BusinessWorkspacePage', () => ({ BusinessTableLinks: () => null }));
vi.mock('@/features/workspaces/api', () => ({
  get: vi.fn(async (url: string) =>
    url === '/case-sources' ? { items: [{name:'个人',enabled:true,version:1}], canManage:false, policy:{requiredForNewCases:false,version:0} } : url === '/workspaces'
      ? { workspaces: [{ id: 'workspace', name: '工作区' }] }
      : { organizations: [{ id: 'org', name: '本部' }], employees: [{ id: 'lawyer', name: '律师' }],
          caseOrganizations: [{ id: 'org', name: '本部', ancestors: [{ id: 'firm', name: '合成律所' }] }] },
  ),
  post: vi.fn(),
  errorMessage: (e: Error) => e.message,
}));
const row = {
  id: 'case-1',
  caseNo: 'CA-1',
  title: '可见案件',
  customerId: 'customer-1',
  customerName: '客户',
  lawyerId: 'lawyer',
  lawyerName: '律师',
  caseType: '民事',
  status: 'PROCESSING',
  priority: 'NORMAL',
  fee: '123.45',
  intakeData: {},
  files: [],
  tasks: [],
  communications: [],
  version: 4,
  createdAt: '2026-09-15T00:00:00Z',
};
const file = {
  id: 'file',
  caseId: row.id,
  fileName: '授权材料.txt',
  fileType: 'text/plain',
  fileSize: 10,
  createdAt: row.createdAt,
};
beforeEach(() => {
  vi.clearAllMocks();
  clearCaseDraft();
  api.detail.mockResolvedValue({ data: row });
  api.listFiles.mockResolvedValue({ data: { list: [file], total: 1 } });
  useAuthStore.setState({
    authorization: {
      userId: 'u',
      employeeId: null,
      isSystemSuperAdmin: false,
      isSystemAdmin: false,
      permissions: ['case.read', 'case.update', 'case.file.read'],
      menus: [],
      fieldCapabilities: {},
      validUntil: null,
      evaluatedAt: new Date().toISOString(),
    },
    authorizationStatus: 'ready',
  });
});
function open() {
  return render(
    <MemoryRouter initialEntries={['/cases/case-1']}>
      <Routes>
        <Route path="/cases/:id" element={<CaseRecordPage />} />
      </Routes>
    </MemoryRouter>,
  );
}
test('file scope failure clears prior material metadata while the allowed case remains', async () => {
  open();
  await screen.findByText('授权材料.txt');
  api.listFiles.mockRejectedValue(new Error('材料权限已撤回'));
  fireEvent(window, new Event('focus'));
  await screen.findByText('材料权限已撤回');
  expect(screen.queryByText('授权材料.txt')).not.toBeInTheDocument();
  expect(screen.getByText('CA-1 可见案件')).toBeInTheDocument();
});
test('case scope failure clears record and materials without displaying cached data', async () => {
  open();
  await screen.findByText('授权材料.txt');
  api.detail.mockRejectedValue(new Error('案件权限已撤回'));
  fireEvent(window, new Event('focus'));
  await screen.findByText('案件权限已撤回');
  expect(screen.queryByText('CA-1 可见案件')).not.toBeInTheDocument();
  expect(screen.queryByText('授权材料.txt')).not.toBeInTheDocument();
});
test('background refresh preserves the edit draft and its original version', async () => {
  open();
  fireEvent.click(await screen.findByRole('button', { name: /修\s*改/ }));
  const dialog = await screen.findByRole('dialog');
  fireEvent.change(within(dialog).getByRole('textbox', { name: '案由' }), {
    target: { value: '未保存草稿' },
  });
  api.detail.mockResolvedValue({ data: { ...row, title: '别人修改', version: 5 } });
  fireEvent(window, new Event('focus'));
  await waitFor(() => expect(screen.getByText('CA-1 别人修改')).toBeInTheDocument());
  expect(within(dialog).getByRole('textbox', { name: '案由' })).toHaveValue('未保存草稿');
  expect(api.update).not.toHaveBeenCalled();
});

test('case edits preserve exact fees and remove a stored attachment only in the confirmed versioned mutation', async () => {
  const current = {
    ...row,
    fee: '9999999999999999.99',
    intakeData: { fixedAgencyFee: '123.45' },
    files: [{ ...file, category: '合同附件' }],
  };
  api.detail.mockResolvedValue({ data: current });
  api.update.mockResolvedValue({ data: { ...current, version: 5 } });
  useAuthStore.setState({
    authorization: {
      ...useAuthStore.getState().authorization!,
      permissions: ['case.read', 'case.update', 'case.file.read', 'case.file.manage', 'customer.read'],
    },
  });
  open();
  fireEvent.click(await screen.findByRole('button', { name: /修\s*改/ }));
  const dialog = await screen.findByRole('dialog');
  expect(within(dialog).getByRole('spinbutton', { name: '费用' })).toHaveValue('9999999999999999.99');
  fireEvent.change(within(dialog).getByRole('spinbutton', { name: '固定代理费金额' }), {
    target: { value: '' },
  });
  fireEvent.click(within(dialog).getByRole('button', { name: 'delete' }));
  expect(api.update).not.toHaveBeenCalled();
  fireEvent.click(within(dialog).getByRole('button', { name: /确\s*定/ }));
  await waitFor(() =>
    expect(api.update).toHaveBeenCalledWith(
      'case-1',
      expect.objectContaining({
        version: 4,
        fee: '9999999999999999.99',
        intakeData: {},
        removeAttachmentIds: ['file'],
      }),
    ),
  );
});


test('worksheet-only case creator loads organization choices through the authorized table', async () => {
  const original = vi.mocked(get).getMockImplementation()!;
  vi.mocked(get).mockImplementation(async (url, ...args) => url === '/tables/t' ? ({
    table:{id:'t',source:'CASES'}, access:{level:2,add:true,readonly:[]}, businessPermissions:['case.read','case.create','case.update'],
    fields:[{id:'customer',options:{businessKey:'customerName'}},{id:'caseType',options:{businessKey:'caseType'}}],
  } as never) : original(url,...args));
  render(<MemoryRouter initialEntries={['/cases/new?table=t&workspace=workspace']}>
    <Routes><Route path="/cases/new" element={<CaseRecordPage />} /></Routes>
  </MemoryRouter>);
  const dialog = await screen.findByRole('dialog');
  await waitFor(()=>expect(vi.mocked(get)).toHaveBeenCalledWith('/collaboration/options?workspaceId=workspace&tableId=t&caseIntake=1'));
  await waitFor(()=>expect(within(dialog).getByRole('button',{name:'确 定'})).toBeEnabled());
  expect(within(dialog).getByRole('combobox',{name:'主办律师'})).toBeEnabled();
  expect(within(dialog).queryByText('案件归属组织')).toBeNull();
  const department = within(dialog).getByRole('combobox', { name: '所属业务部门' });
  await waitFor(() => expect(department.closest('.ant-tree-select')).toHaveTextContent('合成律所 / 本部'));
  fireEvent.mouseDown(department);
  expect(await screen.findByRole('tree')).toHaveTextContent('合成律所');
});

test('lawyers without global contract access can open new case without requesting the forbidden optional contract list',async()=>{
 useAuthStore.setState({authorization:{...useAuthStore.getState().authorization!,permissions:['case.read','case.create','customer.read']}});
 render(<MemoryRouter initialEntries={['/cases/new']}><Routes><Route path="/cases/new" element={<CaseRecordPage/>}/></Routes></MemoryRouter>);
 await screen.findByRole('dialog',{name:'新建案件'});
 await new Promise(resolve=>setTimeout(resolve,450));
 expect(screen.queryByText('关联合同（已生效）')).not.toBeInTheDocument();
 expect(api.contracts).not.toHaveBeenCalled();
 expect(screen.getByRole('textbox',{name:'案由'})).toBeEnabled();
});


test('worksheet-only creation enforces the source policy before uploading and preserves attachments after field rejection and returns to the new record', async () => {
  const original = vi.mocked(get).getMockImplementation()!;
  vi.mocked(get).mockImplementation(async (url, ...args) => url === '/case-sources'
    ? { items: [{ name: '个人', enabled: true, version: 1 }], canManage: false, policy: { requiredForNewCases: true, version: 1 } } as never
    : url === '/tables/t' ? ({
    table: { id: 't', source: 'CASES' }, access: { level: 2, add: true, readonly: [] },
    businessPermissions: ['case.read', 'case.create', 'case.update', 'case.file.manage'],
    fields: [
      { id: 'customer', options: { businessKey: 'customerName' } }, { id: 'caseType', options: { businessKey: 'caseType' } },
      { id: 'caseSource', options: { businessKey: 'intake.caseSource' }, writable: true },
      { id: 'files', options: { businessKey: 'files.合同附件' } },
      { id: 'print', name: '合同附件（打印）', type: 'FILE', writable: true, options: {} },
    ],
  } as never) : original(url, ...args));
  useAuthStore.setState({ authorization: { ...useAuthStore.getState().authorization!, permissions: ['customer.read'] } });
  caseDraft.ownerId = useAuthStore.getState().userInfo?.id;
  caseDraft.values = { workspaceId: 'workspace', branchId: 'org', customerId: 'customer-1', lawyerId: 'lawyer', caseType: '合成测试' };
  vi.mocked(post).mockResolvedValue({ id: 'print-upload' });
  api.create.mockRejectedValueOnce({ response: { status: 400, data: {
    message: 'VALIDATION_FAILED', errors: { caseField: { path: 'caseType', message: '请核对案由' } },
  } } }).mockResolvedValue({ data: row });
  function Destination() { return <output>{useLocation().search}</output>; }
  render(<MemoryRouter initialEntries={[{ pathname: '/cases/new', search: '?base=b&table=t&workspace=workspace', state: { resumeCase: true } }]}>
    <Routes><Route path="/cases/new" element={<CaseRecordPage />} /><Route path="/cases" element={<Destination />} /></Routes>
  </MemoryRouter>);
  const dialog = await screen.findByRole('dialog');
  const save = within(dialog).getByRole('button', { name: '确 定' });
  await waitFor(() => expect(save).toBeEnabled());
  const source = within(dialog).getByRole('combobox', { name: '案件来源' });
  await waitFor(() => expect(source).toHaveAttribute('aria-required', 'true'));
  fireEvent.click(save);
  expect(await within(dialog).findByText('请选择案件来源')).toBeInTheDocument();
  expect(source).toHaveAttribute('aria-invalid', 'true');
  expect(api.create).not.toHaveBeenCalled();
  fireEvent.mouseDown(source);
  fireEvent.click(await screen.findByText('个人', { selector: '.ant-select-item-option-content' }));
  fireEvent.click(save);
  expect(await within(dialog).findByText('请选择是否需要签署合同')).toBeInTheDocument();
  expect(api.create).not.toHaveBeenCalled();
  const signing = within(dialog).getByRole('combobox', { name: '是否需要签署合同' });
  fireEvent.mouseDown(signing);
  fireEvent.click(await screen.findByText('需要签署', { selector: '.ant-select-item-option-content' }));
  const [printPicker, picker] = dialog.querySelectorAll('input[type="file"][multiple]');
  fireEvent.change(printPicker, { target: { files: [new File(['pdf'], '打印版.pdf', { type: 'application/pdf' })] } });
  expect(await within(dialog).findByText('已上传 1 份，保存案件后关联')).toBeInTheDocument();
  expect(picker).toBeEnabled();
  fireEvent.change(picker, { target: { files: [
    new File(['pdf'], '合同正文.pdf', { type: 'application/pdf' }),
    new File(['text'], '合同补充.txt', { type: 'text/plain' }),
  ] } });
  await within(dialog).findByText('合同正文.pdf');
  expect(within(dialog).getByText('合同补充.txt')).toBeInTheDocument();
  fireEvent.click(save);
  expect(await within(dialog).findByText('请核对案由')).toBeInTheDocument();
  const cause = within(dialog).getByRole('textbox', { name: '案由' });
  expect(cause).toHaveAttribute('aria-invalid', 'true');
  expect(within(dialog).getByText('已上传 1 份，保存案件后关联')).toBeInTheDocument();
  fireEvent.change(cause, { target: { value: '合成测试（重试）' } });
  fireEvent.click(save);
  await waitFor(() => expect(api.create).toHaveBeenNthCalledWith(2, expect.objectContaining({
    worksheetId: 't', customerId: 'customer-1', branchId: 'org', intakeData: { caseSource: '个人', contractSigning: '需要签署' },
    worksheetValues: { print: ['print-upload'] },
    attachments: [
      expect.objectContaining({ category: '合同附件', fileName: '合同正文.pdf' }),
      expect.objectContaining({ category: '合同附件', fileName: '合同补充.txt' }),
    ],
  })));
  expect(await screen.findByText('?table=t&record=case-1&base=b&workspace=workspace')).toBeInTheDocument();
  expect(api.detail).not.toHaveBeenCalled();
  expect(post).toHaveBeenCalledTimes(1);
  expect(await screen.findByText('案件已创建，已关联 1 份打印版合同')).toBeInTheDocument();
});
