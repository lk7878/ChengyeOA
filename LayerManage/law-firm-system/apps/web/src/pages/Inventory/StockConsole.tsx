import { useAuthStore } from '@/stores/authStore';
import { itemOption, itemSearch, supplyKinds, supplyLabel } from '@/pages/Inventory/item-option';
import './stock-console.css';
import Table from '@/components/ResizableTable';
import { useEffect, useState } from 'react';
import { Alert, Button, Checkbox, DatePicker, Form, Input, InputNumber, Select, Space, Tabs, Tag } from 'antd';
import { useNavigate, useSearchParams } from 'react-router';
import dayjs from 'dayjs';
import Modal from '@/components/DraggableModal';
import { get, post, errorText, type Values } from '../approvals/visual/api';
interface Item {version:number;kind:string;minimumStock?:number;opening?:string;customVersion?:string;manufacturer?:string;designReference?:string;id:string;code:string;name:string;specification:string;unit:string;stock:string;received?:string;issued?:string;surplus?:string;shortage?:string}
interface Doc {id:string;number:string;kind:string;status:string;version:number;amount:string;supplier:string;reason:string;reviewNote?:string;workflowId?:string;canReview:boolean;lines:Array<Record<string,string>>}
interface Movement {itemKind:string;id:string;documentNo:string;itemName:string;itemSpecification:string;unit:string;quantity:string;beforeStock:string;afterStock:string;action:string;employeeName:string;occurredAt:string;reason:string}
interface Data {buyers?:Array<{id:string;name:string}>;defaultClaimantId?:string;items:Item[];documents:Doc[];movements:Movement[];canReceive:boolean;canCount:boolean;canManage:boolean}
const stateNames:Record<string,string>={POSTED:'已入库',PENDING:'待审核',APPROVED:'已审核调账',REJECTED:'已驳回'};
type ItemFields = Pick<Item, 'kind' | 'minimumStock' | 'customVersion' | 'manufacturer' | 'designReference' | 'name' | 'specification' | 'unit'>;

function ItemDialog({base, receiving, onClose, onCreated}: {
 base: string; receiving: boolean; onClose: () => void; onCreated: (item: Item) => void;
}) {
 const [form] = Form.useForm<ItemFields>();
 const kind=Form.useWatch('kind',form);
 const [saving, setSaving] = useState(false);
 const [failure, setFailure] = useState('');
 const [requestKey] = useState(() => crypto.randomUUID());
 const save = async (fields: ItemFields) => {
  if (saving) return;
  setSaving(true);
  setFailure('');
  try {
   const item = await post<Item>('/stock/' + base + '/items', fields, requestKey);
   onCreated(item);
  } catch (e) {
   setFailure(errorText(e));
   setSaving(false);
  }
 };
 return <Modal open width={480} title="新建物品档案" onCancel={() => !saving && onClose()}
   onOk={() => form.submit()} confirmLoading={saving} cancelText="取消"
   okText={receiving ? '建档并选用' : '保存档案'}>
  <p>{receiving ? '建档后自动选入本次采购单，确认入库后才会增加库存。' : '新物品的初始库存为 0，收到实物后请办理采购入库。'}</p>
  {failure && <Alert type="error" showIcon title={failure} />}
  <Form form={form} layout="vertical" initialValues={{kind:'OFFICE',minimumStock:0}} onFinish={save} disabled={saving}>
   <Form.Item label="物品类别" name="kind" rules={[{required:true}]}><Select options={supplyKinds}/></Form.Item>
   {kind==='CUSTOMIZED'&&<>
     <Form.Item name="customVersion" label="定制版本" preserve={false}><Input maxLength={100} placeholder="不同版本分库存放时，请将版本写入规格"/></Form.Item>
     <Form.Item name="manufacturer" label="制作厂家" preserve={false}><Input maxLength={100}/></Form.Item>
     <Form.Item name="designReference" label="设计稿资料链接" preserve={false}><Input maxLength={500} placeholder="粘贴承业空间文件链接，沿用原文件权限"/></Form.Item>
   </>}
   <Form.Item name="minimumStock" label="库存预警数量"><InputNumber min={0} precision={3}/></Form.Item>
   {(['name','specification','unit'] as const).map((field,i) => {
    const label = ['物品名称','规格','计量单位'][i];
    return <Form.Item key={field} name={field} label={label}
      rules={[{required:true, whitespace:true, message:'请填写' + label}]}>
     <Input autoFocus={i===0} maxLength={field==='unit' ? 30 : 200} placeholder={['例如：打印纸','例如：A4，70g，500张','例如：包'][i]} />
    </Form.Item>;
   })}
  </Form>
 </Modal>;
}

export default function StockConsole(){
 const account = useAuthStore(state => state.userInfo?.id) ?? 'anonymous';
 const navigate=useNavigate(),[params,setParams]=useSearchParams();
 const [bases,setBases]=useState<Array<{id:string;name:string}>>([]),[data,setData]=useState<Data>(),[revision,setRevision]=useState(0),[error,setError]=useState(''),[busy,setBusy]=useState(false),[tab,setTab]=useState('items');
 const [mode,setMode]=useState(''),[values,setValues]=useState<Values>({}),[lines,setLines]=useState<Values[]>([]),[selected,setSelected]=useState<Doc>(),[key,setKey]=useState(crypto.randomUUID());
 const base=params.get('base')??'';
 const [category,setCategory]=useState<string>();
 const [creatingItem,setCreatingItem]=useState(false);
 const itemCreated = (item: Item) => {
  setCategory(undefined);
  setCreatingItem(false);
  if (mode !== 'RECEIPT') {
   setRevision(r => r+1);
   return;
  }
  setData(current => current && {...current, items:[...current.items, item]});
  setLines(current => {
   const empty = current.findIndex(line => !line.itemId);
   if (empty === -1) return [...current, {itemId:item.id}];
   return current.map((line,i) => i === empty ? {...line, itemId:item.id} : line);
  });
  setError('');
 };
 useEffect(()=>{let active=true;get<Array<{id:string;name:string}>>('/stock/bases').then(v=>{if(active){setBases(v);if(!base&&v[0])setParams({base:v[0].id},{replace:true})}}).catch(e=>{if(active)setError(errorText(e))});return()=>{active=false}},[base,setParams]);
 useEffect(()=>{if(!base)return;let active=true;setData(undefined);get<Data>('/stock/'+base).then(v=>{if(active){setData(v);setError('')}}).catch(e=>{if(active)setError(errorText(e))});return()=>{active=false}},[base,revision]);
 const open=(type:string)=>{setMode(type);setValues({occurredAt:dayjs().format('YYYY-MM-DD'),claimantId:data?.defaultClaimantId});setLines([{}]);setKey(crypto.randomUUID());setError('')};
 const submit=async()=>{setBusy(true);setError('');try{
  if(mode==='REVIEW')await post('/stock/documents/'+selected!.id+'/review',{version:selected!.version,...values},key);
  else await post('/stock/'+base+'/documents',{...values,kind:mode,lines},key);
  setMode('');setSelected(undefined);setRevision(r=>r+1);
 }catch(e){setError(errorText(e))}finally{setBusy(false)}};
 const product=(id:unknown)=>data?.items.find(i=>i.id===id);
 return <main className="unified-area-page stock-console">
  <h1>耗材库存管理</h1>
  <Alert showIcon type="info" title="采购入库 → 关联报销；申领审批 → 实际发放；盘点 → 差异审核 → 调整库存" description="库存按物品编码、规格及单位分别核算。已过账流水只读；盘点差异审核通过后调整库存。历史表格保留查询，领用统计以实际出库流水为准。"/>
  {error&&<Alert type="error" showIcon title={error}/>}
  <Space wrap style={{margin:'16px 0'}}><Select aria-label="库存工作表" style={{minWidth:230}} value={base||undefined} options={bases.map(b=>({label:b.name,value:b.id}))} onChange={id=>setParams({base:id})}/><Button onClick={()=>setRevision(r=>r+1)}>刷新库存</Button><Button onClick={()=>navigate('/office-operations')}>申领与报销</Button><Button onClick={()=>navigate('/inventory/items?worksheets=1')}>查看库存与历史工作表</Button><Button onClick={()=>navigate(category==='CUSTOMIZED'?'/inventory/customized-statistics':category==='OFFICE'?'/inventory/office-statistics':'/inventory/dashboard')}>{category?'领用统计':'领用仪表盘'}</Button></Space>
  {!bases.length&&<Alert type="warning" title="暂无可完整访问的统一库存台账，请联系管理员核对台账授权。"/>}
  <Space wrap style={{marginBottom:16}}>
    <Select aria-label="物品类别筛选" placeholder="全部类别" allowClear style={{width:145}} options={supplyKinds} value={category} onChange={setCategory}/>
    {data?.canManage&&<Button onClick={()=>setCreatingItem(true)}>新建物品档案</Button>}{data?.canReceive&&<Button type="primary" onClick={()=>open('RECEIPT')}>采购入库</Button>}{data?.canCount&&<Button onClick={()=>open('COUNT')}>提交盘点</Button>}</Space>
  <Tabs activeKey={tab} onChange={setTab}
    tabBarExtraContent={<span className="stock-resize-hint">拖动表头右边线调列宽，拖动首列下边线调行高，双击复原</span>} items={[{key:'items',label:'当前库存'},{key:'documents',label:'入库单与盘点审核'},{key:'movements',label:'库存流水'}]}/>
  {tab==='items'&&<>
    <p>库存数量＝期初库存＋采购入库－实际领用＋盘盈－盘亏。仅计入审核通过的盘点差异。</p>
    <Table<Item> columnWidthsKey={`stock:${account}:${base}:items`} rowKey="id" dataSource={data?.items.filter(i=>!category||i.kind===category)??[]} scroll={{x:1640}} columns={[
      {title:'物品名称',dataIndex:'name',width:150},
      {title:'物品类别',dataIndex:'kind',width:112,render:supplyLabel},
      {title:'期初库存',dataIndex:'opening',width:100,align:'right',render:v=>v??'0'},
      {title:'规格',dataIndex:'specification',width:105},
      {title:'单位',dataIndex:'unit',width:75},
      {title:'采购入库',dataIndex:'received',width:105,align:'right',render:v=>v??'—'},
      {title:'实际领用',dataIndex:'issued',width:105,align:'right',render:v=>v??'—'},
      {title:'盘盈',dataIndex:'surplus',width:80,align:'right',render:v=>v??'—'},
      {title:'盘亏',dataIndex:'shortage',width:80,align:'right',render:v=>v??'—'},
      {title:'库存数量',dataIndex:'stock',width:110,align:'right',render:(v,r)=><Tag color={Number(v)<=Number(r.minimumStock)?'red':'blue'}>{v}{Number(v)<=Number(r.minimumStock)?' 预警':''}</Tag>},
      {title:'预警数量',dataIndex:'minimumStock',width:100},
      {title:'定制版本',dataIndex:'customVersion',width:120},
      {title:'制作厂家',dataIndex:'manufacturer',width:140},
      {title:'设计稿资料链接',dataIndex:'designReference',width:180,ellipsis:true},
      {title:'物品编码',dataIndex:'code',width:230,ellipsis:true,render:code=><span title={code}>{code}</span>},
    ]}/>
  </>}
  {tab==='documents'&&<><p>显示最近 200 张单据。同一笔采购分批入库时，请指定同一位采购经办人。经办人可在“申领与报销”中合并报销多张入库单，每张仅限一次。</p><Table<Doc> columnWidthsKey={`stock:${account}:${base}:documents`} rowKey="id" dataSource={data?.documents.filter(d=>!category||d.lines.some(l=>(l.itemKind??'OFFICE')===category))??[]} scroll={{x:1050}} columns={[{title:'单号',dataIndex:'number'},{title:'类型',render:(_,r)=>r.kind==='COUNT'?(r.lines[0]?.opening?'期初建账':'盘点'):'采购入库'},{title:'金额（元）',render:(_,r)=>r.kind==='RECEIPT'?r.amount:'—'},{title:'状态',render:(_,r)=>stateNames[r.status]??r.status},{title:'说明',dataIndex:'reason'},{title:'操作',render:(_,r)=><Space wrap><Button onClick={()=>{setSelected(r);setMode('DETAIL')}}>明细</Button>{r.workflowId&&<Button onClick={()=>navigate('/office-operations?workflow='+r.workflowId)}>报销办理</Button>}{r.canReview&&<Button onClick={()=>{setSelected(r);setValues({action:'APPROVE'});setMode('REVIEW');setKey(crypto.randomUUID())}}>审核盘点</Button>}</Space>}]}/></>}
  {tab==='movements'&&<><p>显示最近 500 条流水；盘点调整不计入员工领用数量。</p><Table<Movement> columnWidthsKey={`stock:${account}:${base}:movements`} rowKey="id" dataSource={data?.movements.filter(m=>!category||m.itemKind===category)??[]} scroll={{x:1100}} columns={[{title:'日期',render:(_,r)=>dayjs(r.occurredAt).format('YYYY-MM-DD')},{title:'物品类别',dataIndex:'itemKind',render:supplyLabel},{title:'物品',dataIndex:'itemName'},{title:'规格',dataIndex:'itemSpecification'},{title:'单位',dataIndex:'unit'},{title:'类型',render:(_,r)=>({OPENING:'期初建账',INBOUND:'入库',OUTBOUND:'领用出库',ADJUST:'盘点调整'}[r.action]??r.action)},{title:'变动数量',dataIndex:'quantity'},{title:'变动前',dataIndex:'beforeStock'},{title:'变动后',dataIndex:'afterStock'},{title:'领用人',dataIndex:'employeeName'},{title:'说明',dataIndex:'reason'}]}/></>}
  <Modal open={!!mode} width={900} title={{RECEIPT:'采购验收入库',COUNT:'提交实物盘点',REVIEW:'审核盘点差异',DETAIL:'单据明细'}[mode]} onCancel={()=>!busy&&!creatingItem&&setMode('')} onOk={submit} confirmLoading={busy} footer={mode==='DETAIL'?null:undefined} okText={mode==='COUNT'?'提交审核':'确认'} destroyOnHidden>
   {error&&<Alert type="error" title={error}/>}
   {(mode==='DETAIL'||mode==='REVIEW')&&selected&&<><p>{selected.lines[0]?.opening?'期初建账 · ':''}{selected.number} · {selected.reason}</p><Table rowKey="itemId" pagination={false} dataSource={selected.lines} columns={[{title:'类别',dataIndex:'itemKind',render:supplyLabel},{title:'物品',dataIndex:'name'},{title:'规格',dataIndex:'spec'},{title:'单位',dataIndex:'unit'},...(selected.kind==='COUNT'?[{title:'账面数量',dataIndex:'book'},{title:'实盘数量',dataIndex:'actual'},{title:'差异',dataIndex:'difference'}]:[{title:'入库数量',dataIndex:'quantity'},{title:'单价',dataIndex:'price'},{title:'金额',dataIndex:'amount'}])]}/>{selected.reviewNote&&<p>审核意见：{selected.reviewNote}</p>}</>}
   <Form layout="vertical">
    {mode==='REVIEW'&&<><Alert type="info" title="审核通过后按差异调整库存。若提交盘点后发生其他库存变动，请驳回并重新盘点。"/><Form.Item label="审核结果"><Select value={values.action as string} options={[{value:'APPROVE',label:'通过并调账'},{value:'REJECT',label:'驳回'}]} onChange={v=>setValues({...values,action:v})}/></Form.Item><Form.Item label="审核意见" required><Input.TextArea aria-label="审核意见" value={values.note as string} onChange={e=>setValues({...values,note:e.target.value})}/></Form.Item></>}
    {(mode==='RECEIPT'||mode==='COUNT')&&<>
     {mode==='COUNT'&&<Form.Item><Checkbox checked={values.opening===true} onChange={e=>{setValues({...values,opening:e.target.checked});setLines([{}])}}>期初建账（仅限无流水的新物品，审核通过后计入期初库存，不生成报销）</Checkbox></Form.Item>}
     <Form.Item label={mode==='COUNT'?'盘点日期':'验收入库日期'} required><DatePicker value={dayjs(String(values.occurredAt))} onChange={v=>setValues({...values,occurredAt:v?.format('YYYY-MM-DD')})}/></Form.Item>
     {mode==='RECEIPT'&&<Form.Item label="采购经办人（后续报销申请人）" required><Select value={values.claimantId as string} options={data?.buyers?.map(b=>({value:b.id,label:b.name}))} onChange={v=>setValues({...values,claimantId:v})}/></Form.Item>}
     {mode==='RECEIPT'&&<Form.Item label="供应商" required><Input aria-label="供应商" value={values.supplier as string} onChange={e=>setValues({...values,supplier:e.target.value})}/></Form.Item>}
     {lines.map((l,i)=><Space key={i} wrap style={{display:'flex',marginBottom:12}}><Select aria-label={'物品'+(i+1)} showSearch={itemSearch} style={{width:280,maxWidth:'100%'}} value={l.itemId as string} options={data?.items.filter(p=>!values.opening||p.version===1).map(p=>itemOption(p,p.id))} onChange={v=>setLines(lines.map((x,j)=>j===i?{itemId:v}:x))}/><span>账面：{product(l.itemId)?.stock??'—'}</span><InputNumber aria-label={mode==='COUNT'?'实盘数量':'入库数量'} placeholder={mode==='COUNT'?'实盘数量':'入库数量'} min={0} precision={3} value={l[mode==='COUNT'?'actual':'quantity'] as number} onChange={v=>setLines(lines.map((x,j)=>j===i?{...x,[mode==='COUNT'?'actual':'quantity']:v}:x))}/>{mode==='RECEIPT'&&<InputNumber aria-label="单价" placeholder="单价（元）" min={0} precision={2} value={l.price as number} onChange={v=>setLines(lines.map((x,j)=>j===i?{...x,price:v}:x))}/>}<Button onClick={()=>setLines(lines.filter((_,j)=>j!==i))}>移除</Button></Space>)}
     <Space wrap style={{marginBottom:16}}>
      <Button onClick={()=>setLines([...lines,{}])}>添加物品明细</Button>
      {mode==='RECEIPT'&&data?.canManage&&<Button type="link" disabled={busy}
        onClick={()=>setCreatingItem(true)}>找不到物品？新建物品档案</Button>}
     </Space>
     <Form.Item label={mode==='COUNT'?'盘点说明及差异原因':'采购用途 / 验收说明'} required><Input.TextArea value={values.reason as string} onChange={e=>setValues({...values,reason:e.target.value})}/></Form.Item>
    </>}
   </Form>
  </Modal>
  {creatingItem&&data?.canManage&&<ItemDialog base={base} receiving={mode==='RECEIPT'}
    onClose={()=>setCreatingItem(false)} onCreated={itemCreated}/>}
 </main>;
}
