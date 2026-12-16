import { Dropdown, type MenuProps } from 'antd';
import { DownOutlined } from '@ant-design/icons';
import { useState } from 'react';
import { fieldLabel, fieldHint } from './display-value';
import { precisionOptions, supportsPrecision } from './date-precision';
import type { Field, ViewConfig } from './types';

interface Props {
  field: Field;
  fields: Field[];
  visible: Field[];
  index: number;
  config: ViewConfig;
  update(next: Partial<ViewConfig>): void;
  onFilter(): void;
  onManage(): void;
  onInsert(side:'left'|'right', copy?:boolean): void;
  manage: boolean;
  insert: boolean;
  shared: boolean;
  'aria-label': string;
}
const palette = { amber:'浅黄',green:'浅绿',blue:'浅蓝',purple:'浅紫',red:'浅红' };
export function canCopyStructure(f:Field) {
  const o=f.options;
  return !o.businessKey && !o.lifecycleKey && !o.inventoryKey && !o.hrField && !o.hrMasterKey && !o.primary &&
    !o.prospectAssignee && !o.medicalRelation && !o.medicalAutofill && !o.targetSource && !o.worksheetMasked &&
    !o.conditionalField && !o.hrSensitive && !['FORMULA','AUTONUMBER','CREATED_AT','CREATED_BY','UPDATED_AT','UPDATED_BY'].includes(f.type);
}
export default function ColumnMenu({field:f, fields, visible, index, config, update, onFilter, onManage, onInsert, manage, insert, shared}:Props) {
  const [open,setOpen]=useState(false);
  const ids=visible.map(v=>v.id);
  const hidden=fields.filter(v=>!ids.includes(v.id));
  const sorts=config.sorts ?? [], groups=config.groupBy ?? [];
  const grouped=groups.includes(f.id), sorted=sorts.find(s=>s.fieldId===f.id);
  const query=f.queryable!==false && !['FILE','RELATION'].includes(f.type);
  const sort=(direction:'asc'|'desc')=>update({sorts:[{fieldId:f.id,direction},...sorts.filter(s=>s.fieldId!==f.id)]});
  const paint=(value?:string)=>{
    const colors={...config.colors};
    if(value) colors[f.id]=value; else delete colors[f.id];
    update({colors});
  };
  const items:MenuProps['items']=[
    {key:'scope',disabled:true,label:shared ? (manage?'保存后影响共享视图':'临时调整 · 可另存个人视图'):'仅影响个人视图'},
    {key:'asc',label:'升序',disabled:!query || (!sorted && sorts.length>=5),onClick:()=>sort('asc')},
    {key:'desc',label:'降序',disabled:!query || (!sorted && sorts.length>=5),onClick:()=>sort('desc')},
    ...(sorted?[{key:'clear',label:'取消本列排序',onClick:()=>update({sorts:sorts.filter(s=>s.fieldId!==f.id)})}]:[]),
    {key:'filter',label:'按此列筛选',disabled:!query,onClick:onFilter},
    {key:'group',label:grouped?'取消本列分组':'按此列分组',disabled:!query||(!grouped&&groups.length>=3),
      onClick:()=>update({groupBy:grouped?groups.filter(id=>id!==f.id):[...groups,f.id]})},
    {type:'divider'},
    {key:'hide',label:'隐藏此列',disabled:ids.length<=1,onClick:()=>update({visibleFields:ids.filter(id=>id!==f.id),
      frozen:Math.max(0,(config.frozen??0)-(index<(config.frozen??0)?1:0))})},
    {key:'restore',label:'恢复隐藏列',disabled:!hidden.length,children:hidden.map(h=>({key:'restore-'+h.id,label:h.name,
      onClick:()=>update({visibleFields:[...ids.slice(0,index+1),h.id,...ids.slice(index+1)]})}))},
    {key:'freeze',label:index<5?'冻结至此列':'仅可冻结前五列',disabled:index>=5,onClick:()=>update({frozen:index+1})},
    {key:'unfreeze',label:'取消冻结',disabled:!config.frozen,onClick:()=>update({frozen:0})},
    {key:'color',label:'整列填色',children:[
      ...Object.entries(palette).map(([key,label])=>({key,label:<span className={'oa-color-choice oa-column-'+key}>{label}</span>,onClick:()=>paint(key)})),
      {key:'reset',label:'清除填色',onClick:()=>paint()},
    ]},
  ];
  if (supportsPrecision(f.type) && !f.options.hrPartialDate) items.push({key:'precision',label:'日期显示格式',children:[
    ...precisionOptions.map(p=>({key:p.value,label:p.label,onClick:()=>update({datePrecision:{...config.datePrecision,[f.id]:p.value}})})),
    {key:'default',label:'跟随字段默认值',onClick:()=>{const datePrecision={...config.datePrecision};delete datePrecision[f.id];update({datePrecision});}},
  ]});
  if (manage) items.push({type:'divider'},{key:'manage',label:'配置当前字段',onClick:onManage},
    {key:'left',label:'左侧插入字段',disabled:!insert,onClick:()=>onInsert('left')},
    {key:'right',label:'右侧插入字段',disabled:!insert,onClick:()=>onInsert('right')},
    {key:'copy',label:'复制字段结构',disabled:!insert||!canCopyStructure(f),onClick:()=>onInsert('right',true)});
  return <Dropdown open={open} onOpenChange={setOpen} autoFocus trigger={['click','contextMenu']}
    menu={{items,onClick:()=>setOpen(false),style:{maxHeight:'72vh',overflowY:'auto'}}}>
    <button type="button" className="workspace-field-heading" aria-label={fieldLabel(f)} aria-haspopup="menu"
      aria-expanded={open} title={fieldHint(f) || '列操作'} onKeyDown={e=>{
        if(e.key==='ArrowDown'||e.key==='ContextMenu'||(e.shiftKey&&e.key==='F10')){e.preventDefault();setOpen(true);}
        if(e.key==='Escape')setOpen(false);
      }}>
      <span>{fieldLabel(f)}{f.required && f.writable ? ' *' : ''}{sorted?.direction==='asc'?' ↑':sorted?' ↓':''}</span>
      <DownOutlined style={{fontSize:10}} />
    </button>
  </Dropdown>;
}
