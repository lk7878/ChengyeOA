import { act, render, screen, waitFor } from '@testing-library/react';
import { MemoryRouter, useLocation } from 'react-router';
import { beforeEach, expect, test, vi } from 'vitest';
import { useAuthStore } from '@/stores/authStore';
import LiveNotifications from './LiveNotifications';

const mocks = vi.hoisted(() => ({
  messages: { info: vi.fn(), destroy: vi.fn() },
  list: vi.fn(), read: vi.fn().mockResolvedValue({}),
}));
vi.mock('antd', () => ({ notification: { useNotification: () => [mocks.messages, null] } }));
vi.mock('@/api/organization', () => ({ notificationApi: mocks }));

function View() {
  const location = useLocation();
  return <><LiveNotifications /><output>{location.pathname + location.search}</output></>;
}
const mount = () => render(<MemoryRouter><View /></MemoryRouter>);
const row = { id: 'pending', type: 'APPROVAL', relatedType: 'WORKFLOW', title: '有新的审批待办',
  routeUrl: '/approvals?instance=w', content: '办公用品申领' };
const issue = { ...row, id: 'issue', type: 'TASK', relatedType: 'OFFICE_REQUEST',
  title: '办公用品待发放', routeUrl: '/office-operations?request=q' };
const poll = async () => { await act(async () => { window.dispatchEvent(new Event('focus')); }); };

beforeEach(() => {
  vi.clearAllMocks();
  useAuthStore.setState({ userInfo: {id: 'u', username: 'u', name: 'u'}, authorization: {
    userId: 'u', employeeId: null, isSystemAdmin: false, isSystemSuperAdmin: false,
    permissions: ['approval.read'], menus: [], fieldCapabilities: {}, validUntil: null, evaluatedAt: new Date().toISOString(),
  } });
});

test('approval and execution alerts link to the intended record, deduplicate and retire on update', async () => {
  const payment = { ...issue, id: 'pay', title: '报销待付款', routeUrl: '/office-operations?request=p' };
  mocks.list.mockResolvedValue({ data: { list: [row, issue, payment] } });
  mount();
  await waitFor(() => expect(mocks.messages.info).toHaveBeenCalledTimes(3));
  await poll();
  expect(mocks.messages.info).toHaveBeenCalledTimes(3);
  expect(mocks.read).not.toHaveBeenCalled();
  mocks.list.mockResolvedValue({ data: { list: [row, payment] } });
  await poll();
  expect(mocks.messages.destroy).toHaveBeenCalledWith('issue');
  await act(async () => mocks.messages.info.mock.calls[0][0].onClick());
  expect(mocks.read).toHaveBeenCalledWith('pending');
  expect(screen.getByText(row.routeUrl)).toBeInTheDocument();
});

test('result and rework alerts require an authorized destination and do not leak between users', async () => {
  const result = { ...row, id: 'reject', title: '您的办公用品申领已驳回', content: '审批意见：核对数量' };
  mocks.list.mockResolvedValue({ data: { list: [
    result, { ...row, id: 'return', title: '您的办公用品申领已退回，请修改后重新提交' },
    { ...row, id: 'bad', routeUrl: '//invalid.local' },
  ] } });
  mount();
  await waitFor(() => expect(mocks.messages.info).toHaveBeenCalledTimes(2));
  expect(mocks.messages.info).toHaveBeenCalledWith(expect.objectContaining({ description: result.content }));
  await act(async () => useAuthStore.setState({userInfo: {id:'other', username:'other', name:'other'}}));
  await poll();
  expect(mocks.messages.info).toHaveBeenCalledTimes(2);
  expect(mocks.messages.destroy).toHaveBeenCalledWith();
});

test('常规代理提醒仅弹出可访问的案件或财务任务，点击后定位并去重',async()=>{
  useAuthStore.setState({authorization:{...useAuthStore.getState().authorization!,permissions:['case.read']}});
  const reminder={...row,id:'collection',type:'REMINDER',relatedType:'CASE_COLLECTION',title:'常规代理案件收款提醒',routeUrl:'/cases?base=b&table=t&record=c'};
  const finance={...reminder,id:'finance',routeUrl:'/payments?caseFinance=1&task=f'};
  mocks.list.mockResolvedValue({data:{list:[reminder,finance]}});
  mount();
  await waitFor(()=>expect(mocks.messages.info).toHaveBeenCalledTimes(1));
  await poll();
  expect(mocks.messages.info).toHaveBeenCalledTimes(1);
  await act(async()=>mocks.messages.info.mock.calls[0][0].onClick());
  expect(screen.getByText(reminder.routeUrl)).toBeInTheDocument();
  await act(async()=>useAuthStore.setState({authorization:{...useAuthStore.getState().authorization!,permissions:['menu.payment','payment.read'],menus:['menu.payment']}}));
  await waitFor(()=>expect(mocks.messages.info).toHaveBeenCalledTimes(2));
  await act(async()=>mocks.messages.info.mock.calls[1][0].onClick());
  expect(screen.getByText(finance.routeUrl)).toBeInTheDocument();
});
