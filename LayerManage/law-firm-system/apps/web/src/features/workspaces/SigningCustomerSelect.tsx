import { useEffect, useState } from 'react';
import { Select } from 'antd';
import { get } from './api';

type Choice = { value: string; label: string };
export default function SigningCustomerSelect({ tableId, value, displayText, disabled, onChange }: {
  tableId: string; value: unknown; displayText?: string; disabled?: boolean; onChange(value: unknown): void;
}) {
  const [keyword, setKeyword] = useState('');
  const [choices, setChoices] = useState<Choice[]>([]);
  const [loading, setLoading] = useState(false);
  const [failed, setFailed] = useState(false);
  const [open, setOpen] = useState(false);
  const query = keyword.trim();
  useEffect(() => {
    if (!open || disabled) return;
    let active = true;
    const timer = setTimeout(async () => {
      try {
        const rows = await get<Choice[]>('/tables/' + tableId + '/signing-customers?keyword=' + encodeURIComponent(query));
        if (active) setChoices(rows);
      } catch {
        if (active) setFailed(true);
      } finally {
        if (active) setLoading(false);
      }
    }, 180);
    return () => { active = false; clearTimeout(timer); };
  }, [tableId, query, disabled, open]);
  const search = (next: string) => {
    if (query !== next.trim()) {
      setLoading(true);
      setFailed(false);
      setChoices([]);
    }
    setKeyword(next);
  };
  const current = value && typeof value === 'object' ? (value as { prospectRef:string; label:string }) : undefined;
  return <Select aria-label="客户姓名" placeholder="搜索各客资表，按姓名选择" allowClear
    disabled={disabled} loading={loading && open} style={{width:'100%'}} popupMatchSelectWidth={false}
    showSearch={{filterOption:false,onSearch:search}} labelInValue
    onOpenChange={next=>{setOpen(next);setChoices([]);setFailed(false);setLoading(next);setKeyword('');}}
    value={current ? {value:current.prospectRef,label:current.label} : value ? {value:'existing',label:displayText || String(value)} : undefined}
    notFoundContent={loading ? '正在查找客户…' : failed ? '加载失败，请重新打开' : '无可访问的匹配客资'}
    options={query && !loading && !failed ? [...choices,{value:'manual',label:'仅填写姓名（不关联） · '+query}] : choices}
    onChange={next=>{
      if (!next) onChange(null);
      else if (next.value==='manual') onChange(query);
      else onChange({prospectRef:next.value,label:next.label});
    }}
  />;
}
