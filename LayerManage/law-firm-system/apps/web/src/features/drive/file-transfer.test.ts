import { afterEach, beforeEach, expect, test, vi } from 'vitest';
import { uploadFile } from './file-transfer';
import { get, post } from '../workspaces/api';
vi.mock('@/stores/authStore',()=>({useAuthStore:{getState:()=>({authorization:{userId:'test-owner'}})}}));
vi.mock('@/features/auth/runtime-session',()=>({runtimeSession:{getAccessToken:()=> 'test-token',refreshOnce:vi.fn()}}));
vi.mock('../workspaces/api',()=>({get:vi.fn(),post:vi.fn(),authenticatedFetch:vi.fn()}));
beforeEach(()=>{vi.resetAllMocks();localStorage.clear();vi.mocked(get).mockResolvedValue({offset:0,chunkSize:2});vi.mocked(post).mockResolvedValue({id:'upload',version:1});});
afterEach(()=>vi.unstubAllGlobals());
const deferred=()=>{let resolve!:()=>void;const promise=new Promise<void>(done=>{resolve=done;});return {promise,resolve};};
const pending=(signal?:AbortSignal)=>new Promise<never>((_resolve,reject)=>{signal?.throwIfAborted();signal?.addEventListener('abort',()=>reject(signal.reason),{once:true});});
test('cancellation aborts the active chunk without retries, later chunks, or completion',async()=>{
 const controller=new AbortController(),started=deferred();
 const fetchMock=vi.fn((_url,options)=>{expect(options.signal).toBe(controller.signal);started.resolve();return pending(options.signal);});
 vi.stubGlobal('fetch',fetchMock);
 const uploading=uploadFile(new File(['abcdef'],'sample.txt'),{},vi.fn(),controller.signal);
 const rejected=expect(uploading).rejects.toMatchObject({name:'AbortError'});
 await started.promise;controller.abort();await rejected;
 expect(fetchMock).toHaveBeenCalledTimes(1);
 expect(post).toHaveBeenCalledTimes(1);
 expect(localStorage.length).toBe(1);
});
test.each(['begin','status','complete'])('cancels an in-flight %s request',async stage=>{
 const controller=new AbortController(),started=deferred();
 const block=(signal?:AbortSignal)=>{expect(signal).toBe(controller.signal);started.resolve();return pending(signal);};
 vi.mocked(post).mockImplementation(async(url,_body,_key,_timeout,signal)=>{
  if((stage==='begin'&&!url.endsWith('/complete'))||(stage==='complete'&&url.endsWith('/complete')))return block(signal);
  return {id:'upload',version:1};
 });
 if(stage==='status')vi.mocked(get).mockImplementation(async(_url,signal)=>block(signal));
 const fetchMock=vi.fn();vi.stubGlobal('fetch',fetchMock);
 const uploading=uploadFile(new File([],'empty.txt'),{},vi.fn(),controller.signal);
 const rejected=expect(uploading).rejects.toMatchObject({name:'AbortError'});
 await started.promise;controller.abort();await rejected;
 expect(fetchMock).not.toHaveBeenCalled();
 if(stage!=='complete')expect(post).toHaveBeenCalledTimes(1);
});
test('pre-cancelled upload sends no requests',async()=>{
 const controller=new AbortController();controller.abort();
 await expect(uploadFile(new File(['abc'],'test.txt'),{},vi.fn(),controller.signal)).rejects.toMatchObject({name:'AbortError'});
 expect(post).not.toHaveBeenCalled();expect(get).not.toHaveBeenCalled();
});
test('resumed upload reports saved bytes and completes remaining chunks',async()=>{
 vi.mocked(get).mockResolvedValue({offset:2,chunkSize:2});
 const fetchMock=vi.fn().mockResolvedValue({ok:true});vi.stubGlobal('fetch',fetchMock);
 const progress=vi.fn();await uploadFile(new File(['abcd'],'test.txt'),{},progress,new AbortController().signal);
 expect(progress.mock.calls.map(call=>call[0])).toEqual([2,4]);
 expect(fetchMock).toHaveBeenCalledTimes(1);
 expect(fetchMock.mock.calls[0][0]).toContain('offset=2');
 expect(post).toHaveBeenCalledTimes(2);expect(localStorage.length).toBe(0);
});
