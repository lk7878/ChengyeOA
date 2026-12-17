import FileSharing from './FileSharing';
import { formatFileSize } from './format-file-size';
import FileOrganizer from './FileOrganizer';
import { isTransientRequestError } from '@/api/transient-error';
import FilePreviewButton from '@/features/files/FilePreviewButton';
import {useAuthStore} from '@/stores/authStore';
import {uploadFile,downloadVersion,downloadFolder,versionUrl} from './file-transfer';
import { useCallback,useEffect,useRef,useState } from 'react';
import { Alert,Button,Dropdown,Input,Space,message,theme,Popover } from 'antd';
import Drawer from '@/components/DraggableDrawer';
import ResizableTable from '@/components/ResizableTable';
import Modal from '@/components/DraggableModal';
import {get,post,patch,errorMessage,errorStatus} from '../workspaces/api';
type Item={id:string;name:string;kind:string;size:number;level:number;version:number;contentVersion:number;parentId:string|null;ownerId?:string;sharingState?:'direct'|'inherited'|'private';sharingSources?:{sourceId:string;sourceName:string;inherited:boolean;attribution:'sharer'|'owner';sharedBy:string}[]};
type TrashItem={id:string;name:string;version:number;deletedAt:string;purging?:boolean};
export default function PersonalFiles({scope}:{scope:'mine'|'shared'}){
  const {token}=theme.useToken();
  const sharingStatusStyle={fontSize:token.fontSizeSM,color:token.colorTextSecondary,fontWeight:400,lineHeight:1.5,height:'auto',paddingBlock:0};
  const authorization=useAuthStore(s=>s.authorization);
  const [parentId,setParent]=useState<string>(),[data,setData]=useState<{items:Item[];path:{id:string;name:string}[];canUpload:boolean}>(),[error,setError]=useState(''),[busy,setBusy]=useState(false),[revision,bump]=useState(0);
  const [downloading,setDownloading]=useState<string>();
  const [leaving,setLeaving]=useState<Item>();
  const [organizing,setOrganizing]=useState<{operation:'move'|'copy';files:Item[]}>();
  const [sharingId,setSharingId]=useState<string>();
  const [dialog,setDialog]=useState<{kind:'folder'|'rename';item?:Item}>(),[name,setName]=useState('');
  const fileInput=useRef<HTMLInputElement>(null),folderInput=useRef<HTMLInputElement>(null);
  const [replacing,setReplacing]=useState<{file:Item;upload?:File}>();
  const [history,setHistory]=useState<{file:Item;versions:{version:number;name:string;size:number;sha256:string;parseStatus:string;createdAt:string}[]}>();
  const [progress,setProgress]=useState<number>();
  const uploadController=useRef<AbortController|null>(null);
  const [uploadState,setUploadState]=useState<'uploading'|'cancelling'|'cancelled'>();
  const [uploadError,setUploadError]=useState('');
  useEffect(()=>()=>uploadController.current?.abort(),[]);
  const cancelUpload=()=>{
    if(!uploadController.current)return;
    setUploadState('cancelling');
    uploadController.current.abort();
  };
  const [selected,setSelected]=useState<string[]>([]),[deleting,setDeleting]=useState<Item[]>(),[trash,setTrash]=useState<TrashItem[]>();
  const [purging,setPurging]=useState<{files:TrashItem[];all:boolean}>(),[trashSelected,setTrashSelected]=useState<string[]>([]);
  const [failed,setFailed]=useState<File[]>([]);
  useEffect(() => {
    setData(undefined);
    setSelected([]);
    setOrganizing(undefined);
    setError('');
  }, [scope, parentId, authorization?.userId]);
  useEffect(() => {
    let active = true;
    void get<NonNullable<typeof data>>('/personal-files?' + new URLSearchParams({scope, ...(parentId ? {parentId} : {})}))
      .then(result => {
        if (!active) return;
        setData(result);
        setSelected(ids => ids.filter(id => result.items.some(item => item.id === id && item.level >= 3)));
        setError('');
      })
      .catch(e => {
        if (!active) return;
        if (!isTransientRequestError(e)) {
          setData(undefined);
          setSelected([]);
        }
        setError(errorMessage(e));
      });
    return () => { active = false; };
  }, [scope, parentId, revision, authorization?.userId]);
  const refresh=useCallback(()=>bump(n=>n+1),[]);
  const selectedItems=(data?.items??[]).filter(i=>selected.includes(i.id));
  const canOrganize=scope==='mine'&&selectedItems.length>0&&selectedItems.every(i=>i.ownerId===authorization?.userId);
  const upload=async(files:FileList|File[]|null)=>{
    if(!files?.length||uploadController.current)return;
    const controller=new AbortController();
    uploadController.current=controller;
    const {signal}=controller;
    const batch=Array.from(files);
    const total=batch.reduce((sum,file)=>sum+Math.max(file.size,1),0);
    let completed=0,uploaded=0;
    const failures:File[]=[],folders=new Map<string,string>();
    setBusy(true);setError('');setUploadError('');setUploadState('uploading');setProgress(0);setFailed([]);
    try{
      for(const f of batch){
        signal.throwIfAborted();
        let destination=parentId;
        const parts=f.webkitRelativePath?.split('/').slice(0,-1)??[];
        let key='';
        for(const part of parts){
          signal.throwIfAborted();
          key+='/'+part;
          if(!folders.has(key)){
            const folder=await post<{id:string}>('/personal-files',{name:part,kind:'FOLDER',parentId:destination??null},undefined,undefined,signal);
            folders.set(key,folder.id);
          }
          destination=folders.get(key);
        }
        let transferred=0;
        try{
          await uploadFile(f,{parentId:destination},offset=>{
            transferred=Math.max(transferred,Math.min(offset,f.size));
            setProgress(Math.min(99,Math.floor((uploaded+transferred)/total*100)));
          },signal);
          completed++;
          transferred=Math.max(f.size,1);
        }catch{signal.throwIfAborted();failures.push(f);}
        uploaded+=transferred;
        setProgress(Math.min(99,Math.floor(uploaded/total*100)));
      }
      signal.throwIfAborted();
      setUploadState(undefined);
      if(failures.length)setUploadError('已上传'+completed+'个文件，'+failures.length+'个上传失败，请重试。');
      else{setProgress(100);message.success('上传完成');}
    }catch(e){
      if(signal.aborted)setUploadState('cancelled');
      else{setUploadState(undefined);setUploadError('已完成'+completed+'个文件，其余未上传：'+errorMessage(e));}
    }
    finally{
      uploadController.current=null;
      setFailed(failures);setBusy(false);refresh();
      if(fileInput.current)fileInput.current.value='';
      if(folderInput.current)folderInput.current.value='';
    }
  };
  return <section className="personal-files-panel" aria-label="个人文件">
    <div className="personal-files-heading"><h2>{scope==='shared'?'共享给我的文件':'我的文件'}</h2><Popover trigger="click" content={<p style={{maxWidth:280}}>个人文件独立于工作区。文件夹大小为当前可见文件合计；历史版本和回收站占用可在存储管理查看。</p>}><Button type="text" size="small">文件范围说明</Button></Popover></div>
    {error&&<Alert type="error" title={error}/>}<nav className="personal-files-path" aria-label="文件路径"><Button size="small" type="text" onClick={()=>setParent(undefined)}>文件根目录</Button>{data?.path.map(p=><span key={p.id}> / <Button size="small" type="link" onClick={()=>setParent(p.id)}>{p.name}</Button></span>)}</nav><Space wrap className="personal-files-toolbar">
      {data?.canUpload&&<><Button type="primary" loading={busy} onClick={()=>fileInput.current?.click()}>上传文件</Button><Button disabled={busy} onClick={()=>folderInput.current?.click()}>上传文件夹</Button><Button disabled={busy} onClick={()=>{setName('');setDialog({kind:'folder'});}}>新建文件夹</Button></>}
      <Button disabled={busy} onClick={refresh}>刷新文件</Button>
      {scope==='mine'&&<Button disabled={busy} onClick={()=>void get<{items:NonNullable<typeof trash>}>('/personal-files/trash').then(r=>{setTrash(r.items);setTrashSelected([]);}).catch(e=>message.error(errorMessage(e)))}>回收站</Button>}
    </Space>
    {selected.length>0&&<div className="personal-files-selection" role="region" aria-label="已选文件操作"><strong>已选 {selected.length} 项</strong>      {scope==='mine'&&<><Button disabled={busy||!canOrganize} onClick={()=>setOrganizing({operation:'move',files:selectedItems})}>移动所选</Button><Button disabled={busy||!canOrganize} onClick={()=>setOrganizing({operation:'copy',files:selectedItems})}>复制所选</Button></>}
      <Button danger disabled={busy||!selected.length} onClick={()=>setDeleting((data?.items??[]).filter(i=>selected.includes(i.id)))}>删除所选（{selected.length}）</Button>
<Button type="text" disabled={busy} onClick={()=>setSelected([])}>取消选择</Button></div>}
    <input hidden type="file" multiple ref={fileInput} onChange={e=>void upload(e.target.files)}/><input hidden type="file" multiple {...{webkitdirectory:''}} ref={folderInput} onChange={e=>void upload(e.target.files)}/>
    {progress!==undefined&&<p role="progressbar" aria-label="总上传进度" aria-valuemin={0} aria-valuemax={100} aria-valuenow={progress}>总上传进度：{progress}%</p>}
    {(uploadState==='uploading'||uploadState==='cancelling')&&<Button disabled={uploadState==='cancelling'} onClick={cancelUpload}>{uploadState==='cancelling'?'正在取消…':'取消上传'}</Button>}
    {uploadState==='cancelled'&&<p role="status">上传已取消，已保存的文件保留。</p>}
    {uploadError&&<Alert type="error" title={uploadError}/>}
    {failed.length>0&&<Button disabled={busy} onClick={()=>void upload(failed)}>重试失败文件（续传）</Button>}
    <ResizableTable<Item> columnWidthsKey={`personal-files:${authorization?.userId??'anonymous'}:${scope}`} style={{marginTop:12}} rowKey="id" dataSource={data?.items??[]} pagination={{pageSize:10}} rowSelection={{columnWidth:48,selectedRowKeys:selected,onChange:keys=>setSelected(keys.map(String)),getCheckboxProps:r=>({disabled:busy||r.level<3})}} columns={[
      {title:'文件名称',dataIndex:'name',width:320,render:(_,r)=>r.kind==='FOLDER'?<Button type="link" style={{maxWidth:'100%',whiteSpace:'normal',height:'auto',overflowWrap:'anywhere',textAlign:'left'}} onClick={()=>setParent(r.id)}>📁 {r.name}</Button>:<FilePreviewButton link url={versionUrl(r.id,r.contentVersion)} name={r.name}>{r.name}</FilePreviewButton>},
      {title:'分享状态',key:'sharingState',width:scope==='shared'?220:150,render:(_,r)=>scope==='shared'&&r.sharingSources?.length?<Popover trigger="click" title="共享来源" content={<div style={{maxWidth:320,overflowWrap:'anywhere'}}>{r.sharingSources.map((source,index)=><div key={source.sourceId+':'+index} style={{marginBottom:8}}><div>{source.attribution==='sharer'?'分享人：':'文件所有者：'}{source.sharedBy}</div><small>{source.inherited?'通过文件夹：':'直接共享：'}{source.sourceName}</small></div>)}</div>}><Button type="link" size="small" style={{...sharingStatusStyle,maxWidth:'100%',whiteSpace:'normal',textAlign:'left',overflowWrap:'anywhere'}} aria-label={r.name+'的共享来源'}>{[...new Set(r.sharingSources.map(source=>(source.attribution==='sharer'?'来自 ':'所有者：')+source.sharedBy))].join('、')}</Button></Popover>:r.level>=3?<Button size="small" type="link" style={sharingStatusStyle} aria-label={r.name+'的分享管理'} onClick={()=>setSharingId(r.id)}>{r.sharingState==='inherited'?'继承文件夹分享':r.sharingState==='direct'?'已分享':'未分享'}</Button>:<small style={sharingStatusStyle}>{r.sharingState==='inherited'?'继承文件夹分享':r.sharingState==='direct'?'已分享':'未分享'}</small>},
      {title:'权限',key:'permission',width:90,render:(_,r)=>['无权限','只读','编辑','管理'][r.level]},
      {title:'大小',key:'size',width:120,align:'right',render:(_,r)=>formatFileSize(r.size)},
      {title:'操作',key:'actions',width:242,render:(_,r)=><Space wrap>
        {r.kind==='FILE'&&<FilePreviewButton url={versionUrl(r.id,r.contentVersion)} name={r.name}/>}
        {r.kind==='FILE'&&<Button onClick={()=>void downloadVersion(r.id,r.contentVersion,r.name).catch(e=>message.error(errorMessage(e)))}>下载</Button>}
        {scope==='shared'&&r.ownerId&&r.ownerId!==authorization?.userId&&<Button disabled={busy} onClick={()=>setLeaving(r)}>退出共享</Button>}
        {(r.kind==='FOLDER'||r.level>=2||(r.kind==='FILE'&&r.contentVersion>1))&&<Dropdown trigger={['click']} menu={{items:[
          ...(r.kind==='FOLDER'?[{key:'download',label:downloading===r.id?'正在打包…':'下载压缩包',disabled:!!downloading}]:[]),
          ...(scope==='mine'&&r.ownerId===authorization?.userId?[{key:'move',label:'移动到'},{key:'copy',label:'复制到'}]:[]),
          ...(r.kind==='FILE'&&r.level>=2?[{key:'update',label:'更新文件'}]:[]),
          ...(r.kind==='FILE'&&r.contentVersion>1?[{key:'history',label:'历史版本'}]:[]),
          ...(r.level>=2?[{key:'rename',label:'重命名'}]:[]),
          ...(r.level>=3?[{key:'share',label:'分享管理'}]:[]),
          ...(r.level>=3?[{key:'delete',label:'删除',danger:true}]:[]),
        ],onClick:({key})=>{
          if(key==='move'||key==='copy')setOrganizing({operation:key,files:[r]});
          if(key==='download'){setDownloading(r.id);void downloadFolder(r.id,r.name).catch(e=>message.error(errorMessage(e))).finally(()=>setDownloading(undefined));}
          if(key==='update')setReplacing({file:r});
          if(key==='history')void get<NonNullable<typeof history>['versions']>('/personal-files/'+r.id+'/versions').then(versions=>setHistory({file:r,versions})).catch(e=>message.error(errorMessage(e)));
          if(key==='rename'){setName(r.name);setDialog({kind:'rename',item:r});}
          if(key==='share')setSharingId(r.id);
          if(key==='delete')setDeleting([r]);
        }}}><Button disabled={busy} loading={downloading===r.id} aria-label={r.name+'的更多操作'}>更多</Button></Dropdown>}
      </Space>},
    ]}/>
    <Modal title="确认退出共享" open={!!leaving} confirmLoading={busy} closable={!busy} maskClosable={!busy} keyboard={!busy} cancelButtonProps={{disabled:busy}} okText="退出共享" cancelText="取消" onCancel={()=>{if(!busy)setLeaving(undefined);}} onOk={async()=>{
      if(!leaving||busy)return;setBusy(true);
      try{await post('/personal-files/'+leaving.id+'/leave-share',{version:leaving.version});setLeaving(undefined);setData(undefined);setSelected([]);setHistory(undefined);refresh();message.success('已退出共享');}
      catch(e){message.error(errorMessage(e));}finally{setBusy(false);}
    }}><p>退出“{leaving?.name}”后，你将无法再查看或下载{leaving?.kind==='FOLDER'?'该文件夹及其下级内容':'该文件'}。原文件和其他人的访问不受影响。</p><p>如需重新访问，请联系文件所有者重新分享。</p></Modal>
    <Modal title="确认删除文件或文件夹" open={!!deleting} confirmLoading={busy} onCancel={()=>setDeleting(undefined)} okText="移入回收站" onOk={async()=>{if(!deleting?.length||busy)return;setBusy(true);try{await post('/personal-files/delete',{files:deleting.map(({id,version})=>({id,version}))});setDeleting(undefined);setHistory(undefined);setSelected([]);refresh();message.success('所选内容已移入所有者的回收站');}catch(e){message.error(errorMessage(e));if([403,409].includes(errorStatus(e)??0)){setDeleting(undefined);refresh();}}finally{setBusy(false);}}}><p>将删除以下 {deleting?.length} 项。文件夹会连同下级内容一起移入回收站，恢复文件夹时一并恢复。共享访问及任务材料读取将失效，正在引用这些材料的 AI 任务可能中断；已发布的知识快照与正式归档不受影响。文件所有者可从回收站恢复。</p><ul>{deleting?.map(f=><li key={f.id}>{f.name}</li>)}</ul></Modal>
    <Drawer title="我的文件回收站" open={!!trash} onClose={()=>{if(!busy)setTrash(undefined);}} width={620}><p>文件和文件夹可恢复到原目录，并沿用原有分享权限。彻底删除文件夹会删除其全部下级内容（含已删除的子项）和历史版本，无法恢复。</p>
      <Space wrap style={{marginBottom:12}}>
        <Button danger disabled={busy||!trashSelected.length} onClick={()=>setPurging({files:(trash??[]).filter(f=>trashSelected.includes(f.id)),all:false})}>彻底删除所选（{trashSelected.length}）</Button>
        <Button danger disabled={busy||!trash?.length} onClick={async()=>{setBusy(true);try{const {items}=await get<{items:TrashItem[]}>('/personal-files/trash');setTrash(items);setTrashSelected([]);if(items.length)setPurging({files:items,all:true});else message.info('回收站已为空');}catch(e){message.error(errorMessage(e));}finally{setBusy(false);}}}>清空回收站</Button>
      </Space>
      <ResizableTable rowKey="id" dataSource={trash} rowSelection={{selectedRowKeys:trashSelected,onChange:keys=>setTrashSelected(keys.map(String)),getCheckboxProps:()=>({disabled:busy})}} columns={[{title:'文件名称',dataIndex:'name'},{title:'操作',render:(_,r)=><Space wrap><Button disabled={busy||r.purging} onClick={async()=>{setBusy(true);try{await post('/personal-files/'+r.id+'/restore',{version:r.version});setTrash(p=>p?.filter(i=>i.id!==r.id));setTrashSelected(p=>p.filter(id=>id!==r.id));refresh();message.success('文件已恢复');}catch(e){message.error(errorMessage(e));}finally{setBusy(false);}}}>恢复</Button><Button danger disabled={busy} onClick={()=>setPurging({files:[r],all:false})}>{r.purging?'重试彻底删除':'彻底删除'}</Button>{r.purging&&<span>清理未完成，无法恢复</span>}</Space>}]}/>
    </Drawer>
    <Modal title={purging?.all?'确认清空回收站':'确认彻底删除'} open={!!purging} confirmLoading={busy} closable={!busy} maskClosable={!busy} keyboard={!busy} cancelButtonProps={{disabled:busy}} okButtonProps={{danger:true}} okText={purging?.all?'确认清空回收站':'彻底删除'} cancelText="取消" onCancel={()=>{if(!busy)setPurging(undefined);}} onOk={async()=>{
      if(!purging?.files.length||busy)return;setBusy(true);
      try{
        const result=await post<{count:number;failed:string[]}>('/personal-files/purge',{files:purging.files.map(({id,version})=>({id,version}))});
        setTrash(p=>p?.filter(i=>!purging.files.some(f=>f.id===i.id)||result.failed.includes(i.id)));setPurging(undefined);setTrashSelected(result.failed);refresh();
        if(result.failed.length)message.warning('已彻底删除 '+result.count+' 个文件，'+result.failed.length+' 个清理未完成，可重试');else message.success('已彻底删除 '+result.count+' 个文件及其全部历史版本');
      }catch(e){message.error(errorMessage(e));setPurging(undefined);setTrashSelected([]);}
      finally{try{setTrash((await get<{items:TrashItem[]}>('/personal-files/trash')).items);}catch{message.error('回收站刷新失败，请重新打开后重试');}setBusy(false);}
    }}><p>{purging?.all?'将清空本次确认的回收站文件':'将彻底删除所选文件'}，共 {purging?.files.length??0} 个：</p><ul>{purging?.files.slice(0,20).map(f=><li key={f.id}>{f.name}</li>)}</ul>{(purging?.files.length??0)>20&&<p>其余 {(purging?.files.length??0)-20} 个文件也将删除。</p>}<Alert type="warning" showIcon title="所选文件、文件夹的全部下级内容及历史版本将被永久删除，无法恢复。"/><p>共享用户和 AI 任务将无法再读取这些文件。已单独保存的知识库副本和正式归档文件不受影响。确认后新移入回收站的文件不包含在本次删除范围内。</p></Modal>
    <Drawer title={'历史版本 · '+(history?.file.name??'')} open={!!history} onClose={()=>setHistory(undefined)} width={620}><p>更新文件会保留旧版本。已有 AI 任务和已投稿知识继续使用当时选定的版本。</p>{history?.versions.map((v,index)=><section key={v.version} style={{marginBottom:20,paddingBottom:16,borderBottom:'1px solid #e5e8ee'}}><h3>版本 {v.version}{index===0?'（最新）':''}</h3><p>{v.name} · {formatFileSize(v.size)}</p><p>保存于：{new Date(v.createdAt).toLocaleString('zh-CN',{hour12:false})}</p><FilePreviewButton url={versionUrl(history.file.id,v.version)} name={v.name}>预览此版本</FilePreviewButton> <Button onClick={()=>void downloadVersion(history.file.id,v.version,v.name).catch(e=>message.error(errorMessage(e)))}>下载此版本</Button><details style={{marginTop:12}}><summary style={{cursor:'pointer'}}>技术信息</summary><p style={{overflowWrap:'anywhere'}}>文件校验码（SHA-256）：{v.sha256}</p><p>解析状态：{v.parseStatus==='PARSED'?'已解析':'待任务处理'}；模型可读性由任务工具确认。</p></details></section>)}</Drawer>
    <Modal title="更新文件" open={!!replacing} destroyOnHidden confirmLoading={busy} closable={!busy} maskClosable={!busy} keyboard={!busy} cancelButtonProps={{disabled:busy}} okButtonProps={{disabled:!replacing?.upload}} okText="确认更新" cancelText="取消" onCancel={()=>{if(!busy)setReplacing(undefined);}} onOk={async()=>{
      if(!replacing?.upload||uploadController.current)return;const {file,upload:next}=replacing;const controller=new AbortController();uploadController.current=controller;setBusy(true);setProgress(0);setUploadError('');setUploadState('uploading');
      try{await uploadFile(next,{fileId:file.id,version:file.version},offset=>setProgress(Math.min(99,Math.floor(offset/Math.max(next.size,1)*100))),controller.signal);setProgress(100);setUploadState(undefined);message.success('文件已更新，旧版本和分享权限已保留');setReplacing(undefined);refresh();}
      catch(e){if(controller.signal.aborted)setUploadState('cancelled');else{setUploadState(undefined);message.error(errorMessage(e));}}finally{uploadController.current=null;setBusy(false);refresh();}
    }}>{(uploadState==='uploading'||uploadState==='cancelling')&&<Space><span>总上传进度：{progress}%</span><Button disabled={uploadState==='cancelling'} onClick={cancelUpload}>{uploadState==='cancelling'?'正在取消…':'取消上传'}</Button></Space>}{uploadState==='cancelled'&&<p role="status">上传已取消，已保存的文件保留。</p>}<p>正在更新：{replacing?.file.name}</p><Alert type="info" title="旧版本会保留，已有 AI 任务和已投稿知识不会自动改用新版。原有分享权限保持不变。"/><p>请选择同一份材料的修订文件；不同材料请使用“上传文件”。</p><label>选择修订文件<input type="file" disabled={busy} style={{display:'block',marginTop:8,maxWidth:'100%'}} onChange={e=>{const upload=e.target.files?.[0];setReplacing(p=>p&&({...p,upload}));}}/></label>{replacing?.upload&&<p>待更新文件：{replacing.upload.name} · {formatFileSize(replacing.upload.size)}</p>}</Modal>
    <Modal title={dialog?.kind==='folder'?'新建文件夹':'重命名'} open={!!dialog} confirmLoading={busy} onCancel={()=>setDialog(undefined)} onOk={async()=>{if(!dialog)return;setBusy(true);try{if(dialog.kind==='folder')await post('/personal-files',{name,kind:'FOLDER',parentId:parentId??null});else await patch('/personal-files/'+dialog.item!.id,{name,version:dialog.item!.version});setDialog(undefined);refresh();}catch(e){message.error(errorMessage(e));}finally{setBusy(false);}}}><Input aria-label="文件名称" value={name} onChange={e=>setName(e.target.value)} maxLength={150}/></Modal>
    {organizing&&<FileOrganizer key={authorization?.userId} {...organizing} onClose={()=>setOrganizing(undefined)} onDone={()=>{setOrganizing(undefined);setSelected([]);refresh();message.success('整理完成');}}/>}
    {sharingId&&<FileSharing fileId={sharingId} onClose={()=>setSharingId(undefined)} onChanged={refresh}/>}
  </section>;
}
