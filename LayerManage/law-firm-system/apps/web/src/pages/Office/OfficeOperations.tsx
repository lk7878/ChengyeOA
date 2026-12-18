import { itemOption, itemSearch, supplyKinds, supplyLabel } from '@/pages/Inventory/item-option';
import Table from '@/components/ResizableTable';
import StockReviewInbox from '../Inventory/StockReviewInbox';
import { useEffect, useState } from 'react';
import { Alert, Button, DatePicker, Descriptions, Form, Input, InputNumber, Select, Space, Statistic, Tabs, Tag } from 'antd';
import dayjs from 'dayjs';
import { useAuthStore } from '@/stores/authStore';
import Modal from '@/components/DraggableModal';
import WorkflowForm from '../approvals/visual/WorkflowForm';
import { download, errorText, get, post, type FormField, type Values, type Option } from '../approvals/visual/api';
import { useNavigate, useSearchParams } from 'react-router';

type Kind = 'OFFICE_SUPPLIES' | 'REIMBURSEMENT';
const names: Record<Kind,string> = { OFFICE_SUPPLIES:'物品申领', REIMBURSEMENT:'日常报销' };
const states: Record<string,string> = {RETURNED:'退回待修改',PENDING:'审批中',APPROVED:'待发放',PARTIAL:'部分发放',COMPLETED:'已发放',REJECTED:'已驳回',WITHDRAWN:'已撤回'};
interface Row {officeCost?:string|null;customizedCost?:string|null;links:Array<{label:string;href:string}>;unpaidAmount:string;invoiceReceived:boolean;canRegisterInvoice:boolean;id:string;workflowId:string;kind:Kind;applicantName:string;organizationName:string;status:string;version:number;content:Values;fulfilled:Record<string,string>;requestedAmount:string;approvedAmount:string;paidAmount:string;approvedAt?:string;canExecute:boolean;events:Array<{id:string;kind:string;amount:string;occurredAt:string;payload:{received?:boolean;method?:string;account?:string;proofIds?:string[];quantities?:Record<string,string>;note?:string}}>}
function PaymentInfo({ request }: { request: Row }) {
  const { content, unpaidAmount } = request;
  return <Descriptions size="small" bordered column={{ xs: 1, sm: 2 }} title="付款信息"
    style={{ marginBottom: 16 }} styles={{ content: { overflowWrap: 'anywhere' } }}
    items={[
      { key: 'payee', label: '收款人', children: String(content.payee || '未填写') },
      { key: 'bank', label: '收款银行', children: String(content.bank || '未填写') },
      { key: 'account', label: '收款账号', children: String(content.account || '未填写') },
      { key: 'unpaid', label: '待付金额', children: unpaidAmount + ' 元' },
    ]} />;
}

interface Receipt {
  baseId: string;
  number: string;
  amount: string;
  reason: string;
  items: string[];
  occurredAt: string;
  supplier: string | null;
}

function receiptOptions(receipts: Receipt[]) {
  const choices = receipts.map(receipt => {
    const items = receipt.items;
    const summary = items.length > 2 ? items.slice(0, 2).join('、') + '等' + items.length + '项' : items.join('、');
    const label = (summary || receipt.reason) + ' · ' + Number(receipt.amount).toFixed(2) + ' 元';
    return { value: receipt.number, label, title: [dayjs(receipt.occurredAt).format('YYYY-MM-DD'), receipt.supplier, ...items].filter(Boolean).join(' · ') };
  });
  const labels = new Set<string>(), duplicates = new Set<string>();
  for (const { label } of choices) {
    if (labels.has(label)) duplicates.add(label);
    labels.add(label);
  }
  return choices.map((choice, i) => duplicates.has(choice.label)
    ? { ...choice, label: choice.label + ' · ' + dayjs(receipts[i].occurredAt).format('MM-DD') + ' #' + (i + 1) }
    : choice);
}

function receiptTotal(receipts: Receipt[]) {
  // Sum integer cents. The server verifies the sum again against the stored documents.
  return receipts.reduce((sum, r) => sum + Math.round(Number(r.amount) * 100), 0) / 100;
}

interface Policy {organizationId:string;reviewerId:string;suppliesBaseId?:string;expenseTableId?:string;version?:number;enabled?:boolean}
interface PolicyOptions {policies:Policy[];organizations:Option[];users:Option[];tables:Array<{id:string;name:string;baseId:string;inventoryKind:string;base:{name:string}}>}
const optionsFor = (rows:Option[]) => rows.map(r=>({value:r.id,label:r.name}));
export default function OfficeOperations() {
  const navigate=useNavigate();
  const hasPermission=useAuthStore(s=>s.hasPermission);
  const [params]=useSearchParams();
  const selectedRequest=params.get('request')??'', selectedWorkflow=params.get('workflow')??'';
  const [options,setOptions]=useState<{organizations:Option[];fields:Record<Kind,FormField[]>;admin:boolean;canApply:boolean;orgBases?:Record<string,string>;products?:Array<{kind:string;code:string;name:string;specification:string;unit:string;baseId:string}>;receipts?:Receipt[]}>();
  const [result,setResult]=useState<{rows:Row[];total:number;totals:Record<string,string>}>();
  const [issueStatus,setIssueStatus]=useState('');
  const [kind,setKind]=useState<Kind>(params.get('kind')==='REIMBURSEMENT'||(params.has('workflow')&&!params.has('kind'))?'REIMBURSEMENT':'OFFICE_SUPPLIES'),[page,setPage]=useState(1),[period,setPeriod]=useState<string[]>([]),[revision,setRevision]=useState(0);
  const [error,setError]=useState(''),[busy,setBusy]=useState(false),[applying,setApplying]=useState(false),[organizationId,setOrganizationId]=useState<string>();
  const [values,setValues]=useState<Values>({}),[executing,setExecuting]=useState<Row>(),[execution,setExecution]=useState<Values>({});
  const [history,setHistory]=useState<Row>(),[policyOptions,setPolicyOptions]=useState<PolicyOptions>(),[policy,setPolicy]=useState<Partial<Policy>>({});
  const [requestKey,setRequestKey]=useState(crypto.randomUUID());
  const stockBase=options?.orgBases?.[organizationId??''];
  const products=options?.products?.filter(p=>p.baseId===stockBase)??[];
  const receipts=options?.receipts?.filter(p=>p.baseId===stockBase)??[];
  const selected = (values.receiptNos as string[] | undefined) ?? [];
  const linked = kind === 'REIMBURSEMENT' && selected.length > 0;
  const fields = (options?.fields[kind] ?? []).filter(f =>
    !['approvedAmount', 'receiptNo', 'receiptLines'].includes(f.key) &&
    !(kind === 'OFFICE_SUPPLIES' && products.length && f.key === 'lines'));
  const changeReceipts = (numbers: string[]) => {
    const chosen = receipts.filter(r => numbers.includes(r.number));
    const reasonFor = (ids: string[]) => [...new Set(receipts.filter(r => ids.includes(r.number)).map(r => r.reason))].join('、').slice(0, 2000);
    const next = { ...values };
    if (!next.reason || next.reason === reasonFor(selected)) next.reason = reasonFor(numbers);
    if (chosen.length) {
      next.receiptNos = numbers;
      next.amount = receiptTotal(chosen);
      next.category ||= '办公费';
    } else {
      delete next.receiptNos;
      delete next.amount;
    }
    setValues(next);
  };
  const refresh=()=>setRevision(v=>v+1);
  useEffect(()=>{let live=true;get<typeof options>('/office/options').then(v=>{if(live)setOptions(v)}).catch(e=>{if(live)setError(errorText(e))});return()=>{live=false}},[revision]);
  useEffect(()=>{let live=true;get<typeof result>(`/office/requests?kind=${kind}&page=${page}${kind==='OFFICE_SUPPLIES'&&issueStatus?'&issueStatus='+issueStatus:''}${selectedRequest?'&request='+encodeURIComponent(selectedRequest):''}${selectedWorkflow?'&workflow='+encodeURIComponent(selectedWorkflow):''}${period.length===2?'&from='+period[0]+'&to='+period[1]:''}`).then(v=>{if(live){setResult(v);setError('')}}).catch(e=>{if(live)setError(errorText(e))});return()=>{live=false}},[kind,page,period,revision,selectedRequest,selectedWorkflow,issueStatus]);
  const run=async(fn:()=>Promise<void>)=>{setBusy(true);setError('');try{await fn();setRequestKey(crypto.randomUUID());refresh()}catch(e){setError(errorText(e))}finally{setBusy(false)}};
  const openPolicies=()=>run(async()=>{const v=await get<PolicyOptions>('/office/policies');setPolicyOptions(v);setPolicy({})});
  const apply=()=>run(async()=>{const i=await post<{id:string}>('/office/requests',{kind,organizationId,content:values},requestKey);setApplying(false);navigate('/approvals?instance='+i.id)});
  const execute=()=>run(async()=>{await post('/office/requests/'+executing!.id+'/execute',{version:executing!.version,...execution},requestKey);setExecuting(undefined)});
  return <main className="unified-area-page">
    <Space wrap style={{justifyContent:'space-between',width:'100%'}}><h1>申领与报销</h1><Space wrap><Button onClick={()=>navigate('/approvals?role=TODO')}>待我审批</Button><Button onClick={refresh}>刷新</Button>{options?.admin&&<Button onClick={openPolicies}>组织规则与台账</Button>}<Button disabled={!options?.canApply} type="primary" onClick={()=>{setValues({});setOrganizationId(options?.organizations[0]?.id);setRequestKey(crypto.randomUUID());setApplying(true)}}>发起{names[kind]}</Button></Space></Space>
    {error&&<Alert type="error" showIcon title={error} style={{marginBottom:12}}/>}
    <Alert type="info" showIcon title={kind==='REIMBURSEMENT'?'审批通过后生成行政费用记录和财务成本，实际付款另行登记。混合采购按入库金额比例分摊核准成本。':'审批通过后，发放人员点击“登记领用”并填写实发数量，系统自动扣减库存、更新领用台账。'} description={<Space wrap>{hasPermission('menu.inventory')&&hasPermission('inventory.read')&&<Button onClick={()=>navigate('/inventory/movements')}>行政事务与费用台账</Button>}{hasPermission('menu.cost')&&hasPermission('cost.read')&&<Button onClick={()=>navigate('/costs')}>财务成本台账</Button>}{(selectedRequest||selectedWorkflow)&&<Button onClick={()=>navigate('/office-operations?kind='+kind)}>查看全部申请</Button>}</Space>}/>
    {hasPermission('approval.process')&&<StockReviewInbox selectedId={params.get('stockCount')??undefined}/>}
    <Tabs activeKey={kind} onChange={k=>{setKind(k as Kind);setIssueStatus('');setPage(1);if(selectedRequest||selectedWorkflow)navigate('/office-operations?kind='+k)}} items={Object.entries(names).map(([key,label])=>({key,label}))}/>
    <Space wrap style={{marginBottom:16}}>{kind==='OFFICE_SUPPLIES'&&<Select aria-label="发放状态" style={{width:140}} value={issueStatus}
      onChange={value=>{setIssueStatus(value);setPage(1);if(selectedRequest||selectedWorkflow)navigate('/office-operations?kind=OFFICE_SUPPLIES')}}
      options={[{value:'',label:'全部状态'},...['APPROVED','PARTIAL','COMPLETED'].map(value=>({value,label:states[value]}))]}/>}<span>统计期间</span><DatePicker.RangePicker onChange={(_,s)=>{setPeriod(s[0]&&s[1]?s:[]);setPage(1)}}/></Space>
    {kind==='REIMBURSEMENT'&&<div style={{display:'grid',gridTemplateColumns:'repeat(auto-fit,minmax(150px,1fr))',gap:16,marginBottom:20}}>{[['requested','申请金额'],['approved','期间核准成本'],['officeCost','其中办公用品采购'],['customizedCost','其中定制物品采购'],['paid','期间实际已付'],['unpaid','当前待付款']].map(([k,title])=><Statistic key={k} title={title+'（元）'} value={result?.totals[k]??0} precision={2}/>)}</div>}
    {period.length===2&&<p>列表按申请日期筛选；核准成本按最终通过日期、实际付款按付款日期统计。</p>}
    <Table<Row> rowKey="id" dataSource={result?.rows??[]} scroll={{x:950}} pagination={{current:page,pageSize:20,total:result?.total??0,onChange:setPage}} columns={[
      {title:'申请人 / 组织',render:(_,r)=><>{r.applicantName}<br/>{r.organizationName}</>},
      {title:'用途 / 事由',render:(_,r)=>String(r.content.reason??'')},
      ...(kind==='REIMBURSEMENT'?[{title:'报销金额（元）',render:(_:unknown,r:Row)=><>申请：{r.requestedAmount}<br/>核准：{r.approvedAmount}{r.officeCost!=null && <><br/>办公用品：{r.officeCost}<br/>定制物品：{r.customizedCost}</>}<br/>已付：{r.paidAmount}<br/>待付：{r.unpaidAmount}</>},{title:'发票状态',render:(_:unknown,r:Row)=><Tag>{r.invoiceReceived?'已收到':'未确认收到'}</Tag>}]:[{title:'申领明细',render:(_:unknown,r:Row)=>(r.content.lines as Values[]).map((l,i)=><div key={i}>{l.itemCategory?String(l.itemCategory)+' · ':''}{String(l.item)} · {String(l.spec)} · {r.fulfilled[i]??0} / {String(l.quantity)} {String(l.unit)}</div>)}]),
      {title:'状态',render:(_,r)=><Tag>{kind==='REIMBURSEMENT'?({APPROVED:'待付款',PARTIAL:'部分付款',COMPLETED:Number(r.approvedAmount)===0?'无需付款':'已付清'}[r.status]??states[r.status]??r.status):(states[r.status]??r.status)}</Tag>},
      {title:'关联台账',render:(_,r)=><Space wrap>{r.links?.map((link,i)=><Button key={i} onClick={()=>navigate(link.href)}>{link.label}</Button>)}{!r.links?.length&&<span>暂无可访问的关联记录</span>}</Space>},
      {title:'操作',render:(_,r)=><Space wrap><Button onClick={()=>navigate('/approvals?instance='+r.workflowId)}>审批详情</Button><Button onClick={()=>setHistory(r)}>办理记录</Button>{r.canRegisterInvoice&&<Button onClick={()=>{setExecuting(r);setExecution({action:'INVOICE',received:r.invoiceReceived,occurredAt:dayjs().format('YYYY-MM-DD'),proofIds:[]});setRequestKey(crypto.randomUUID())}}>登记发票状态</Button>}{r.canExecute&&<Button onClick={()=>{setExecuting(r);setExecution({occurredAt:dayjs().format('YYYY-MM-DD'),proofIds:[],...(r.kind==='REIMBURSEMENT'?{amount:Number(r.unpaidAmount)}:{quantities:{}})});setRequestKey(crypto.randomUUID())}}>{kind==='REIMBURSEMENT'?'登记付款':'登记领用'}</Button>}</Space>},
    ]}/>
    <Modal title={'发起'+names[kind]} open={applying} width={800} onCancel={()=>!busy&&setApplying(false)} onOk={apply} confirmLoading={busy} okText="提交行政审核" okButtonProps={{disabled:!organizationId}} destroyOnHidden>
      {error&&<Alert type="error" title={error}/>}<Form layout="vertical"><Form.Item label="申请人所属组织" required><Select value={organizationId} onChange={id=>{setOrganizationId(id);setValues({})}} options={optionsFor(options?.organizations??[])} placeholder="选择已配置审批规则的本人任职组织"/></Form.Item></Form>
      {kind==='REIMBURSEMENT' && <Form layout="vertical">
        <Form.Item label="关联采购入库单（可多选）" extra={linked
          ? <span aria-live="polite">已选 {selected.length} 张，合计 {Number(values.amount).toFixed(2)} 元</span>
          : '可合并不同人员录入、指定你为采购经办人的入库单。其他报销可留空。'}>
          <Select mode="multiple" allowClear maxCount={200} maxTagCount="responsive"
            aria-label="关联采购入库单" placeholder="按物品名称或规格查找" value={selected}
            options={receiptOptions(receipts)} onChange={changeReceipts}
            showSearch={{ filterOption: (q, option) => !!option &&
              (option.label + ' ' + option.title).toLowerCase().includes(q.trim().toLowerCase()) }}
            notFoundContent="暂无匹配的可报销入库单" />
        </Form.Item>
      </Form>}
      {kind==='OFFICE_SUPPLIES'&&products.length>0&&<><p>可混合申领办公用品和定制物品，规格与单位随物品自动带出。</p>{((values.lines??[]) as Values[]).map((l,i)=><Space key={i} wrap style={{display:'flex',marginBottom:12}}><Select aria-label={'申领类别'+(i+1)} style={{width:130}} options={supplyKinds.map(k=>({label:k.label,value:k.label}))} placeholder="全部类别" allowClear value={l.itemCategory as string} onChange={itemCategory=>setValues({...values,lines:(values.lines as Values[]).map((x,j)=>j===i?{itemCategory}:x)})}/><Select aria-label={'申领物品'+(i+1)} showSearch={itemSearch} style={{width:280,maxWidth:'100%'}} value={l.itemCode as string} options={products.filter(p=>!l.itemCategory||l.itemCategory===supplyLabel(p.kind)).map(p=>itemOption(p,p.code))} onChange={v=>{const p=products.find(p=>p.code===v)!;setValues({...values,lines:(values.lines as Values[]).map((x,j)=>j===i?{itemCategory:supplyLabel(p.kind),itemCode:p.code,item:p.name,spec:p.specification,unit:p.unit,quantity:x.quantity}:x)})}}/><InputNumber aria-label="申领数量" min={0.001} precision={3} value={l.quantity as number} onChange={v=>setValues({...values,lines:(values.lines as Values[]).map((x,j)=>j===i?{...x,quantity:v}:x)})}/><Button onClick={()=>setValues({...values,lines:(values.lines as Values[]).filter((_,j)=>j!==i)})}>移除</Button></Space>)}<Button onClick={()=>setValues({...values,lines:[...((values.lines??[]) as Values[]),{}]})}>添加申领物品</Button></>}
      <WorkflowForm fields={fields} values={values} onChange={setValues}
        editable={fields.filter(f => !linked || f.key !== 'amount').map(f => f.key)} users={[]} />
    </Modal>
    <Modal title={execution.action==='INVOICE'?'登记报销发票状态':executing?.kind==='REIMBURSEMENT'?'登记实际付款':'登记实际领用'} open={!!executing} onCancel={()=>!busy&&setExecuting(undefined)} onOk={execute} confirmLoading={busy} okText="确认登记" width={700} destroyOnHidden>
      {error&&<Alert type="error" title={error}/>}
      <Form layout="vertical"><Form.Item label="实际办理日期" required><DatePicker value={dayjs(String(execution.occurredAt))} onChange={d=>setExecution({...execution,occurredAt:d?.format('YYYY-MM-DD')})}/></Form.Item>
      {execution.action==='INVOICE'?<><Alert type="info" title="确认的是报销发票收讫状态，不是对外开票；保存后同步行政费用台账，不改变成本和付款金额。"/><Form.Item label="发票是否收到" required><Select value={execution.received as boolean} options={[{value:true,label:'已收到'},{value:false,label:'未收到'}]} onChange={v=>setExecution({...execution,received:v})}/></Form.Item><WorkflowForm fields={[{key:'proofIds',label:'发票附件',type:'file',required:execution.received===true}]} values={execution} onChange={setExecution} editable={['proofIds']} users={[]}/></>:executing?.kind==='REIMBURSEMENT'?<>
        <PaymentInfo request={executing} />
        <Form.Item label="本次付款金额（元）" required>
          <InputNumber aria-label="本次付款金额（元）" min={0.01} precision={2}
            value={execution.amount as number} onChange={v=>setExecution({...execution,amount:v})}/>
        </Form.Item>
        <Form.Item label="付款方式" required>
          <Input aria-label="付款方式" value={execution.method as string} onChange={e=>setExecution({...execution,method:e.target.value})}/>
        </Form.Item>
        <Form.Item label="律所出款账户" required>
          <Input aria-label="律所出款账户" placeholder="填写本次实际出款的账户，收款账号已从报销申请带出"
            value={execution.account as string} onChange={e=>setExecution({...execution,account:e.target.value})}/>
        </Form.Item>
      <WorkflowForm fields={[{key:'proofIds',label:'付款凭证',type:'file',required:true}]} values={execution} onChange={setExecution} editable={['proofIds']} users={[]}/></>:
      (executing?.content.lines as Values[]??[]).map((l,i)=><Form.Item key={i} label={`${l.item} / ${l.spec}（已发 ${executing?.fulfilled[i]??0}，申请 ${l.quantity} ${l.unit}）`}><InputNumber min={0} precision={3} value={(execution.quantities as Record<string,number>)?.[i]} onChange={v=>setExecution({...execution,quantities:{...execution.quantities as Values,[i]:v??0}})}/></Form.Item>)}
      <Form.Item label="备注"><Input.TextArea value={execution.note as string} onChange={e=>setExecution({...execution,note:e.target.value})}/></Form.Item></Form>
    </Modal>
    <Modal open={!!history} title="办理记录" footer={null} width={750} onCancel={()=>setHistory(undefined)}>{history?.events.length===0?<p>尚无实际领用或付款记录</p>:history?.events.map(e=><div key={e.id} style={{padding:12,borderBottom:'1px solid #ddd'}}>{dayjs(e.occurredAt).format('YYYY-MM-DD')} · {e.kind==='INVOICE'?`发票${e.payload.received?'已收到':'未收到'}`:e.kind==='PAY'?`付款 ${e.amount} 元 · ${e.payload.method} · 律所出款账户：${e.payload.account}`:Object.entries(e.payload.quantities??{}).map(([i,q])=>`${(history.content.lines as Values[])[Number(i)]?.item} ${q}`).join('；')}<p>{e.payload.note}</p>{e.payload.proofIds?.map((id,i)=><Button key={id} onClick={()=>download(id,history.workflowId).catch(e=>setError(errorText(e)))}>{e.kind==='INVOICE'?'发票附件':'付款凭证'} {i+1}</Button>)}</div>)}</Modal>
    <Modal open={!!policyOptions} title="组织审批规则与台账" width={700} onCancel={()=>!busy&&setPolicyOptions(undefined)} onOk={()=>run(async()=>{await post('/office/policies',policy);setPolicyOptions(undefined)})} confirmLoading={busy} okText="保存规则" destroyOnHidden>{error&&<Alert type="error" title={error}/>}<Form layout="vertical">
      <Form.Item label="适用组织（包含下属；更具体的规则优先）" required><Select showSearch optionFilterProp="label" value={policy.organizationId} options={optionsFor(policyOptions?.organizations??[])} onChange={id=>setPolicy(policyOptions?.policies.find(p=>p.organizationId===id)??{organizationId:id})}/></Form.Item>
      <Form.Item label="行政首审人" required><Select showSearch optionFilterProp="label" value={policy.reviewerId} options={optionsFor(policyOptions?.users??[])} onChange={id=>setPolicy({...policy,reviewerId:id})}/></Form.Item>
      <Form.Item label="办公用品台账"><Select allowClear value={policy.suppliesBaseId} options={policyOptions?.tables.filter(t=>t.inventoryKind==='OFFICE_REGISTER').map(t=>({value:t.baseId,label:t.base.name+' / '+t.name}))} onChange={id=>setPolicy({...policy,suppliesBaseId:id})}/></Form.Item>
      <Form.Item label="行政费用台账"><Select allowClear value={policy.expenseTableId} options={policyOptions?.tables.filter(t=>t.inventoryKind==='ADMIN_EXPENSES').map(t=>({value:t.id,label:t.base.name+' / '+t.name}))} onChange={id=>setPolicy({...policy,expenseTableId:id})}/></Form.Item>
      <p>最终会签通过时确认核准成本；实际领用和付款另行登记。已有审批沿用提交时的规则。</p>
    </Form></Modal>
  </main>;
}
