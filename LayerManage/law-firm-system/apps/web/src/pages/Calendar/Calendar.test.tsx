import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { MemoryRouter } from 'react-router';
import { afterEach, expect, test, vi } from 'vitest';
import CalendarPage from './index';
import { get, post, patch } from '@/features/workspaces/api';
vi.mock('@/features/workspaces/api',()=>({get:vi.fn(),post:vi.fn(),patch:vi.fn(),errorMessage:()=> '日程保存失败',errorStatus:()=>422}));
afterEach(()=>{cleanup();vi.clearAllMocks();});
const setup=()=>{
  vi.mocked(get).mockImplementation(async(url)=>url.startsWith('/calendar/people')?[]:{rows:[],truncated:false});
  render(<MemoryRouter><CalendarPage/></MemoryRouter>);
};
test('day and week views offer creation without relying on month/year-only calendar',async()=>{
  setup();
  fireEvent.click(screen.getByText('周',{exact:true}));
  await waitFor(()=>expect(screen.getAllByRole('button',{name:'添加当日事项'})).toHaveLength(7));
  fireEvent.click(screen.getByText('日',{exact:true}));
  expect(screen.getAllByRole('button',{name:'添加当日事项'})).toHaveLength(1);
});
test('invalid dates prevent saving and API failures keep the form draft',async()=>{
  setup();vi.mocked(post).mockRejectedValue(new Error('offline'));
  fireEvent.click(screen.getByRole('button',{name:'新建日程'}));
  fireEvent.change(screen.getByLabelText('日程标题'),{target:{value:'庭审准备'}});
  fireEvent.change(screen.getByLabelText('开始时间'),{target:{value:'2030-01-02T10:00'}});
  fireEvent.change(screen.getByLabelText('结束时间'),{target:{value:'2030-01-02T09:00'}});
  fireEvent.click(screen.getByRole('button',{name:'保存日程'}));
  await screen.findByText('请填写标题和有效时间，结束时间必须晚于开始时间。');
  expect(post).not.toHaveBeenCalled();
  fireEvent.change(screen.getByLabelText('结束时间'),{target:{value:'2030-01-02T11:00'}});
  fireEvent.click(screen.getByRole('button',{name:'保存日程'}));
  await screen.findByText('日程保存失败');
  expect(screen.getByLabelText('日程标题')).toHaveValue('庭审准备');
  expect(post).toHaveBeenCalledWith('/calendar/events',expect.objectContaining({title:'庭审准备',visibility:'PRIVATE',reminders:[1440,60]}),expect.any(String));
});

test('new calendar waits for uploads and submits attachment IDs; failed save preserves attachments',async()=>{
  setup();
  let finish!: (value:unknown)=>void;
  vi.mocked(post).mockImplementation(async(url)=> {
    if(url==='/calendar/files') return new Promise(resolve=>{finish=resolve;});
    throw new Error('offline');
  });
  fireEvent.click(screen.getByRole('button',{name:'新建日程'}));
  fireEvent.change(screen.getByLabelText('日程标题'),{target:{value:'材料共享验收'}});
  fireEvent.change(screen.getByLabelText('选择日程附件'),{target:{files:[new File(['%PDF-1.4'],'庭审材料.pdf',{type:'application/pdf'})]}});
  await waitFor(()=>expect(post).toHaveBeenCalledWith('/calendar/files',expect.objectContaining({name:'庭审材料.pdf'}),expect.any(String),120000,expect.any(AbortSignal)));
  expect(screen.getByRole('button',{name:'保存日程'})).toBeDisabled();
  finish({id:'file-1',name:'庭审材料.pdf',size:8,mimeType:'application/pdf'});
  await screen.findByText(/庭审材料.pdf（/);
  await waitFor(()=>expect(screen.getByRole('button',{name:'保存日程'})).not.toBeDisabled());
  fireEvent.click(screen.getByRole('button',{name:'保存日程'}));
  await screen.findByText('日程保存失败');
  expect(post).toHaveBeenLastCalledWith('/calendar/events',expect.objectContaining({attachmentIds:['file-1']}),expect.any(String));
  expect(screen.getByText(/庭审材料.pdf（/)).toBeInTheDocument();
});

test('editing preserves saved attachments; removing from draft only changes them on save',async()=>{
  const event={id:'event-1',version:3,title:'已有日程',description:'',location:'',startAt:'2030-01-01T08:00:00Z',endAt:'2030-01-01T09:00:00Z',
    important:false,visibility:'PRIVATE',mine:true,ownerId:'owner',invitations:[],reminders:[],attachments:[{id:'saved-file',name:'材料.pdf',size:8,mimeType:'application/pdf'}]};
  vi.mocked(get).mockImplementation(async(url)=>url==='/calendar/events/event-1'?event:url.startsWith('/calendar/people')?[]:{rows:[],truncated:false});
  render(<MemoryRouter initialEntries={['/calendar?event=event-1']}><CalendarPage/></MemoryRouter>);
  fireEvent.click(await screen.findByRole('button',{name:'编辑日程'}));
  fireEvent.click(screen.getByRole('button',{name:'移除附件 材料.pdf'}));
  expect(post).not.toHaveBeenCalled();
  expect(patch).not.toHaveBeenCalled();
  vi.mocked(patch).mockRejectedValue(new Error('offline'));
  fireEvent.click(screen.getByRole('button',{name:'保存日程'}));
  await waitFor(()=>expect(patch).toHaveBeenCalledWith('/calendar/events/event-1',expect.objectContaining({version:3,attachmentIds:[]}),expect.any(String)));
});
