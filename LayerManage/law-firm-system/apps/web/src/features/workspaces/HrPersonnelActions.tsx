import Table from '@/components/ResizableTable';
import { useEffect, useState } from 'react';
import { Alert, Button, Form, Input, Radio, Select, Space, Tabs, Tag, message } from 'antd';
import { useNavigate } from 'react-router';
import Modal from '@/components/DraggableModal';
import { useAuthStore } from '@/stores/authStore';
import EmployeeForm from '@/features/master-data/components/EmployeeForm';
import type { SelectOption } from '@/features/master-data/components/EmployeeForm';
import { masterDataApi } from '@/features/master-data/api';
import type { OrganizationNode } from '@/features/master-data/types';
import { errorMessage, get, post } from './api';
import type { RecordRow, TableDetail } from './types';

type History = {employeeId:string;employeeVersion:number;assignments:{id:string;assignmentType:string;startedAt:string;endedAt:string|null;organization:{name:string};position:{name:string}}[];logs:{id:string;action:string;createdAt:string;actorName:string}[];plans:{organizationName:string;positionName:string;id:string;status:string;kind:string;effectiveAt:string;completedAt:string|null;errorCode:string|null}[]};
const planStatus:Record<string,string>={PENDING:'待生效',APPLIED:'已生效',FAILED:'执行失败，请核对后重新提交',CANCELLED:'已取消'};
const actions:Record<string,string>={CREATE:'建立档案',UPDATE:'修改档案',FORMALIZE:'办理转正',LEAVE:'办理离职',TRANSFER_PRIMARY:'调动主职',EMPLOYEE_APPROVAL_HANDOVER:'离职审批交接',ADD_ASSIGNMENT:'新增兼任或派驻',END_ASSIGNMENT:'结束任职',HR_RECORD_UPDATE:'更新人事资料',HR_LEGACY_LINK:'关联历史资料',HR_RECRUITMENT_CONVERT:'录用转员工',HR_APPOINTMENT_SCHEDULED:'预约调岗或派驻',HR_APPOINTMENT_APPLIED:'调岗或派驻生效',HR_APPOINTMENT_CANCELLED:'取消调岗或派驻'};
function orgOptions(nodes:OrganizationNode[]):SelectOption[]{return nodes.flatMap(n=>[{value:n.id,label:n.name},...orgOptions(n.children??[])]);}
export function HrEmployeeActions({row,create=false,disabled=false}:{row?:RecordRow;create?:boolean;disabled?:boolean}) {
  const navigate=useNavigate();
  const canRead=useAuthStore(s=>s.hasPermission('employee.read'));
  const canCreate=useAuthStore(s=>s.hasPermission('employee.create'));
  const canEdit=useAuthStore(s=>s.hasPermission('employee.update'));
  const canLeave=useAuthStore(s=>s.hasPermission('employee.leave'));
  const open=(action:string)=>navigate('/org/employees?'+new URLSearchParams({action,...(row?.hrEmployeeId?{employee:row.hrEmployeeId}:{})}));
  return <>
    {create&&canCreate&&<Button type="primary" disabled={disabled} onClick={()=>open('create')}>新增员工</Button>}
    {canRead&&canEdit&&<Button disabled={disabled||!row?.hrEmployeeId||row.archived} title={!row?.hrEmployeeId?'先勾选一名员工':undefined} onClick={()=>open('edit')}>修改员工档案</Button>}
    {canRead&&canLeave&&<Button disabled={disabled||!row?.hrEmployeeId||row.archived} title={!row?.hrEmployeeId?'先勾选一名员工':undefined} onClick={()=>open('leave')}>办理离职</Button>}
  </>;
}
export default function HrPersonnelActions({detail,selected,onChanged,disabled=false}:{detail:TableDetail;selected:RecordRow[];onChanged:()=>void;disabled?:boolean}){
  const navigate=useNavigate();
  const canManage=useAuthStore(s=>s.hasPermission('hr.worksheet.manage'));
  const canRead=useAuthStore(s=>s.hasPermission('employee.read'));
  const canCreate=useAuthStore(s=>s.hasPermission('employee.create')&&s.hasPermission('hr.worksheet.sensitive'));
  const canAssign=useAuthStore(s=>s.hasPermission('employee.assignment.manage'));
  const [dialog,setDialog]=useState<'convert'|'link'|'history'|'assignment'|null>(null);
  const [row,setRow]=useState<RecordRow>();
  const [mode,setMode]=useState('create'),[busy,setBusy]=useState(false),[target,setTarget]=useState<string>();
  const [form]=Form.useForm(),[assignmentForm]=Form.useForm();
  const [organizations,setOrganizations]=useState<SelectOption[]>([]),[positions,setPositions]=useState<SelectOption[]>([]),[employees,setEmployees]=useState<SelectOption[]>([]);
  const [history,setHistory]=useState<History>();
  const one=selected.length===1?selected[0]:undefined;
  const url=row?`/tables/${detail.table.id}/records/${row.id}`:'';
  const recruitment=detail.table.inventoryKind==='HR_RECRUITMENT';
  const searchEmployees=async(keyword='')=>{try{const result=await masterDataApi.employees.list({page:1,pageSize:50,...(keyword.trim()?{keyword:keyword.trim()}:{})});setEmployees(result.data.list.filter(e=>e.status!=='LEAVED').map(e=>({value:e.id,label:`${e.name} · ${e.employeeNo}`})));}catch(e){message.error(errorMessage(e));}};
  const loadPositions=async(id:string)=>{setPositions([]);form.setFieldValue('primaryPositionId',undefined);assignmentForm.setFieldValue('positionId',undefined);try{const result=await masterDataApi.positions.list({organizationId:id,status:'ENABLED'});setPositions(result.data.map(p=>({value:p.id,label:p.name})));}catch(e){message.error(errorMessage(e));}};
  useEffect(()=>{
    if(!dialog)return;
    if(dialog==='convert'){form.resetFields();const name=detail.fields.find(f=>f.name==='候选人姓名');form.setFieldsValue({name:name?row?.values[name.id]:'',entryDate:new Date().toLocaleDateString('sv-SE')});}
    if(dialog==='assignment')assignmentForm.resetFields();
    if(dialog==='convert'||dialog==='assignment')void masterDataApi.organizations.options('ENABLED').then(r=>setOrganizations(orgOptions(r.data))).catch(e=>message.error(errorMessage(e)));
    if((dialog==='convert'||dialog==='link')&&canRead)void searchEmployees();
  // Dialog initializes a selected-row snapshot so a background refresh cannot retarget a submission.
  // eslint-disable-next-line react-hooks/exhaustive-deps
  },[dialog]);
  const openHistory=async()=>{if(!one)return;setBusy(true);try{const result=await get<History>(`/tables/${detail.table.id}/records/${one.id}/hr-history`);setRow(one);setHistory(result);setDialog('history');}catch(e){message.error(errorMessage(e));}finally{setBusy(false);}};
  const submit=async()=>{
    if(!row)return;setBusy(true);
    try{
      if(dialog==='assignment'){
        const values=await assignmentForm.validateFields();
        const result=await post<{status:string}>(url+'/hr-appointment',{...values,employeeVersion:history?.employeeVersion,effectiveAt:values.effectiveAt?new Date(values.effectiveAt).toISOString():undefined});
        message.success(result.status==='PENDING'?'已预约，生效时会重新核对权限和员工状态':'任职调整已生效');
      }else if(dialog==='link'||mode==='link'){
        if(!target){message.warning('请选择并核对员工姓名与工号');return;}
        const result=await post<{reused?:boolean}>(url+(dialog==='link'?'/hr-link':'/hr-convert'),{employeeId:target,version:row.version});
        message.success(result.reused?'此候选人已完成关联，未重复建档':'已关联员工档案');
      }else{
        const values=await form.validateFields();const result=await post<{reused:boolean}>(url+'/hr-convert',{version:row.version,employee:values});
        message.success(result.reused?'此前已转为员工，未重复建档':'员工档案已建立，请按需另行办理账号绑定');
      }
      setDialog(null);onChanged();
    }catch(e){if(!(e&&typeof e==='object'&&'errorFields'in e))message.error(errorMessage(e));}finally{setBusy(false);}
  };
  const close=()=>{if(!busy){setDialog(null);setTarget(undefined);}};
  if(!recruitment&&!detail.table.hrLinked)return null;
  return <>
    {detail.table.hrLinked&&<HrEmployeeActions row={one} create disabled={busy||disabled}/> }
    {canRead&&detail.table.hrLinked&&<Button disabled={disabled} onClick={()=>navigate('/org/employees')}>查看员工档案</Button>}
    {recruitment&&canManage&&!canCreate&&!canRead&&<span>录用转员工需员工创建或员工读取权限，请由具备权限的人事人员办理。</span>}
    {recruitment&&canManage&&(canCreate||canRead)&&<Button disabled={!one||busy||detail.access.level<2} onClick={()=>{setRow(one);setTarget(undefined);setMode(canCreate?'create':'link');setDialog('convert');}}>录用转员工</Button>}
    {detail.table.hrLinked&&<Button disabled={!one?.hrEmployeeId||busy} onClick={()=>void openHistory()}>任职与变更记录</Button>}
    {detail.table.hrLinked&&canManage&&canRead&&<Button disabled={!one||!!one.hrEmployeeId||busy||detail.access.level<2} onClick={()=>{setRow(one);setTarget(undefined);setDialog('link');}}>关联历史人员记录</Button>}
    <Modal title={dialog==='assignment'?'调岗与派驻':dialog==='convert'?'录用转员工':'关联历史人员记录'} open={dialog==='convert'||dialog==='link'||dialog==='assignment'} onCancel={close} onOk={()=>void submit()} confirmLoading={busy} okText="确认办理" cancelText="取消" width={650} destroyOnHidden>
      {dialog==='assignment'?<>
        <Alert type="info" showIcon title="仅变更任职关系，保留员工身份与历史工资" description="原角色和单独授权会保留，请在生效后复核数据范围和审批职责。生效时间留空则立即办理，预约任务约每分钟检查一次。若办理人权限被撤销、员工档案变化或目标岗位停用，将停止执行并显示失败。"/>
        <Form form={assignmentForm} layout="vertical">
          <Form.Item name="kind" label="办理类型" initialValue="TRANSFER" rules={[{required:true}]}><Select options={[{value:'TRANSFER',label:'调动主职（结束原主职）'},{value:'SECONDARY',label:'兼任／派驻（保留原主职）'},{value:'ACTING',label:'代理任职（保留原主职）'}]}/></Form.Item>
          <Form.Item name="organizationId" label="目标组织" rules={[{required:true}]}><Select showSearch optionFilterProp="label" options={organizations} onChange={id=>void loadPositions(id)}/></Form.Item>
          <Form.Item name="positionId" label="目标岗位" rules={[{required:true}]}><Select options={positions}/></Form.Item>
          <Form.Item name="effectiveAt" label="预约生效时间（可选）"><Input type="datetime-local"/></Form.Item>
        </Form>
      </>:<>
        <Alert type="info" showIcon title={dialog==='link'?'按员工工号核对后关联':'仅对面试已通过或已入职的候选人办理'} description={dialog==='link'?'仅合并补充资料，基础信息以员工档案为准；若已有资料冲突，将停止合并，原记录和附件保留。':'新建档案与候选人关联一次完成；已有员工请选择关联，不会自动创建登录账号。'}/>
        {dialog==='convert'&&<Radio.Group value={mode} onChange={e=>setMode(e.target.value)} style={{margin:'16px 0'}} options={[{value:'create',label:'新建员工档案',disabled:!canCreate},{value:'link',label:'关联已有员工',disabled:!canRead}]}/>}
        {(dialog==='link'||mode==='link')?<div style={{marginTop:16}}><label>选择员工（核对姓名和工号）</label><Select style={{width:'100%'}} showSearch filterOption={false} onSearch={q=>void searchEmployees(q)} options={employees} value={target} onChange={setTarget} placeholder="搜索员工姓名或工号"/></div>:<EmployeeForm form={form} organizations={organizations} positions={positions} onOrganizationChange={id=>void loadPositions(id)}/>}
      </>}
    </Modal>
    <Modal title="任职与变更记录" open={dialog==='history'} onCancel={close} footer={<Space><Button onClick={close}>关闭</Button>{canManage&&canAssign&&!row?.archived&&<Button type="primary" onClick={()=>setDialog('assignment')}>办理调岗／派驻</Button>}</Space>} width={850} destroyOnHidden>
      <Tabs items={[
        {key:'assignments',label:'任职历史',children:<Table size="small" rowKey="id" dataSource={history?.assignments} columns={[{title:'组织',render:(_,r)=>r.organization.name},{title:'岗位',render:(_,r)=>r.position.name},{title:'类型',dataIndex:'assignmentType',render:v=>({PRIMARY:'主职',SECONDARY:'兼任／派驻',ACTING:'代理'}[v as string]??v)},{title:'生效时间',dataIndex:'startedAt',render:v=>new Date(v).toLocaleString()},{title:'结束时间',dataIndex:'endedAt',render:v=>v?new Date(v).toLocaleString():'生效中'}]}/>},
        {key:'plans',label:'预约办理',children:<Table size="small" rowKey="id" dataSource={history?.plans} columns={[{title:'目标任职',render:(_,r)=>`${r.organizationName} / ${r.positionName}`},{title:'计划生效',dataIndex:'effectiveAt',render:v=>new Date(v).toLocaleString()},{title:'状态',dataIndex:'status',render:v=><Tag color={v==='FAILED'?'red':v==='APPLIED'?'green':'blue'}>{planStatus[v]??v}</Tag>},{title:'操作',render:(_,r)=>r.status==='PENDING'&&canManage&&canAssign?<Button loading={busy} onClick={async()=>{setBusy(true);try{await post(url+`/hr-appointment/${r.id}/cancel`,{});setHistory(await get<History>(url+'/hr-history'));message.success('已取消预约');}catch(e){message.error(errorMessage(e));}finally{setBusy(false);}}}>取消预约</Button>:null}]}/>},
        {key:'logs',label:'变更记录（最近100条）',children:<Table size="small" rowKey="id" dataSource={history?.logs} columns={[{title:'时间',dataIndex:'createdAt',render:v=>new Date(v).toLocaleString()},{title:'操作',dataIndex:'action',render:v=>actions[v]??v},{title:'办理账号',dataIndex:'actorName'}]}/>},
      ]}/>
    </Modal>
  </>;
}
