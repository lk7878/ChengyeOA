import { useEffect, useState } from 'react';
import { Alert, Button, Input, Space, Spin, message } from 'antd';
import type { Workbook } from 'exceljs';
import { WorkbookGrid } from '@/features/files/SpreadsheetPreview';
import { readWorkbook, writeWorkbook } from '@/features/files/workbook';
import { readWord, writeWord, type WordBlock } from './office-documents';
import './materials.css';

export default function OfficeEditor({ bytes, fileName, readOnly, onSave, onDirty }: {
  bytes: ArrayBuffer; fileName: string; readOnly: boolean; onSave: (file: File, exportCopy?: boolean) => Promise<void>; onDirty: (dirty: boolean) => void;
}) {
  const [workbook, setWorkbook] = useState<Workbook>();
  const [blocks, setBlocks] = useState<WordBlock[]>();
  const [html, setHtml] = useState('');
  const [editing, setEditing] = useState(false);
  const [query, setQuery] = useState('');
  const [modified, setModified] = useState(false);
  const [, rerender] = useState(0);
  const [error, setError] = useState('');
  const [saving, setSaving] = useState(false);
  const isExcel = /\.xlsx$/i.test(fileName);
  useEffect(() => {
    let cancelled = false;
    (async () => {
      try {
        if (isExcel) { const result = await readWorkbook(bytes); if (!cancelled) setWorkbook(result); }
        else { const result = await readWord(bytes); if (!cancelled) { setBlocks(result.blocks); setHtml(result.html); } }
      } catch (reason) { if (!cancelled) setError(reason instanceof Error ? reason.message : '文件无法解析，请下载原件检查'); }
    })();
    return () => { cancelled = true; };
  }, [bytes, isExcel]);
  const changed = () => { setModified(true); onDirty(true); rerender(value => value + 1); };
  const exportFile = async (save: boolean) => {
    setSaving(true);
    try {
      const blob = workbook ? await writeWorkbook(workbook) : await writeWord(blocks || []);
      const name = fileName.replace(/\.(xlsx|docx)$/i, '_修改版.$1');
      await onSave(new File([blob], name, { type: blob.type }), !save); onDirty(false);
    } catch (reason) { message.error(reason instanceof Error ? reason.message : '导出失败，修改内容已保留'); }
    finally { setSaving(false); }
  };
  if (error) return <Alert type="error" title={error} description="原始文件仍可通过附件列表下载。" />;
  if (!workbook && !blocks) return <Spin description="正在解析文档" />;
  const changeBlock = (index: number, value: WordBlock) => { setBlocks(current => current?.map((block, i) => i === index ? value : block)); changed(); };
  return <div className="approval-office">
    {!readOnly && <Alert type="info" showIcon title={isExcel ? '可编辑单元格及行列，公式为只读。修改版与原件分别保存。' : '正文编辑可导出副本。复杂排版、图片和页眉页脚请通过原件预览核对。'} />}
    {(!readOnly || !isExcel) && <Space wrap style={{ margin: '12px 0' }}>
      {!isExcel && <Input aria-label="搜索文档内容" placeholder="搜索内容" value={query} onChange={event => setQuery(event.target.value)} allowClear style={{ width: 220 }} />}
      {!readOnly && !isExcel && <Button onClick={() => setEditing(value => !value)}>{editing ? '查看编辑结果' : '编辑正文与表格'}</Button>}
      {!readOnly && <Button onClick={() => void exportFile(false)} loading={saving}>保存并导出修改版</Button>}
      {!readOnly && <Button type="primary" disabled={!modified} onClick={() => void exportFile(true)} loading={saving}>保存修改版为附件</Button>}
    </Space>}
    {workbook && <WorkbookGrid workbook={workbook} modified={modified} onChange={readOnly ? undefined : changed} />}
    {blocks && !editing && !modified && !query && <div className="approval-word-preview" dangerouslySetInnerHTML={{ __html: html }} />}
    {blocks && (editing || modified || !!query) && <div className="approval-word-preview">{blocks.map((block, index) => {
      const text = block.kind === 'paragraph' ? block.text : block.rows.flat().join(' ');
      if (query && !text.toLowerCase().includes(query.toLowerCase())) return null;
      const editable = editing && !readOnly;
      return <div key={index} style={{ marginBottom: 12 }}>
        {block.kind === 'paragraph' ? editable ? <Input.TextArea aria-label={`段落 ${index + 1}`} autoSize value={block.text} onChange={event => changeBlock(index, { ...block, text: event.target.value })} /> : <p style={{ whiteSpace: 'pre-wrap' }}>{block.text}</p> : <>
          <table><tbody>{block.rows.map((row, r) => <tr key={r}>{row.map((cell, c) => <td key={c}>{editable ? <Input.TextArea aria-label={`表格 ${index + 1} 行 ${r + 1} 列 ${c + 1}`} autoSize value={cell} onChange={event => changeBlock(index, { ...block, rows: block.rows.map((line, ri) => ri === r ? line.map((v, ci) => ci === c ? event.target.value : v) : line) })} /> : cell}</td>)}{editable && <td><Button danger size="small" onClick={() => changeBlock(index, { ...block, rows: block.rows.filter((_, ri) => ri !== r) })}>删行</Button></td>}</tr>)}</tbody></table>
          {editable && <Space wrap><Button onClick={() => changeBlock(index, { ...block, rows: [...block.rows, Array(Math.max(block.rows[0]?.length || 1, 1)).fill('')] })}>添加表格行</Button><Button onClick={() => changeBlock(index, { ...block, rows: block.rows.length ? block.rows.map(row => [...row, '']) : [['']] })}>添加表格列</Button>{(block.rows[0] || []).map((_, c) => <Button key={c} danger onClick={() => changeBlock(index, { ...block, rows: block.rows.map(row => row.filter((_, ci) => ci !== c)) })}>删除第 {c + 1} 列</Button>)}</Space>}
        </>}
        {editable && <Space><Button onClick={() => { setBlocks(current => [...current!.slice(0, index + 1), { kind: 'paragraph', text: '' }, ...current!.slice(index + 1)]); changed(); }}>下方插入段落</Button><Button danger onClick={() => { setBlocks(current => current?.filter((_, i) => i !== index)); changed(); }}>删除此内容</Button></Space>}
      </div>;
    })}</div>}
    {blocks && editing && !readOnly && <Space><Button onClick={() => { setBlocks(current => [...current!, { kind: 'paragraph', text: '' }]); changed(); }}>添加段落</Button><Button onClick={() => { setBlocks(current => [...current!, { kind: 'table', rows: [['', ''], ['', '']] }]); changed(); }}>添加表格</Button></Space>}
  </div>;
}
