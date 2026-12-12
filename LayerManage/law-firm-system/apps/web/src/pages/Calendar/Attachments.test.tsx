import { useState } from 'react';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, expect, test, vi } from 'vitest';
import CalendarAttachmentEditor, { type CalendarAttachment } from './Attachments';
import { post } from '@/features/workspaces/api';
vi.mock('@/features/workspaces/api',()=>({post:vi.fn(),authenticatedFetch:vi.fn(),errorMessage:()=> '附件上传失败'}));
afterEach(()=>{cleanup();vi.resetAllMocks();});
function Editor() {
  const [files,setFiles]=useState<CalendarAttachment[]>([]),[busy,setBusy]=useState(false);
  return <><CalendarAttachmentEditor files={files} onChange={setFiles} onBusy={setBusy} disabled={false}/><span>{busy?'上传中':'空闲'}</span></>;
}
const choose=(files:File[])=>fireEvent.change(screen.getByLabelText('选择日程附件'),{target:{files}});
const file=(name='资料.pdf')=>new File(['%PDF-1.4'],name,{type:'application/pdf'});
test('invalid files are rejected before upload and partial success remains after a later failure',async()=>{
  render(<Editor/>);
  choose([file('脚本.html')]);
  expect(post).not.toHaveBeenCalled();
  expect(screen.getByText(/请选择图片/)).toBeInTheDocument();
  vi.mocked(post).mockResolvedValueOnce({id:'first',name:'第一份.pdf',size:8,mimeType:'application/pdf'}).mockRejectedValueOnce(new Error('offline'));
  choose([file('第一份.pdf'),file('第二份.pdf')]);
  await screen.findByText('附件上传失败');
  expect(screen.getByText(/第一份.pdf（/)).toBeInTheDocument();
  expect(screen.queryByText(/第二份.pdf（/)).not.toBeInTheDocument();
  expect(screen.getByText('空闲')).toBeInTheDocument();
});
test('cancelling upload aborts the request and ignores a late response',async()=>{
  let signal!:AbortSignal,finish!:(file:unknown)=>void;
  vi.mocked(post).mockImplementation(async(_url,_body,_key,_timeout,currentSignal)=>{
    signal=currentSignal!;return new Promise(resolve=>{finish=resolve;});
  });
  render(<Editor/>); choose([file()]);
  await waitFor(()=>expect(post).toHaveBeenCalledTimes(1));
  fireEvent.click(screen.getByRole('button',{name:'取消上传'}));
  expect(signal.aborted).toBe(true);
  finish({id:'late',name:'资料.pdf',size:8,mimeType:'application/pdf'});
  await screen.findByText('空闲');
  expect(screen.queryByText(/资料.pdf（/)).not.toBeInTheDocument();
});
test('closing the editor aborts upload and never attaches its eventual response to another draft',async()=>{
  let signal!:AbortSignal,finish!:(file:unknown)=>void;
  vi.mocked(post).mockImplementation(async(_url,_body,_key,_timeout,currentSignal)=>{
    signal=currentSignal!;return new Promise(resolve=>{finish=resolve;});
  });
  const change=vi.fn();
  const view=render(<CalendarAttachmentEditor files={[]} onChange={change} onBusy={vi.fn()} disabled={false}/>);
  choose([file()]);await waitFor(()=>expect(post).toHaveBeenCalledTimes(1));view.unmount();
  expect(signal.aborted).toBe(true);
  finish({id:'late',name:'资料.pdf',size:8,mimeType:'application/pdf'});
  await new Promise(resolve=>setTimeout(resolve,0));expect(change).not.toHaveBeenCalled();
});
