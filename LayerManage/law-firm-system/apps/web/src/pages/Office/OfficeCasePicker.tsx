import { useEffect, useState } from 'react';
import { Alert, Select } from 'antd';
import { get, errorText, type Option } from '../approvals/visual/api';

export default function OfficeCasePicker({value,onChange,disabled}:{value?:string;onChange:(id:string|undefined)=>void;disabled:boolean}) {
  const [search,setSearch]=useState(''),[rows,setRows]=useState<Option[]>([]),[selected,setSelected]=useState<Option>();
  const [error,setError]=useState(''),[loading,setLoading]=useState(false);
  useEffect(()=>{
    let live=true;
    const timer=setTimeout(()=>{
      if(disabled)return;
      setLoading(true);
      get<Option[]>('/office/cases?search='+encodeURIComponent(search)).then(r=>{if(live){setRows(r);setError('')}})
        .catch(e=>{if(live)setError(errorText(e))}).finally(()=>{if(live)setLoading(false)});
    },250);
    return()=>{live=false;clearTimeout(timer)};
  },[search,disabled]);
  useEffect(()=>{
    let live=true;
    if(value)get<Option[]>('/office/cases?id='+encodeURIComponent(value)).then(r=>{if(live)setSelected(r[0])}).catch(()=>{if(live)setSelected(undefined)});
    return()=>{live=false};
  },[value]);
  const choices=rows.map(r=>({value:r.id,label:r.name}));
  if(value&&!choices.some(r=>r.value===value))choices.push({value,label:selected?.id===value?selected.name:'已关联案件（当前无详情读取权限）'});
  return <><Select style={{width:'100%'}} aria-label="关联案件" disabled={disabled} loading={loading} showSearch allowClear filterOption={false}
    onSearch={setSearch} value={value||undefined} options={choices} onChange={onChange} placeholder="按案件编号、客户或案由搜索"/>{error&&<Alert type="warning" title={error}/>}</>;
}
