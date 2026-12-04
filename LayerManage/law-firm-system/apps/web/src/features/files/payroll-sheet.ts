import type { Row, Worksheet } from 'exceljs';
import { cellText } from './workbook';

const employeeColumns = new Set(['员工编号', '工号', '姓名', '员工姓名']);
const amountColumns = new Set(['基本工资', '案件绩效', '其他应发', '应发合计', '扣款合计', '实发工资']);

export function payrollSheetLayout(sheet: Worksheet) {
  const firstRow = sheet.findRow(1);
  const columns = new Map<number, string>();
  firstRow?.eachCell((cell, column) => {
    const label = cellText(cell.value).normalize('NFKC').replace(/\s/g, '').replace(/\(元\)$/, '');
    columns.set(column, label);
  });
  if (![...columns.values()].some(label => employeeColumns.has(label))) return undefined;
  return {
    firstRow,
    amounts: new Set([...columns].filter(([, label]) => amountColumns.has(label)).map(([column]) => column)),
    takeHome: [...columns].find(([, label]) => label === '实发工资')?.[0],
  };
}

/** Cached formula results and zero amount defaults are insufficient to establish a payroll record. */
export function hasPayrollRecord(row: Row, columns: number[], amounts: Set<number>) {
  return columns.some(column => {
    const cell = row.findCell(column);
    if (!cell || cell.formula) return false;
    const value = cellText(cell.value).trim();
    if (amounts.has(column) && /^[-+]?0+(?:\.0+)?$/.test(value)) return false;
    return Boolean(value);
  });
}
