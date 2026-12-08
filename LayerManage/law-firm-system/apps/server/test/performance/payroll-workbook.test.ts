import test from 'node:test';
import assert from 'node:assert/strict';
import ExcelJS from 'exceljs';
import { checkPayrollTotals, validatePayrollTotals } from '../../app/application/performance/payroll-workbook';

function fixture() {
  const book = new ExcelJS.Workbook(), sheet = book.addWorksheet('工资');
  sheet.addRows([
    ['员工编号', '姓名', '基本工资', '案件绩效', '其他应发', '应发合计', '扣款合计', '实发工资', '备注'],
    ['001', '员工甲', 1000, 180, 0, null, 10, null, '备注保留'],
    ['002', '员工乙', 1000, 6590, 0, null, 0],
    ['003', '员工丙', 1000, 2470, 0, null, 0],
    ['004', '员工丁', 1500, 1360, 500, null, 0],
    ['005', '没有导入绩效', 2500.25, null, 100.10, null, 20.05],
  ]);
  for (let r = 2; r <= 7; r++) {
    sheet.getCell(`F${r}`).value = { formula: `IF(A${r}="","",ROUND(SUM(C${r}:E${r}),2))`, result: r === 5 ? 2000 : r === 7 ? '' : 1000 };
    sheet.getCell(`H${r}`).value = { formula: `IF(A${r}="","",ROUND(F${r}-G${r},2))`, result: r === 5 ? 2000 : r === 7 ? '' : r === 2 ? 990 : 1000 };
  }
  return { book, sheet };
}

test('recalculates every employee and persists correct results and formulas through XLSX serialization', async () => {
  const { book, sheet } = fixture();
  assert.throws(() => checkPayrollTotals(book), /F2.*1180.00/);
  checkPayrollTotals(book, true);
  const bytes = await book.xlsx.writeBuffer();
  const saved = new ExcelJS.Workbook();
  await saved.xlsx.load(bytes);
  const s = saved.worksheets[0];
  assert.deepEqual([2, 3, 4, 5, 6].map(r => s.getCell(`F${r}`).result), [1180, 7590, 3470, 3360, 2600.35]);
  assert.deepEqual([2, 3, 4, 5, 6].map(r => s.getCell(`H${r}`).result), [1170, 7590, 3470, 3360, 2580.30]);
  assert.equal(s.getCell('F2').formula, sheet.getCell('F2').formula);
  assert.equal(s.getCell('H2').formula, sheet.getCell('H2').formula);
  assert.equal(s.getCell('F7').result ?? '', '');
  assert.equal(s.getCell('I2').value, '备注保留');
  assert.equal(s.getCell('E5').value, 500);
  await validatePayrollTotals(new Uint8Array(bytes));
});

test('uses column names, accepts net-pay alias, preserves styles and recalculates numeric totals', () => {
  const book = new ExcelJS.Workbook(), sheet = book.addWorksheet('重排');
  sheet.addRows([
    ['扣款合计', '实发合计', '其他应发', '员工编号', '应发合计', '案件绩效', '基本工资'],
    [10.01, 0, 0.1, '001', 0, 0.2, 1000],
  ]);
  sheet.getCell('B2').font = { bold: true };
  checkPayrollTotals(book, true);
  assert.equal(sheet.getCell('E2').value, 1000.3);
  assert.equal(sheet.getCell('B2').value, 990.29);
  assert.equal(sheet.getCell('B2').font.bold, true);
  checkPayrollTotals(book);
});

test('negative performance adjustments and exact cents do not use binary floating point sums', () => {
  const { book, sheet } = fixture();
  sheet.getCell('C2').value = 0.1;
  sheet.getCell('D2').value = -0.2;
  sheet.getCell('G2').value = 0.01;
  checkPayrollTotals(book, true);
  assert.equal(sheet.getCell('F2').result, -0.1);
  assert.equal(sheet.getCell('H2').result, -0.11);
});

test('accepts shared and absolute references, expanding them without losing the cached results', async () => {
  const { book, sheet } = fixture();
  sheet.getCell('F2').value = { formula: 'ROUND(SUM($C2:$E2),2)', result: 1000 };
  sheet.getCell('F3').value = { sharedFormula: 'F2', result: 1000 };
  sheet.getCell('H2').value = { formula: ' $F2 - $G2 ', result: 990 };
  sheet.getCell('H3').value = { sharedFormula: 'H2', result: 1000 };
  checkPayrollTotals(book, true);
  await validatePayrollTotals(new Uint8Array(await book.xlsx.writeBuffer()));
  assert.equal(sheet.getCell('F3').result, 7590);
  assert.equal(sheet.getCell('H3').result, 7590);
});

test('rejects missing or duplicate wage columns instead of guessing components', () => {
  for (const heading of ['其他列', '基本工资']) {
    const { book, sheet } = fixture();
    sheet.getCell('E1').value = heading;
    assert.throws(() => checkPayrollTotals(book, true), /唯一/);
  }
});

test('rejects invalid amounts, stale input formulas and merged wage cells with a cell location', () => {
  for (const value of ['1000', { formula: '1000+100', result: 1000 }, { error: '#VALUE!' }, 0.001, 1e13]) {
    const { book, sheet } = fixture();
    sheet.getCell('C2').value = value as ExcelJS.CellValue;
    assert.throws(() => checkPayrollTotals(book, true), /工资!C2/);
  }
  const { book, sheet } = fixture();
  sheet.mergeCells('C2:D2');
  assert.throws(() => checkPayrollTotals(book, true), /合并单元格/);
});

test('rejects unsupported or incorrect formulas even when their old result happens to match', () => {
  for (const formula of ['C2+E2', 'SUM(C2:G2)', 'VLOOKUP(A2,Sheet2!A:B,2,0)', 'process.exit()']) {
    const { book, sheet } = fixture();
    sheet.getCell('F2').value = { formula, result: 1180 };
    assert.throws(() => checkPayrollTotals(book, true), /F2.*无法安全重算/);
  }
});

test('validates net pay independently, including missing cached values', () => {
  for (const value of [1169, undefined]) {
    const { book, sheet } = fixture();
    checkPayrollTotals(book, true);
    sheet.getCell('H2').value = { formula: 'F2-G2', result: value };
    assert.throws(() => checkPayrollTotals(book), /H2/);
  }
});

test('rejects duplicate employees, unidentified wages and ambiguous payroll sheets', () => {
  const duplicate = fixture();
  duplicate.sheet.getCell('A3').value = '001';
  assert.throws(() => checkPayrollTotals(duplicate.book, true), /重复员工编号/);
  const missing = fixture();
  missing.sheet.getCell('A3').value = null;
  assert.throws(() => checkPayrollTotals(missing.book, true), /缺少员工编号/);
  const ambiguous = fixture();
  ambiguous.book.addWorksheet('第二张工资').addRow(['员工编号', '案件绩效']);
  assert.throws(() => checkPayrollTotals(ambiguous.book, true), /有且仅有/);
});

test('a later invalid row does not leave partially refreshed payroll totals', () => {
  const { book, sheet } = fixture();
  sheet.getCell('H5').value = { formula: 'F5+G5', result: 2000 };
  assert.throws(() => checkPayrollTotals(book, true), /H5/);
  assert.equal(sheet.getCell('F2').result, 1000);
  assert.equal(sheet.getCell('H2').result, 990);
});
