import ExcelJS, { Cell, Workbook, Worksheet } from 'exceljs';
import { check } from '../../domain/workflow/schema';
import { D } from './settlement-calculation';

const labels = ['员工编号', '基本工资', '案件绩效', '其他应发', '应发合计', '扣款合计', '实发工资'] as const;
type Label = typeof labels[number];

/** Import only a complete payroll layout: missing wage components must never be guessed. */
export function payrollLayout(book: Workbook) {
  check(book.worksheets.length <= 30 && book.worksheets.every(s => s.rowCount <= 5000 && s.columnCount <= 100),
    '工资表超出自动核算范围，请使用不超过 5000 行、100 列的工资表');
  const sheets = book.worksheets.map(sheet => {
    const columns = new Map<string, number[]>();
    sheet.getRow(1).eachCell((cell, column) => {
      let label = cell.text.normalize('NFKC').replace(/\s/g, '').replace(/\(元\)$/, '');
      if (label === '实发合计') label = '实发工资';
      columns.set(label, [...(columns.get(label) ?? []), column]);
    });
    return { sheet, columns };
  }).filter(({ columns }) => columns.has('员工编号') && columns.has('案件绩效'));
  check(sheets.length === 1, '工资表须有且仅有一张工作表首行包含“员工编号”和“案件绩效”两列');
  const { sheet, columns } = sheets[0];
  for (const label of labels) check(columns.get(label)?.length === 1, `工资表须包含唯一的“${label}”列，才能核算实发工资`);
  return { sheet, columns: Object.fromEntries(labels.map(label => [label, columns.get(label)![0]])) as Record<Label, number> };
}

function location(cell: Cell) { return `${cell.worksheet.name}!${cell.address}`; }

function amount(cell: Cell, savedResult = false) {
  const value = savedResult && cell.formula ? cell.result : cell.value;
  check(!cell.isMerged, `${location(cell)} 为合并单元格，无法核算工资`);
  if (!savedResult && (value === null || value === undefined || value === '')) return new D(0);
  check(typeof value === 'number' && Number.isFinite(value),
    `${location(cell)} 须为实际数字${savedResult ? '或已保存的公式结果' : '；请将工资项目的公式计算为金额后再导入'}，不能使用文字或旧公式结果`);
  const n = new D(value as number);
  check(n.abs().lt('10000000000000') && n.decimalPlaces() <= 2,
    `${location(cell)} 金额须在精度范围内且最多保留两位小数`);
  return n;
}

// Recognize only the two payroll identities, never execute arbitrary Excel formulas or
// trust their old cached results. Preserve supported formulas and refresh their caches.
function totalFormula(cell: Cell, employee: Cell, expressions: string[]) {
  check(!cell.isMerged, `${location(cell)} 为合并单元格，无法核算工资`);
  if (!cell.formula) {
    check(cell.value == null || typeof cell.value === 'number', `${location(cell)} 合计须为数字或标准工资公式`);
    return;
  }
  const normalized = cell.formula.replace(/\s/g, '').replace(/\$/g, '').toUpperCase();
  const accepted = expressions.flatMap(expression => [expression, `ROUND(${expression},2)`])
    .flatMap(expression => [expression, `IF(${employee.address}="","",${expression})`]);
  check(accepted.includes(normalized),
    `${location(cell)} 使用了无法安全重算的公式；应发合计须为基本工资+案件绩效+其他应发，实发工资须为应发合计-扣款合计`);
}

function totalExpressions(sheet: Worksheet, row: number, columns: Record<Label, number>) {
  const cells = Object.fromEntries(labels.map(label => [label, sheet.getCell(row, columns[label])])) as Record<Label, Cell>;
  const inputs = [cells.基本工资, cells.案件绩效, cells.其他应发];
  const gross = [inputs.map(c => c.address).join('+'), `SUM(${inputs.map(c => c.address).join(',')})`];
  const ordered = inputs.map(c => Number(c.col)).sort((a, b) => a - b);
  if (ordered[2] - ordered[0] === 2) gross.push(`SUM(${sheet.getCell(row, ordered[0]).address}:${sheet.getCell(row, ordered[2]).address})`);
  return { cells, gross, net: [`${cells.应发合计.address}-${cells.扣款合计.address}`] };
}

export function checkPayrollTotals(book: Workbook, recalculate = false) {
  const { sheet, columns } = payrollLayout(book);
  const seen = new Set<string>();
  const updates: { cell: Cell; value: number }[] = [];
  sheet.eachRow((row, index) => {
    if (index === 1) return;
    const { cells, gross: grossExpressions, net: netExpressions } = totalExpressions(sheet, index, columns);
    const employee = cells.员工编号.text.trim();
    if (!employee) {
      // Empty template rows may contain formulas; unidentified nonzero wages may not.
      check(['基本工资', '案件绩效', '其他应发', '扣款合计'].every(label => amount(cells[label as Label]).isZero()),
        `${sheet.name} 第 ${index} 行有工资金额但缺少员工编号，请核对`);
      return;
    }
    check(!cells.员工编号.formula && !cells.员工编号.isMerged, `${location(cells.员工编号)} 须为固定员工编号`);
    check(!seen.has(employee), '工资表有重复员工编号：' + employee);
    seen.add(employee);
    const gross = amount(cells.基本工资).add(amount(cells.案件绩效)).add(amount(cells.其他应发)).toDecimalPlaces(2, D.ROUND_HALF_UP);
    const net = gross.sub(amount(cells.扣款合计)).toDecimalPlaces(2, D.ROUND_HALF_UP);
    totalFormula(cells.应发合计, cells.员工编号, grossExpressions);
    totalFormula(cells.实发工资, cells.员工编号, netExpressions);
    for (const [cell, expected] of [[cells.应发合计, gross], [cells.实发工资, net]] as const) {
      check(expected.isFinite() && expected.abs().lt('10000000000000'), `${location(cell)} 合计超出金额精度范围`);
      if (recalculate) updates.push({ cell, value: expected.toNumber() });
      else check(amount(cell, true).eq(expected),
        `${location(cell)} 保存金额与工资明细不一致，应为 ${expected.toFixed(2)} 元；请重新导入绩效或重算工资表后提交`);
    }
  });
  check(seen.size > 0, '工资表没有可核算的员工记录');
  for (const { cell, value } of updates) {
    // Expand shared formulas to independent formulas so a stale shared result cannot survive.
    cell.value = cell.formula ? { formula: cell.formula, result: value } : value;
    cell.numFmt = '#,##0.00';
  }
}

export async function validatePayrollTotals(bytes: Uint8Array) {
  const book = new ExcelJS.Workbook();
  try { await book.xlsx.load(Uint8Array.from(bytes).buffer); }
  catch { check(false, '工资附件无法读取，请上传有效的 XLSX 工资表'); }
  checkPayrollTotals(book);
}
