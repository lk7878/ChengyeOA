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
