import { supplyLabel } from './item-option';
import Table from '@/components/ResizableTable';
import { useEffect, useState } from 'react';
import { Alert, Button, Input, Space } from 'antd';
import Modal from '@/components/DraggableModal';
import { get, post, errorText } from '../approvals/visual/api';
interface Count {id:string;number:string;version:number;reason:string;lines:Array<Record<string,string>>}
export default function StockReviewInbox({selectedId}:{selectedId?:string}) {
 const [rows,setRows]=useState<Count[]>([]),[selected,setSelected]=useState<Count>(),[note,setNote]=useState(''),[error,setError]=useState(''),[busy,setBusy]=useState(false),[revision,setRevision]=useState(0);
 useEffect(()=>{let live=true;get<Count[]>('/office/stock-counts').then(v=>{if(live){setRows(Array.isArray(v)?v:[]);setError('');if(selectedId&&Array.isArray(v))setSelected(v.find(r=>r.id===selectedId))}}).catch(e=>{if(live)setError(errorText(e))});return()=>{live=false}},[revision,selectedId]);
 const act=async(action:string)=>{if(!selected)return;setBusy(true);try{await post('/stock/documents/'+selected.id+'/review',{version:selected.version,action,note});setSelected(undefined);setNote('');setRevision(r=>r+1)}catch(e){setError(errorText(e))}finally{setBusy(false)}};
 if(!rows.length&&!error)return null;
 return <section style={{margin:'16px 0'}}><h2>待我审核的耗材盘点</h2>{error&&<Alert type="error" title={error}/>}<Table rowKey="id" dataSource={rows} columns={[{title:'盘点单号',dataIndex:'number'},{title:'说明',dataIndex:'reason'},{title:'操作',render:(_,r)=><Button onClick={()=>{setSelected(r);setNote('');setError('')}}>核对盘点差异</Button>}]}/>
 <Modal title="盘点差异审核" open={!!selected} onCancel={()=>!busy&&setSelected(undefined)} width={850} footer={<Space><Button loading={busy} onClick={()=>act('REJECT')}>驳回重新盘点</Button><Button type="primary" loading={busy} onClick={()=>act('APPROVE')}>通过并调整库存</Button></Space>}>
  {error&&<Alert type="error" title={error}/>}<p>{selected?.lines[0]?.opening?'期初建账 · ':''}{selected?.reason}</p><Table rowKey="itemId" pagination={false} dataSource={selected?.lines??[]} columns={[{title:'类别',dataIndex:'itemKind',render:supplyLabel},{title:'名称',dataIndex:'name'},{title:'规格',dataIndex:'spec'},{title:'单位',dataIndex:'unit'},{title:'账面数量',dataIndex:'book'},{title:'实盘数量',dataIndex:'actual'},{title:'差异',dataIndex:'difference'}]}/>
  <p>仅审核此盘点单；审核前若库存发生变化，系统会阻止调账，请驳回重新盘点。</p><Input.TextArea aria-label="盘点审核意见" placeholder="填写审核意见" value={note} onChange={e=>setNote(e.target.value)}/>
 </Modal></section>;
}
