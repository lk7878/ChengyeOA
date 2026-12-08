import { useEffect, useState } from 'react';
import { Alert, Button, Checkbox, Input, InputNumber, Pagination, Select, Space, Spin, message } from 'antd';
import type { Cell, Workbook } from 'exceljs';
import { cellText, displayedCell, readWorkbook, setCellText } from './workbook';
import { hasPayrollRecord, payrollPreviewCheck, payrollSheetLayout } from './payroll-sheet';
import './file-preview.css';

const pageSize = 25;

export function WorkbookGrid({ workbook, onChange, modified = false, payroll = false }: {
  workbook: Workbook; onChange?: () => void; modified?: boolean; payroll?: boolean;
}) {
  const [sheetIndex, setSheetIndex] = useState(0);
  const [page, setPage] = useState(1);
  const [rowNumber, setRowNumber] = useState(1);
  const [columnNumber, setColumnNumber] = useState(1);
  const [query, setQuery] = useState('');
  const [showEmpty, setShowEmpty] = useState(false);
  const [showFormulas, setShowFormulas] = useState(false);
  const sheets = workbook.worksheets.filter(item => onChange || item.state === 'visible');
  const sheet = sheets[sheetIndex];
  if (!sheet) return <Alert type="info" title="此文件没有可见的工作表。" />;
  const columns = Array.from({ length: Math.max(sheet.columnCount, 1) }, (_, index) => sheet.getColumn(index + 1))
    .filter(column => onChange || !column.hidden);
  const layout = payroll && !onChange ? payrollSheetLayout(sheet) : undefined;
  const payrollCheck = payroll && !onChange ? payrollPreviewCheck(sheet) : undefined;
  const columnNumbers = columns.map(column => column.number);
  const formatFor = (column: number) => layout?.amounts.has(column) ? '#,##0.00' : '';
  const showFormulaText = !payroll && showFormulas;
  const visibleText = (cell: Cell) => {
    const reference = payrollCheck?.differences.get(cell.address);
    const text = reference ?? displayedCell(cell, modified, showFormulaText, formatFor(Number(cell.col)));
    const numeric = reference !== undefined || typeof (cell.formula ? cell.result : cell.value) === 'number';
    return layout?.totals.has(Number(cell.col)) && numeric ? text.replace(/,/g, '').replace(/\.00$/, '') : text;
  };
  const widths = columns.map(column => Math.min(320, Math.max(82, Math.round((column.width || 14) * 8 + 16))));
  const term = query.trim().toLowerCase();
  const rows = Array.from({ length: Math.max(sheet.rowCount, 1) }, (_, index) => index + 1).filter(row => {
    const record = sheet.findRow(row);
    if (!onChange && record?.hidden) return false;
    if (layout && (row === 1 || !record || !hasPayrollRecord(record, columnNumbers, layout.amounts))) return false;
    if (!term && (onChange || (!payroll && showEmpty))) return true;
    return columns.some(column => {
      const cell = record?.findCell(column.number);
      if (!cell) return false;
      const text = visibleText(cell);
      return term ? text.toLowerCase().includes(term) : Boolean(text.trim());
    });
  });
  const currentPage = Math.min(page, Math.max(1, Math.ceil(rows.length / pageSize)));
  const changeStructure = (type: 'row' | 'column', remove: boolean) => {
    if (!onChange) return;
    let hasFormula = false;
    sheet.eachRow(row => row.eachCell(cell => { if (cell.formula) hasFormula = true; }));
    if (hasFormula || sheet.model.merges?.length || sheet.rowCount * sheet.columnCount > 100000) {
      message.warning('含公式、合并单元格或大型表格，请使用 Excel/WPS 调整行列结构以保留引用关系');
      return;
    }
    if (type === 'row') {
      if (!remove && sheet.rowCount >= 5000) return message.warning('在线编辑最多 5000 行');
      sheet.spliceRows(Math.min(rowNumber, sheet.rowCount + 1), remove ? 1 : 0, ...(!remove ? [[]] : []));
    } else {
      if (!remove && sheet.columnCount >= 100) return message.warning('在线编辑最多 100 列');
      sheet.spliceColumns(Math.min(columnNumber, sheet.columnCount + 1), remove ? 1 : 0, ...(!remove ? [[]] : []));
    }
    setPage(1);
    onChange();
  };
  return <section className="oa-workbook" aria-label="Excel 工作表">
    <Space wrap className="oa-file-toolbar">
      <Select aria-label="工作表" value={sheetIndex} onChange={value => { setSheetIndex(value); setPage(1); }}
        options={sheets.map((item, index) => ({ value: index, label: item.name }))} style={{ minWidth: 160 }} />
      <Input aria-label="搜索工作表" placeholder="搜索工作表" value={query}
        onChange={event => { setQuery(event.target.value); setPage(1); }} allowClear />
      {!payroll && <Checkbox checked={showFormulas} onChange={event => { setShowFormulas(event.target.checked); setPage(1); }}>查看公式</Checkbox>}
      {!onChange && !payroll && <Checkbox checked={showEmpty} onChange={event => { setShowEmpty(event.target.checked); setPage(1); }}>显示空白行</Checkbox>}
    </Space>
    <div className="oa-preview-note">{modified ? '单元格已修改，公式将在 Excel/WPS 打开后重新计算。' : payroll
      ? '应发合计和实发工资按本表明细核算显示；预览核算不改变原附件、下载文件及发放记录。'
      : '公式默认显示文件保存时的结果，在线预览不重新计算。'}</div>
    {!!payrollCheck?.uncheckedRows.length && <Alert className="oa-payroll-check" type="warning" showIcon
      title="部分工资行无法自动核算"
      description={`第 ${[...new Set(payrollCheck.uncheckedRows)].slice(0, 10).join('、')} 行含公式输入、非数字或超出精度范围的金额，保留原保存结果，请核对原文件。`} />}
    {payrollCheck && !payrollCheck.supported && <div className="oa-preview-note">此工作表缺少唯一的标准工资列，暂未核算，以下显示原保存金额。</div>}
    {onChange && <Space wrap className="oa-file-toolbar">
      <span>行号</span><InputNumber aria-label="操作行号" min={1} max={sheet.rowCount + 1} value={rowNumber} onChange={value => setRowNumber(value || 1)} />
      <Button onClick={() => changeStructure('row', false)}>插入行</Button><Button danger onClick={() => changeStructure('row', true)}>删除行</Button>
      <span>列号</span><InputNumber aria-label="操作列号" min={1} max={sheet.columnCount + 1} value={columnNumber} onChange={value => setColumnNumber(value || 1)} />
      <Button onClick={() => changeStructure('column', false)}>插入列</Button><Button danger onClick={() => changeStructure('column', true)}>删除列</Button>
    </Space>}
    <div className="oa-workbook-scroll" tabIndex={0} role="region" aria-label={`${sheet.name} 表格，可横向滚动`}>
      <table aria-label={sheet.name} style={{ width: 52 + widths.reduce((sum, width) => sum + width, 0) }}>
        <colgroup><col style={{ width: 52 }} />{columns.map((column, index) => <col key={column.number}
          style={{ width: widths[index] }} />)}</colgroup>
        <thead>
          <tr><th scope="col">行号</th>{columns.map(column => <th key={column.number} scope="col">{column.letter}</th>)}</tr>
          {layout && !layout.firstRow?.hidden && <tr className="oa-payroll-heading"><th scope="row">1</th>
            {columns.map(column => <th key={column.number} scope="col">{cellText(layout.firstRow?.findCell(column.number)?.value)}</th>)}
          </tr>}
        </thead>
        <tbody>{rows.slice((currentPage - 1) * pageSize, currentPage * pageSize).map(row => <tr key={row}>
          <th scope="row">{row}</th>
          {columns.map(column => {
            const cell = sheet.getCell(row, column.number);
            const text = visibleText(cell);
            const number = (payrollCheck?.differences.has(cell.address) || typeof (cell.formula ? cell.result : cell.value) === 'number') && !showFormulaText;
            const takeHome = layout?.takeHome === column.number;
            return <td key={column.number} className={[number && 'oa-workbook-number', takeHome && 'oa-payroll-take-home', layout?.totals.has(column.number) && 'oa-payroll-final-total'].filter(Boolean).join(' ')}>
              {onChange && !cell.formula && !cell.isMerged
                ? <Input size="small" aria-label={`${sheet.name} ${cell.address}`} value={cellText(cell.value)}
                  onChange={event => { setCellText(sheet, row, column.number, event.target.value); onChange(); }} />
                : <span title={text || (cell.formula ? '文件未保存此公式的结果' : undefined)}>{text || (payroll && cell.formula ? '—' : '')}</span>}
            </td>;
          })}
        </tr>)}</tbody>
      </table>
      {!rows.length && <p className="oa-workbook-empty">{term ? '未找到匹配内容' : '此工作表没有可显示的数据'}</p>}
    </div>
    {rows.length > pageSize && <Pagination current={currentPage} pageSize={pageSize} total={rows.length} onChange={setPage} showSizeChanger={false} />}
  </section>;
}

export default function SpreadsheetPreview({ bytes, payroll }: { bytes: Blob; payroll?: boolean }) {
  const [workbook, setWorkbook] = useState<Workbook>();
  const [error, setError] = useState('');
  useEffect(() => {
    let active = true;
    void bytes.arrayBuffer().then(readWorkbook).then(value => { if (active) setWorkbook(value); })
      .catch(reason => { if (active) setError(reason instanceof Error ? reason.message : '无法显示 Excel 工作表'); });
    return () => { active = false; };
  }, [bytes]);
  if (error) return <Alert type="warning" title={error} />;
  return workbook ? <WorkbookGrid workbook={workbook} payroll={payroll} /> : <Spin aria-label="正在加载工作表" />;
}
