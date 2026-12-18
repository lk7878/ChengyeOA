import { CopyOutlined } from '@ant-design/icons';
import { message } from 'antd';
import type { Directory, Field, RecordRow } from './types';
import { displayValue } from './display-value';
import { copyText } from './clipboard';

export default function CopyValue({ field, row, directory }: {
  field: Field; row: RecordRow; directory: Directory;
}) {
  const raw = row.values[field.id];
  if (field.options.worksheetMasked || field.options.conditionalField || field.type==='FILE' ||
      field.type==='RELATION' || raw==null || raw==='******' || (typeof raw==='object' && !Array.isArray(raw))) return null;
  const text = row.displayValues?.[field.id] ?? displayValue(field, raw, directory);
  if (!text || text==='******') return null;
  return <button type="button" className="worksheet-copy-value" title="复制已保存的显示内容"
    aria-label={'复制'+field.name} onMouseDown={event=>event.preventDefault()}
    onClick={async event=>{
      event.stopPropagation();
      try { await copyText(text); message.success('已复制'); }
      catch { message.warning('浏览器未允许复制，请选中文字后手动复制'); }
    }}><CopyOutlined/></button>;
}
