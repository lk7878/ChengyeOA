import { useState } from 'react';
import { Alert, Button, Checkbox, Input, Space } from 'antd';
import FilePreviewButton from '@/features/files/FilePreviewButton';
import { authenticatedFetch, post } from '@/features/workspaces/api';
import { requestErrorMessage } from '@/api/errors';
import type { Instance } from './api';

export default function RegistrationContractReview({detail,onSaved}:{detail:Instance;onSaved:()=>void}) {
  const review=detail.contractReview!;
  const base='/registration-contracts/'+detail.id;
  const [amount,setAmount]=useState(String(detail.content.contractAmount ?? ''));
  const [selected,setSelected]=useState(review.requiresNewText ? [] : review.files.map(f=>f.id));
  const [files,setFiles]=useState<File[]>([]);
  const [busy,setBusy]=useState(false),[error,setError]=useState('');
  async function confirm() {
    setBusy(true);setError('');
    try {
      const attachments=await Promise.all(files.map(file=>new Promise((resolve,reject)=>{
        const reader=new FileReader(); reader.onerror=()=>reject(Error('读取合同失败'));
        reader.onload=()=>resolve({fileName:file.name,fileType:file.type||'application/octet-stream',category:'合同附件',base64:String(reader.result).split(',')[1]});
        reader.readAsDataURL(file);
      })));
      await post(base+'/confirm',{amount,fileIds:selected,attachments});
      onSaved();
    } catch(e){setError(requestErrorMessage(e));} finally {setBusy(false);}
  }
  const hasPrintedContract = Boolean(detail.registrationPrintFiles?.ids.length);
  const hasText = review.requiresNewText ? files.length > 0 : Boolean(selected.length || files.length || hasPrintedContract);
  return <section><h3>{review.requiresNewText ? '合同换版' : '补办用章'}</h3>
    {!hasPrintedContract && review.files.length===0 && <p>送审时尚未提交合同文本。</p>}
    {review.files.map(f=><div key={f.id}><Space>
      {review.canConfirm && <Checkbox aria-label={'选用'+f.fileName} checked={selected.includes(f.id)} onChange={e=>setSelected(ids=>e.target.checked?[...ids,f.id]:ids.filter(id=>id!==f.id))}/>}
      <FilePreviewButton name={f.fileName} url={'/api/v1'+base+'/files/'+f.id}>{f.fileName}</FilePreviewButton>
      <Button type="link" onClick={async()=>{try{const r=await authenticatedFetch('/api/v1'+base+'/files/'+f.id);if(!r.ok)throw Error('下载失败');const url=URL.createObjectURL(await r.blob());const a=document.createElement('a');a.href=url;a.download=f.fileName;a.click();setTimeout(()=>URL.revokeObjectURL(url),1000);}catch(e){setError(requestErrorMessage(e));}}}>下载</Button></Space></div>)}
    {review.canConfirm && <><label>确认合同金额（元）<Input value={amount} onChange={e=>setAmount(e.target.value)} /></label>
      <label>补传最终合同文本<input type="file" multiple onChange={e=>setFiles(Array.from(e.target.files??[]))}/></label>
      <Button type="primary" loading={busy} disabled={!amount.trim() || !hasText} onClick={confirm}>确认金额及最终文本，发起用章</Button></>}
    {error && <Alert type="error" title={error}/>}
  </section>;
}
