import type { Row, Worksheet } from 'exceljs';
import { cellText } from './workbook';

const employeeColumns = new Set(['员工编号', '工号', '姓名', '员工姓名']);
const amountColumns = new Set(['基本工资', '案件绩效', '其他应发', '应发合计', '扣款合计', '实发工资', '实发合计']);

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
    totals: new Set([...columns].filter(([, label]) => ['应发合计', '实发工资', '实发合计'].includes(label)).map(([column]) => column)),
    takeHome: [...columns].find(([, label]) => label === '实发工资' || label === '实发合计')?.[0],
  };
}

/** Compare wage identities without changing the workbook, its formulas or historical caches. */
export function payrollPreviewCheck(sheet: Worksheet) {
  const headers = new Map<string, number[]>();
  sheet.findRow(1)?.eachCell((cell, column) => {
    let label = cellText(cell.value).normalize('NFKC').replace(/\s/g, '').replace(/\(元\)$/, '');
    if (label === '实发合计') label = '实发工资';
    headers.set(label, [...(headers.get(label) ?? []), column]);
  });
  const required = ['员工编号', '基本工资', '案件绩效', '其他应发', '应发合计', '扣款合计', '实发工资'];
  const differences = new Map<string, string>();
  const result = { differences, affectedRows: 0, uncheckedRows: [] as number[], supported: false };
  if (required.some(label => headers.get(label)?.length !== 1)) return result;
  result.supported = true;
  // Convert decimal text to integer cents: never sum binary floating-point currency.
  function cents(value: unknown, blankIsZero: boolean): bigint | undefined {
    if (blankIsZero && (value == null || value === '')) return 0n;
    if (typeof value !== 'number' || !Number.isFinite(value) || Math.abs(value) >= 1e13) return;
    const match = /^(-?)(\d+)(?:\.(\d{1,2}))?$/.exec(String(value));
    if (!match) return;
    return (BigInt(match[2]) * 100n + BigInt((match[3] ?? '').padEnd(2, '0'))) * (match[1] ? -1n : 1n);
  }
  function formatted(value: bigint) {
    const absolute = value < 0n ? -value : value;
    return `${value < 0n ? '-' : ''}${(absolute / 100n).toLocaleString('zh-CN')}.${String(absolute % 100n).padStart(2, '0')}`;
  }
  sheet.eachRow((row, index) => {
    if (index === 1 || row.hidden) return;
    const cell = (label: string) => row.findCell(headers.get(label)![0]);
    const employee = cell('员工编号');
    if (!employee || !cellText(employee.value).trim()) return;
    const input = ['基本工资', '案件绩效', '其他应发', '扣款合计'].map(label => {
      const c = cell(label);
      return c?.formula || c?.isMerged ? undefined : cents(c?.value, true);
    });
    if (employee.formula || employee.isMerged || input.some(value => value === undefined)) {
      result.uncheckedRows.push(index);
      return;
    }
    const [base, performance, extra, deduction] = input as bigint[];
    const gross = base + performance + extra, net = gross - deduction;
    if ([gross, net].some(n => n <= -1000000000000000n || n >= 1000000000000000n)) {
      result.uncheckedRows.push(index);
      return;
    }
    let changed = false;
    for (const [label, expected] of [['应发合计', gross], ['实发工资', net]] as const) {
      const c = cell(label);
      if (c?.isMerged) { result.uncheckedRows.push(index); continue; }
      const saved = cents(c?.formula ? c.result : c?.value, false);
      if (saved !== expected) {
        const column = sheet.getColumn(headers.get(label)![0]).letter;
        differences.set(`${column}${index}`, formatted(expected));
        changed = true;
      }
    }
    if (changed) result.affectedRows++;
  });
  return result;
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
