import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { ConfigProvider } from 'antd';
import { MemoryRouter, Route, Routes } from 'react-router';
import { beforeEach, expect, test, vi } from 'vitest';
import OfficeOperations from './OfficeOperations';
import { useAuthStore } from '@/stores/authStore';
const api=vi.hoisted(()=>({get:vi.fn(),post:vi.fn(),download:vi.fn()}));
vi.mock('../approvals/visual/api',()=>({...api,errorText:(e:Error)=>e.message}));
vi.mock('../approvals/visual/WorkflowForm',()=>({default:({values,onChange}:{values:Record<string,unknown>;onChange:(v:Record<string,unknown>)=>void})=><button onClick={()=>onChange({...values,proofIds:['synthetic-invoice']})}>上传合成发票</button>}));
const row={id:'request-1',workflowId:'workflow-1',kind:'REIMBURSEMENT',applicantName:'虚拟员工',organizationName:'测试部门',status:'PARTIAL',version:4,content:{reason:'合成差旅费'},fulfilled:{},requestedAmount:'100.00',approvedAmount:'90.00',paidAmount:'40.00',unpaidAmount:'50.00',canExecute:true,canRegisterInvoice:true,invoiceReceived:false,events:[],links:[{label:'行政费用支出表',href:'/workspaces?base=b&table=t&record=r'},{label:'财务成本记录',href:'/costs/cost-1'}]};
beforeEach(()=>{
 vi.resetAllMocks();
 api.get.mockImplementation(async(url:string)=>url==='/office/options'?{organizations:[],fields:{OFFICE_SUPPLIES:[],REIMBURSEMENT:[]},admin:false,canApply:false}:{rows:[row],total:1,totals:{requested:'100',approved:'90',paid:'40',unpaid:'50'}});
 api.post.mockResolvedValue({});
 useAuthStore.setState({authorization:{userId:'finance',employeeId:null,isSystemSuperAdmin:false,isSystemAdmin:false,permissions:['approval.read','menu.cost','cost.read'],menus:[],fieldCapabilities:{},validUntil:null,evaluatedAt:new Date().toISOString()},authorizationStatus:'ready'});
});
function open(path='/office-operations?kind=REIMBURSEMENT&request=request-1'){
 render(<ConfigProvider theme={{token:{motion:false}}}><MemoryRouter initialEntries={[path]}><Routes><Route path="/office-operations" element={<OfficeOperations/>}/><Route path="/costs/:id" element={<p>已打开成本详情</p>}/></Routes></MemoryRouter></ConfigProvider>);
}
test('request deep link shows settled amounts and opens the exact linked cost',async()=>{
 open();await screen.findByText('合成差旅费');
 expect(api.get).toHaveBeenCalledWith(expect.stringContaining('request=request-1'));
 expect(screen.getByText('部分付款')).toBeInTheDocument();
 expect(screen.getByRole('cell',{name:/申请：100.00/})).toHaveTextContent('待付：50.00');
 expect(screen.queryByRole('button',{name:'行政事务与费用台账'})).not.toBeInTheDocument();
 fireEvent.click(screen.getByRole('button',{name:'财务成本记录'}));
 expect(await screen.findByText('已打开成本详情')).toBeInTheDocument();
});
test('invoice registration sends invoice action and captured version without creating a payment',async()=>{
 open();fireEvent.click(await screen.findByRole('button',{name:'登记发票状态'}));
 const dialog=await screen.findByRole('dialog');
 fireEvent.mouseDown(within(dialog).getByRole('combobox'));
 fireEvent.click(await screen.findByText('已收到',{selector:'.ant-select-item-option-content'}));
 fireEvent.click(within(dialog).getByRole('button',{name:'上传合成发票'}));
 fireEvent.click(within(dialog).getByRole('button',{name:'确认登记'}));
 await waitFor(()=>expect(api.post).toHaveBeenCalledWith('/office/requests/request-1/execute',expect.objectContaining({version:4,action:'INVOICE',received:true,proofIds:['synthetic-invoice']}),expect.any(String)));
 expect(api.post.mock.calls[0][1]).not.toHaveProperty('amount');
});
test('applicant without target permissions has no invoice or linked-table action',async()=>{
 api.get.mockImplementation(async(url:string)=>url==='/office/options'?{organizations:[],fields:{OFFICE_SUPPLIES:[],REIMBURSEMENT:[]},admin:false,canApply:false}:{rows:[{...row,canExecute:false,canRegisterInvoice:false,links:[]}],total:1,totals:{}});
 open();await screen.findByText('合成差旅费');
 expect(screen.queryByRole('button',{name:'登记发票状态'})).not.toBeInTheDocument();
 expect(screen.queryByRole('button',{name:'登记付款'})).not.toBeInTheDocument();
 expect(screen.queryByRole('button',{name:'财务成本记录'})).not.toBeInTheDocument();
});

test('multiple receipts show item summaries, recalculate on removal and submit one claim without long codes',async()=>{
 const receipt={baseId:'base',reason:'虚拟采购',supplier:'模拟供应商',occurredAt:'2026-12-17T00:00:00Z'};
 api.get.mockImplementation(async(url:string)=>url==='/office/options'?{
  organizations:[{id:'org',name:'行政部'}],orgBases:{org:'base'},canApply:true,admin:false,fields:{REIMBURSEMENT:[]},
  receipts:[
   {...receipt,number:'RK-test-one',items:['打印纸 / A4'],amount:'100.10'},
   {...receipt,number:'RK-test-two',items:['固体胶 / 20g'],amount:'20.20'},
   {...receipt,number:'RK-other',baseId:'another',items:['不应出现'],amount:'99'},
  ]
 }:{rows:[],total:0,totals:{}});
 api.post.mockResolvedValue({id:'result'});
 open('/office-operations?kind=REIMBURSEMENT');
 const start=screen.getByRole('button',{name:'发起日常报销'});
 await waitFor(()=>expect(start).toBeEnabled());
 fireEvent.click(start);
 fireEvent.mouseDown(await screen.findByRole('combobox',{name:'关联采购入库单'}));
 const choose=async(label:string)=>fireEvent.click(await screen.findByText(label,{selector:'.ant-select-item-option-content'}));
 await choose('打印纸 / A4 · 100.10 元');
 expect(screen.queryByText(/RK-test|不应出现/,{selector:'.ant-select-item-option-content'})).toBeNull();
 expect(screen.queryByRole('option',{name:/RK-test|不应出现/})).toBeNull();
 await choose('固体胶 / 20g · 20.20 元');
 expect(await screen.findByText('已选 2 张，合计 120.30 元')).toBeInTheDocument();
 await choose('固体胶 / 20g · 20.20 元');
 expect(await screen.findByText('已选 1 张，合计 100.10 元')).toBeInTheDocument();
 await choose('打印纸 / A4 · 100.10 元');
 expect(screen.queryByText(/已选 1 张/)).toBeNull();
 await choose('打印纸 / A4 · 100.10 元');
 await choose('固体胶 / 20g · 20.20 元');
 fireEvent.click(screen.getByRole('button',{name:'提交行政审核'}));
 await waitFor(()=>expect(api.post).toHaveBeenCalledWith('/office/requests',expect.objectContaining({
  content:{receiptNos:['RK-test-one','RK-test-two'],amount:120.3,category:'办公费',reason:'虚拟采购'},
 }),expect.any(String)));
});

test('payment shows approved recipient separately and defaults to the outstanding balance for partial payments', async () => {
  const request = { ...row, content: { ...row.content, payee: '虚拟收款人', bank: '模拟银行', account: '00123456789012345678' } };
  api.get.mockImplementation(async (url: string) => url === '/office/options'
    ? { organizations: [], fields: { OFFICE_SUPPLIES: [], REIMBURSEMENT: [] }, admin: false, canApply: false }
    : { rows: [request], total: 1, totals: {} });
  open();
  fireEvent.click(await screen.findByRole('button', { name: '登记付款' }));
  const dialog = within(await screen.findByRole('dialog'));
  for (const text of ['付款信息', '虚拟收款人', '模拟银行', '00123456789012345678', '50.00 元']) {
    await waitFor(() => expect(dialog.getByText(text)).toBeVisible());
  }
  const amount = dialog.getByRole('spinbutton', { name: '本次付款金额（元）' });
  expect(amount).toHaveDisplayValue('50.00');
  const payer = dialog.getByRole('textbox', { name: '律所出款账户' });
  expect(payer).toHaveValue('');
  fireEvent.change(payer, { target: { value: '虚拟对公账户' } });
  fireEvent.change(dialog.getByRole('textbox', { name: '付款方式' }), { target: { value: '转账' } });
  fireEvent.change(amount, { target: { value: '20' } });
  fireEvent.click(dialog.getByRole('button', { name: '上传合成发票' }));
  fireEvent.click(dialog.getByRole('button', { name: '确认登记' }));
  await waitFor(() => expect(api.post).toHaveBeenCalledWith('/office/requests/request-1/execute',
    expect.objectContaining({ account: '虚拟对公账户', amount: 20, method: '转账', version: 4 }), expect.any(String)));
  expect(JSON.stringify(api.post.mock.calls[0][1])).not.toContain(request.content.account);
});

test('stock issuer filters supplies by fulfillment and opens the issue dialog without a payment action',async()=>{
 const supply={...row,kind:'OFFICE_SUPPLIES',status:'APPROVED',canExecute:true,canRegisterInvoice:false,links:[],
   content:{reason:'申领测试',lines:[{item:'固体胶',spec:'常规',quantity:3,unit:'个'}]}};
 api.get.mockImplementation(async(url:string)=>url==='/office/options'
   ?{organizations:[],fields:{OFFICE_SUPPLIES:[],REIMBURSEMENT:[]},admin:false,canApply:false}
   :{rows:[supply],total:1,totals:{}});
 open('/office-operations?kind=OFFICE_SUPPLIES&request=request-1');
 await screen.findByText('申领测试');
 expect(screen.queryByRole('button',{name:'登记付款'})).not.toBeInTheDocument();
 fireEvent.mouseDown(screen.getByRole('combobox',{name:'发放状态'}));
 fireEvent.click(await screen.findByText('部分发放'));
 await waitFor(()=>expect(api.get).toHaveBeenCalledWith('/office/requests?kind=OFFICE_SUPPLIES&page=1&issueStatus=PARTIAL'));
 fireEvent.click(screen.getByRole('button',{name:'登记领用'}));
 expect(await screen.findByText('登记实际领用')).toBeInTheDocument();
 expect(api.post).not.toHaveBeenCalled();
});

test('one request can select office and customized stock, disambiguating identical specifications by category',async()=>{
  const product={baseId:'test',name:'档案袋',specification:'A4',unit:'个'};
  api.get.mockImplementation(async(url:string)=>url==='/office/options'?{
    organizations:[{id:'org',name:'虚拟总所'}],orgBases:{org:'test'},fields:{OFFICE_SUPPLIES:[],REIMBURSEMENT:[]},
    products:[{...product,kind:'OFFICE',code:'WP-office'},{...product,kind:'CUSTOMIZED',code:'WP-custom'}],
    admin:false,canApply:true
  }:{rows:[],total:0,totals:{}});
  open('/office-operations');
  await waitFor(()=>expect(screen.getByRole('button',{name:'发起物品申领'})).toBeEnabled());
  fireEvent.click(screen.getByRole('button',{name:'发起物品申领'}));
  for(const [i,label] of ['档案袋 / A4 / 个','定制物品 / 档案袋 / A4 / 个'].entries()){
    fireEvent.click(await screen.findByRole('button',{name:'添加申领物品'}));
    fireEvent.mouseDown(screen.getByLabelText('申领物品'+(i+1)));
    await waitFor(()=>expect(document.querySelector('.ant-select-dropdown:not(.ant-select-dropdown-hidden)')).toBeTruthy());
    const dropdown=document.querySelector('.ant-select-dropdown:not(.ant-select-dropdown-hidden)')!;
    const choice=Array.from(dropdown.querySelectorAll('.ant-select-item-option-content')).find(c=>c.textContent===label)!;
    fireEvent.click(choice);
    fireEvent.change(screen.getAllByLabelText('申领数量')[i],{target:{value:String(i+1)}});
  }
  fireEvent.click(screen.getByRole('button',{name:'提交行政审核'}));
  await waitFor(()=>expect(api.post).toHaveBeenCalledWith('/office/requests',expect.objectContaining({
    content:{lines:[expect.objectContaining({itemCode:'WP-office',quantity:1}),expect.objectContaining({itemCode:'WP-custom',quantity:2})]}
  }),expect.any(String)));
});
